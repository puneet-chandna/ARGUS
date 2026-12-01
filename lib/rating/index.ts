import data from "./cards.json" with { type: "json" };
import { digit } from "./digit.ts";
import { hdfc } from "./hdfc.ts";
import { reliance } from "./reliance.ts";
import { tata } from "./tata.ts";
import { component, policyCoverage, policyStartDate, tidy, vehicleBodyStyle } from "./types.ts";
import type { Blocker, Facts, Parts, RateCardReview, RatingResult } from "./types.ts";
export type { Facts, RatingResult, Source, TraceStep } from "./types.ts";
export const RATE_CARD_VERSION = data.version;

const engines = { godigit: digit, "hdfc-ergo": hdfc, "reliance-indusind": reliance, "tata-aig": tata };
const aliases: Record<keyof typeof engines, string[]> = {
  godigit: ["g digit", "go digit", "go digit general insurance", "digit general insurance"],
  "hdfc-ergo": ["hdfc ergo", "hdfc ergo general insurance"],
  "reliance-indusind": ["reliance", "reliance general insurance", "indusind general insurance", "reliance indusind",
    "indusind general insurance formerly reliance general insurance"],
  "tata-aig": ["tata aig", "tata aig general insurance"],
};

export function insurerName(value = "") {
  const name = tidy(value).replace(/(?: (?:co|company|limited|ltd))+$/, "");
  return (Object.keys(aliases) as (keyof typeof aliases)[]).find(key => aliases[key].includes(name)) ?? name;
}

export function rate(facts: Facts, pendingDates: readonly string[] = [], rateCardReview?: RateCardReview): RatingResult {
  const insurer = insurerName(facts.insurer);
  const previous = insurerName(facts.previous_insurer);
  const kind = policyCoverage(facts.policy_type);
  const vehicle = vehicleBodyStyle(facts.vehicle_class) ? "" : tidy(facts.vehicle_class);
  const privateCar = ["private car", "private passenger car", "private motor car", "pvt car"].includes(vehicle)
    || !vehicle && /\b(?:private|pvt) car\b/.test(tidy(facts.policy_type));
  const printedBusiness = tidy(facts.business_type);
  const businessType = insurer && previous
    ? insurer === previous ? "renewal" : "rollover"
    : ["new", "brand new", "new business"].includes(printedBusiness) ? "new"
      : ["renewal", "rollover"].includes(printedBusiness) ? printedBusiness : "";
  const policy: Facts = { ...facts, policy_type: kind, vehicle_class: privateCar ? "private_car" : vehicle, business_type: businessType };
  for (const key of ["standalone_zd", "tyre_rti_bundle", "extended_warranty"]) {
    const value = tidy(policy[key]);
    if (["included", "yes", "applicable"].includes(value)) policy[key] = "yes";
    if (["excluded", "not included", "no", "not applicable"].includes(value)) policy[key] = "no";
  }

  const startDate = policyStartDate(policy.start_date);
  const endDate = policyStartDate(policy.end_date);
  let parts: Parts;
  if (pendingDates.length || (startDate && endDate && startDate >= endDate)) {
    const dates = pendingDates.length ? pendingDates : ["start_date", "end_date"];
    const label = dates.length > 1 ? "start and end dates" : dates[0] === "start_date" ? "start date" : "end date";
    const reason = pendingDates.length
      ? `Confirm the printed coverage ${label} from the policy before selecting a rate card.`
      : "The policy start date must be before its end date. Confirm both dates before selecting a rate.";
    parts = {
      od: component("ambiguous", reason, null, kind ? kind !== "satp" : null),
      tp: component("ambiguous", reason, null, kind ? kind !== "saod" : null),
      trace: [{ step: reason, sources: [], policy_fields: dates }],
      review_fields: dates,
    };
  } else if (!kind || !insurer) {
    const detail = kind ? "insurer" : insurer ? "policy type" : "policy type and insurer";
    const reason = `Confirm the ${detail} from the policy schedule.`;
    parts = {
      od: component("ambiguous", reason, null, kind ? kind !== "satp" : null),
      tp: component("ambiguous", reason, null, kind ? kind !== "saod" : null),
      trace: [{ step: reason, sources: [] }],
      review_fields: [...(!kind ? ["policy_type"] : []), ...(!insurer ? ["insurer"] : [])],
    };
  } else if (Object.hasOwn(engines, insurer)) {
    parts = engines[insurer as keyof typeof engines](policy, rateCardReview);
  } else {
    const reason = "The supplied corpus has no grid for the identified insurer.";
    parts = {
      od: component("unsupported", reason),
      tp: component("unsupported", reason),
      trace: [{ step: reason, sources: [{ file: "MANIFEST.json" }] }],
    };
  }
  if (kind === "satp") parts.od = component("inapplicable", "Stand-alone TP policy.");
  if (kind === "saod") parts.tp = component("inapplicable", "Stand-alone OD policy.");
  const states = [parts.od.status, parts.tp.status];
  const status = states.includes("ambiguous") ? "ambiguous" : states.includes("unsupported") ? "unsupported" : "resolved";
  const blockers: Blocker[] = (["od", "tp"] as const).flatMap<Blocker>(component => {
    const result = parts[component];
    if (result.status !== "ambiguous" && result.status !== "unsupported") return [];
    const fields = result.status === "ambiguous" ? [...new Set(parts.review_fields ?? [])] : [];
    const sources = parts.trace.filter(step => step.step === result.reason).flatMap(step => step.sources);
    const common = { component, reason: result.reason, sources };
    if (!fields.length) return [{ ...common, kind: "grid" as const, fields }];
    const policy = fields.filter(field => field !== "eligible_private_car_gwp");
    return [
      ...(policy.length ? [{ ...common, kind: "policy_fact" as const, fields: policy }] : []),
      ...(fields.includes("eligible_private_car_gwp") ? [{ ...common, kind: "external_fact" as const, fields: ["eligible_private_car_gwp"] }] : []),
    ];
  });
  return {
    ...parts, blockers, status, rule_version: (insurer === "tata-aig" ? `${RATE_CARD_VERSION}-tata-rto-v10` :
      insurer === "hdfc-ergo" ? `${RATE_CARD_VERSION}-hdfc-od-v8` :
      insurer === "godigit" ? `${RATE_CARD_VERSION}-digit-age-v5` :
      insurer === "reliance-indusind" ? `${RATE_CARD_VERSION}-reliance-v6` : RATE_CARD_VERSION) + "-evidence-v3",
    business_type: businessType || null,
    confidence: status === "ambiguous" ? { level: "low", reason: "At least one applicable rate is undetermined." } :
      { level: "high", reason: "The supplied source evidence establishes the rate or coverage decision." },
  };
}
