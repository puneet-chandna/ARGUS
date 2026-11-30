"use client";

import Image from "next/image";
import { useEffect, useId, useRef, useState } from "react";
import type { CSSProperties, FormEvent, KeyboardEvent } from "react";
import { commissionLabel, type Preferences } from "../lib/profile-settings";
import { ExportButton } from "./profile-export-button";
import { CitationChip } from "./citation-chip";
import { readerNotice } from "./ocr";
import { confirmationError, conflictFields, previousPolicySource, requiredReviewFields } from "../lib/review-fields";
import type { RunProgress } from "../lib/progress";
import type { Blocker, GwpPreview, RateCardQuestion, RateCardReview } from "../lib/rating/types";
import "./workspace.css";

export type Source = {
  file: string;
  page?: number;
  row?: string | number;
  sheet?: string;
  cells?: string;
  quote?: string;
  raw?: string;
  reader?: string;
  box?: [number, number, number, number] | null;
  url?: string;
  scope?: "previous_policy";
};

type Fact = {
  value: string | number | null;
  status: string;
  reason: string;
  evidence: Source[];
  rejected_evidence?: Source[];
  confirmation?: { file: string; page?: number; basis?: "previous_policy" };
};

type Decision = "resolved" | "ambiguous" | "unsupported";
type Rate = {
  applicable: boolean | null; rate: string | number | null; status: string; reason: string;
  next_step?: string; alternative_review_field?: "vehicle_class";
};
type Report = {
  status: Decision;
  confidence: { level: string; reason: string };
  od: Rate;
  tp: Rate;
  fields: Record<string, Fact>;
  blockers?: Blocker[];
  review_fields?: readonly string[];
  gwp_preview?: GwpPreview;
  rate_card_question?: RateCardQuestion;
  rate_card_review?: RateCardReview;
  trace: { step: string; sources: Source[] }[];
  rating_trace_start?: number;
  rule_version?: string;
  reader_failures?: Record<string, Record<string, string>>;
};

export type Run = {
  id: string;
  filename: string;
  display_name?: string | null;
  pinned?: boolean;
  deleting_at?: string | null;
  checksum: string;
  status: "queued" | "processing" | "complete" | "failed" | "cancelled";
  decision?: Decision | null;
  result?: Report | null;
  error?: string | null;
  created_at: string;
  revision: number;
  lease_until?: string | null;
  pdf_deleted_at?: string | null;
  pdf_cleanup_pending?: boolean;
  can_retry_ocr?: boolean;
  progress?: RunProgress | null;
  analysis_mode?: "instant" | "live" | null;
  ocr_mode?: "external" | "local" | null;
  duration_ms?: number | null;
};

type Clarification = { field: string; value: string; page?: number; source?: string; basis?: "previous_policy" };
type PolicyReviewSubmission = { confirmations: Clarification[]; revision: number; guided?: true };
export type ReviewSubmission = PolicyReviewSubmission | { rateCardReview: RateCardReview; revision: number };

const labels = {
  deleting: "Deletion pending",
  queued: "Queued",
  processing: "Analyzing",
  complete: "Completed",
  success: "Success",
  failed: "Interrupted",
  cancelled: "Cancelled",
  resolved: "Resolved",
  ambiguous: "Needs review",
  unsupported: "Unsupported",
};

const statusIcons = {
  resolved: "m3 8 3 3 7-7",
  success: "m3 8 3 3 7-7",
  ambiguous: "M8 4v4m0 3v.5",
  unsupported: "m5 5 6 6m0-6-6 6",
  failed: "M8 4v4m0 3v.5",
} as const;

export function RunStatus({ status, text }: { status: keyof typeof labels; text?: string }) {
  return <span className={`state ${status}`}>
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
      strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="7" />
      {status in statusIcons && <path d={statusIcons[status as keyof typeof statusIcons]} />}
    </svg>
    {text ?? labels[status]}
  </span>;
}


const fieldLabels: Record<string, string> = {
  engine_cc: "Engine capacity",
  current_ncb: "Current NCB",
  previous_ncb: "Previous NCB",
  rto: "RTO",
  rto_location: "RTO location",
  basic_od_premium: "Basic OD premium",
  net_od_premium: "Net OD premium",
  basic_tp_premium: "Basic TP premium",
  net_tp_premium: "Net TP premium",
  eligible_private_car_gwp: "Eligible private-car GWP",
};

function fieldName(field: string) {
  return fieldLabels[field] ?? field[0].toUpperCase() + field.slice(1).replaceAll("_", " ");
}

function factReason(reason: string) {
  return ({
    conflicting_readings: "The readings disagree.",
    ambiguous_date: "The date can be read more than one way.",
    incomplete_independent_page_coverage: "The readers could not verify every page.",
    insufficient_agreement: "Two independent readings could not verify this value.",
    invalid_or_ungrounded: "The reading could not be tied to policy evidence.",
    invalid_coverage_period: "The coverage dates are out of order.",
    premium_totals_disagree: "The printed premium and tax do not reconcile.",
    vehicle_body_style_only: "The reading describes the body style. Confirm how the vehicle is classified for this policy.",
  } as Record<string, string>)[reason] ?? "No value could be verified.";
}

function gridSource(source: Source) {
  return Boolean(source.sheet || source.row != null);
}

function Citation({ source, pdf, showFile = true, highlight }: { source: Source; pdf: string; showFile?: boolean; highlight?: boolean }) {
  if (gridSource(source)) {
    const location = source.sheet
      ? `${source.sheet}${source.cells ? `!${source.cells}` : ""}`
      : `${source.page ? `Page ${source.page} · ` : ""}${source.row}`;
    return <span className="run-grid-citation">
      <CitationChip label={location.replaceAll(" — ", " · ")} source={`${source.file} · ${location}`}
        className={highlight ? "run-location cited-cell" : "run-location"} />
      {source.url?.startsWith("https://") && <a href={source.url} target="_blank" rel="noreferrer">Open source</a>}
      {showFile && <span>{source.file}</span>}
    </span>;
  }
  if (source.page && !pdf) return <span>{source.file} · Page {source.page}</span>;
  if (source.page) return <a className="run-policy-link" href={`${pdf}#page=${source.page}`} target="_blank" rel="noreferrer"
    aria-label={`Open ${source.file}, page ${source.page}, in a new tab`}>Policy page {source.page}</a>;
  return <span>{source.file}</span>;
}

function Sources({ items, pdf }: { items: Source[]; pdf: string }) {
  if (!items.length) return null;
  const groups = new Map<string, Source[]>();
  for (const source of items) {
    const citation = JSON.stringify([source.file, source.page, source.sheet, source.cells, source.row]);
    const key = gridSource(source) ? `grid:${source.file}` : source.quote?.trim().toLowerCase().replace(/\s+/g, " ") || citation;
    const group = groups.get(key) ?? [];
    const duplicate = group.some(item => item.file === source.file && item.page === source.page &&
      item.sheet === source.sheet && item.cells === source.cells && item.row === source.row);
    if (!duplicate) group.push(source);
    groups.set(key, group);
  }
  return <ul className="run-sources" role="list">{[...groups].map(([key, group]) => <li key={key}>
    {group[0].quote && <blockquote>{group[0].quote}</blockquote>}
    {gridSource(group[0]) && <p className="run-grid-file">{group[0].file}</p>}
    <div className="run-citation-links">{group.map((source, index) =>
      <Citation key={index} source={source} pdf={pdf} showFile={false} />)}</div>
  </li>)}</ul>;
}

function readingGroups(evidence: Source[]) {
  const groups = new Map<string, Source[]>();
  for (const source of evidence) {
    if (!source.raw || !source.page) continue;
    const key = source.reader ?? "unknown";
    const readings = groups.get(key) ?? [];
    const duplicate = readings.findIndex(item => item.raw?.toLowerCase() === source.raw?.toLowerCase());
    if (duplicate === -1) readings.push(source);
    else if (!readings[duplicate].box && source.box) readings[duplicate] = source;
    groups.set(key, readings);
  }
  return [...groups.values()];
}

function GwpNote({ preview, pdf }: { preview: GwpPreview; pdf: string }) {
  const [whole, fraction] = preview.amount.split(".");
  const amount = `₹${BigInt(whole).toLocaleString("en-IN")}${fraction ? `.${fraction}` : ""}`;
  const grid = preview.sources.find(gridSource);
  const pages = [...new Map(preview.sources.filter(source => source.page && !gridSource(source))
    .map(source => [source.page, source])).values()];
  return <aside className="gwp-note" aria-label="Conditional OD estimate">
    <p><strong>Conditional OD estimate</strong></p>
    <p>If HDFC ERGO confirms <strong>{amount}</strong> is the eligible GWP for this lookup, enter <strong>{preview.amount}</strong> and
      cite that confirmation. That would give <strong>{preview.rate}% OD</strong> in <strong>Zone {preview.zone}</strong>.</p>
    <p>Until then, <strong>OD stays undetermined</strong> and <strong>TP stays unsupported</strong>.</p>
    <div className="run-citation-links">
      {pages.map(source => <Citation key={source.page} source={source} pdf={pdf} />)}
      {grid && <Citation source={grid} pdf={pdf} />}
    </div>
  </aside>;
}

function ConfirmField({ field, fact, page, openPage, pages, draft, conflicting, working, advanced, finalField, onConfirm, gwpPreview, pdf }: {
  field: string;
  fact?: Fact;
  page: number;
  openPage: (page: number, source?: Source) => void;
  pages: number;
  draft?: Clarification;
  conflicting: boolean;
  working: boolean;
  advanced: boolean;
  finalField: boolean;
  onConfirm: (value: Clarification) => void;
  gwpPreview?: GwpPreview;
  pdf: string;
}) {
  const brokerageRecord = field === "eligible_private_car_gwp";
  const groups = brokerageRecord ? [] : readingGroups(fact?.evidence ?? []);
  const prior = brokerageRecord || field.startsWith("previous_") ? [] :
    [...(fact?.evidence ?? []), ...(fact?.rejected_evidence ?? [])].filter(source => source.raw && source.page &&
      previousPolicySource(source) && !confirmationError(field, source.raw));
  const candidates = groups.flat().filter(source => source.raw && !previousPolicySource(source) && !confirmationError(field, source.raw));
  const suggestion = candidates[0] && candidates.every(source => source.raw?.toLowerCase() === candidates[0].raw?.toLowerCase())
    ? candidates[0] : undefined;
  const [custom, setCustom] = useState(!conflicting || Boolean(draft));
  const [value, setValue] = useState(draft?.value ?? "");
  const [source, setSource] = useState(draft?.source ?? "");
  const [basis, setBasis] = useState(draft?.basis);
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const answer = value.trim();
  const citedPage = page;
  const sourceReady = brokerageRecord ? Boolean(source.trim()) : citedPage > 0 && citedPage <= pages;

  function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!answer || !sourceReady || working) return;
    const error = confirmationError(field, answer);
    setError(error ?? "");
    if (!error) onConfirm({ field, value: answer, ...(basis && { basis }),
      ...(brokerageRecord ? { source: source.trim() } : { page: citedPage }) });
  }

  return <article className="run-review" data-advanced={advanced} aria-labelledby="review-editor-title">
    <h3 id="review-editor-title">{fieldName(field)}</h3>
    {draft && <p className="review-confirmed">Confirmed for this review · {draft.value} · {draft.source ?? `Page ${draft.page}`}</p>}
    <p>{brokerageRecord ? "Enter the eligible comprehensive plus stand-alone OD private-car gross written premium. Exclude stand-alone TP. Use the amount reported in the brokerage records for the applicable slab."
      : conflicting ? `The readings disagree on ${fieldName(field).toLowerCase()}. Compare each value with its page in the original policy.`
      : field === "policy_type" ? "Copy the full policy title from the policy schedule."
      : field === "insurer" ? "Use the current insurer named in the policy schedule."
      : field === "rto" ? "Copy the RTO code from the vehicle registration. For Delhi, include the class letter, such as DL-09C."
      : field === "fuel" ? "Use the fuel type printed in the vehicle details."
      : field === "engine_cc" ? "Use the cubic capacity printed in the vehicle details, in cc."
      : "Enter the value shown in the original policy."}</p>
    {prior.length > 0 && <aside className="run-notice" aria-label="Previous-policy evidence">
      <p>A previous policy prints this value. Use it only if you confirm it still applies to the current policy.</p>
      {Array.from(new Map(prior.map(item => [`${item.page}:${item.raw}`, item])).values()).map(item =>
        <button key={`${item.page}:${item.raw}`} type="button" className="button secondary" disabled={!pages || working}
          onClick={() => { setValue(item.raw!); setBasis("previous_policy"); setCustom(true); setError(""); openPage(item.page!, item); }}>
          Use previous-policy value · {item.raw}
        </button>)}
      {basis && <p>Confirming this value records your decision to reuse it for the current policy.</p>}
    </aside>}
    {brokerageRecord && gwpPreview && <GwpNote preview={gwpPreview} pdf={pdf} />}
    <form onSubmit={confirm} className="review-confirmation">
      {conflicting && <div className="review-readings">
        {groups.map((sources, index) => <section key={index} data-reader={index + 1}>
          <h4>Reading {index + 1}</h4>
          <ul>{sources.map(source => <li key={source.raw}>
            <mark>{source.raw}</mark>
            {source.quote && source.quote !== source.raw && <blockquote>{source.quote}</blockquote>}
            <div className="reading-actions">
              <button className="button secondary" type="button" onClick={() => openPage(source.page!, source)}
                disabled={!pages || source.page! > pages || working}>View page {source.page}</button>
              <button className="button secondary" type="button"
                onClick={() => { setValue(source.raw ?? ""); setBasis(undefined); setCustom(true); setError(""); openPage(source.page!, source); }}
                disabled={!pages || source.page! > pages || working || Boolean(confirmationError(field, source.raw!))}>
                Use reading {index + 1}
              </button>
            </div>
            {!source.box && <small>Page cited · exact region unavailable</small>}
          </li>)}</ul>
        </section>)}
        {groups.length === 1 && <section><h4>Reading 2</h4><p>No independent value to compare.</p></section>}
      </div>}
      {conflicting && <button type="button" className="button secondary" aria-pressed={custom} disabled={working}
        onClick={() => { setCustom(true); setError(""); requestAnimationFrame(() => input.current?.focus()); }}>
        Enter a custom value
      </button>}
      {!conflicting && suggestion?.page && suggestion.page <= pages && <button type="button" className="button secondary"
        disabled={working} onClick={() => {
          setValue(suggestion.raw ?? ""); setBasis(undefined); setError(""); openPage(suggestion.page!, suggestion);
        }}>Use suggested value · {suggestion.raw}</button>}
      {(custom || brokerageRecord) && <label>{brokerageRecord ? "Eligible GWP in rupees" : "Value from the policy"}
        <input ref={input} value={value} onChange={event => { setValue(event.target.value); setBasis(undefined); setError(""); }}
          maxLength={220} required disabled={working} />
      </label>}
      {custom && field.endsWith("_date") && <p>Use YYYY-MM-DD.</p>}
      {brokerageRecord ? <label>GWP source
        <input value={source} onChange={event => setSource(event.target.value)} maxLength={220} required disabled={working} />
      </label> : citedPage > 0 && <p>Source · page {citedPage}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <button type="submit" className="button primary" disabled={working || !answer || !sourceReady}>
        {finalField ? "Update and recalculate" : draft ? "Update confirmation" : "Confirm value"}
      </button>
    </form>
  </article>;
}

function ReviewDesk({ fields, required, conflicts, drafts, report, run, pdf, working, onDraft, onConfirm, onClose }: {
  fields: string[];
  required: readonly string[];
  conflicts: readonly string[];
  drafts: Record<string, Clarification>;
  onDraft: (answer: Clarification) => void;
  report: Report;
  run: Run;
  pdf: string;
  working: boolean;
  onConfirm: (value: PolicyReviewSubmission) => Promise<void>;
  onClose: () => void;
}) {
  const [selection, setSelection] = useState(fields[0]);
  const [page, setPage] = useState(() => drafts[fields[0]]?.page ?? report.fields[fields[0]]?.evidence.find(source => source.page)?.page ?? 1);
  const [target, setTarget] = useState<Source>();
  const [error, setError] = useState("");
  const [pages, setPages] = useState(0);
  const [retry, setRetry] = useState(0);
  const [pageError, setPageError] = useState(false);
  const [badImage, setBadImage] = useState<number>();
  const [discovered, setDiscovered] = useState<string[] | null>(null);
  const [checking, setChecking] = useState(false);
  const [checked, setChecked] = useState(false);
  const [lastConfirmed, setLastConfirmed] = useState("");
  const preview = useRef<AbortController | null>(null);
  const saving = useRef(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const viewer = useRef<HTMLElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const picker = useRef<HTMLSelectElement>(null);
  const queue = [...new Set([...fields, ...Object.keys(drafts), ...(discovered ?? [])])];
  const field = queue.includes(selection) ? selection : queue[0];
  const pending = discovered ?? required.filter(name => !drafts[name]);
  const busy = working || checking;
  const answers = Object.values(drafts);
  const uncheckedConflicts = conflicts.some(name => !drafts[name]);
  const finalField = !pending.some(name => name !== field) && !conflicts.some(name => name !== field && !drafts[name]);
  const canSave = checked && answers.length > 0;
  const ready = canSave && pending.length === 0 && !uncheckedConflicts;
  const partial = canSave && !ready;
  const savingLabel = partial ? "Saving confirmed details…" : "Recalculating commission…";
  const fieldConflicts = new Set<string>(conflictFields(report));
  const annotations = fieldConflicts.has(field) ? readingGroups(report.fields[field]?.evidence ?? []) : [];
  const currentPage = pages ? Math.min(page, pages) : page;
  const url = `/api/runs/${run.id}/pages`;

  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
    picker.current?.focus();
    return () => preview.current?.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    fetch(url, { signal: controller.signal, cache: "no-store" })
      .then(async response => {
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (!Number.isInteger(data.pages) || data.pages < 1 || data.pages > 60) throw new Error();
        if (!controller.signal.aborted) setPages(data.pages);
      })
      .catch(() => { if (!controller.signal.aborted) setPageError(true); });
    return () => controller.abort();
  }, [url, retry]);

  function scrollToRegion(source = target) {
    if (!source?.box || !canvas.current || !viewer.current) return;
    const bar = viewer.current.querySelector<HTMLElement>(".review-pdf-bar");
    viewer.current.scrollTo({ top: canvas.current.offsetTop + source.box[1] * canvas.current.offsetHeight - (bar?.offsetHeight ?? 0) - 28 });
  }

  function openPage(next: number, source?: Source) {
    if (next === currentPage && source?.box) scrollToRegion(source);
    else viewer.current?.scrollTo({ top: 0 });
    setBadImage(undefined);
    setTarget(source);
    setPage(next);
  }

  function selectField(next: string) {
    setSelection(next);
    openPage(drafts[next]?.page ?? report.fields[next]?.evidence.find(source => source.page)?.page ?? 1);
  }

  async function checkRemaining(confirmations = answers, finishWhenReady = false) {
    if (preview.current || saving.current) return;
    const controller = new AbortController();
    preview.current = controller;
    setError("");
    setChecked(false);
    setChecking(true);
    try {
      const response = await fetch(`/api/runs/${run.id}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmations, revision: run.revision, preview: true }),
        signal: controller.signal,
      });
      const result = await response.json();
      if (controller.signal.aborted) return;
      if (!response.ok || !Array.isArray(result.remaining)) {
        throw new Error(result.error || "Could not check the remaining details.");
      }
      const next = result.remaining as string[];
      setDiscovered(next);
      setChecked(true);
      const nextField = next[0] ?? conflicts.find(name => !confirmations.some(answer => answer.field === name));
      if (nextField) {
        selectField(nextField);
        requestAnimationFrame(() => picker.current?.focus());
        return;
      }
      if (!finishWhenReady || !await save(confirmations, true)) {
        requestAnimationFrame(() => saveButton.current?.focus());
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setError(error instanceof Error ? error.message : "Could not check the remaining details.");
      }
    } finally {
      preview.current = null;
      if (!controller.signal.aborted) setChecking(false);
    }
  }

  function confirm(answer: Clarification) {
    if (working || preview.current || saving.current) return;
    onDraft(answer);
    setLastConfirmed(fieldName(answer.field));
    void checkRemaining(Object.values({ ...drafts, [answer.field]: answer }), true);
  }

  async function save(confirmations: Clarification[], guided: boolean) {
    if (saving.current) return false;
    saving.current = true;
    setError("");
    try {
      await onConfirm({ confirmations, revision: run.revision, ...(guided && { guided: true }) });
      return true;
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not save the review. Try again.");
      return false;
    } finally {
      saving.current = false;
    }
  }

  function submit() {
    if (!canSave || busy || preview.current) return;
    void save(answers, ready);
  }

  return <dialog ref={dialog} className="review-desk" aria-labelledby="review-title" onClose={onClose}
    onCancel={event => {
      if (working || saving.current) event.preventDefault();
      else preview.current?.abort();
    }}>
    <header className="review-header">
      <div><h2 id="review-title">{conflicts.length ? "Resolve OCR conflicts" : "Verify policy details"}</h2>
        <p>{run.display_name || run.filename}</p></div>
      <button className="button secondary" type="button" disabled={working} onClick={() => {
        if (saving.current) return;
        preview.current?.abort();
        dialog.current?.close();
      }}>
        Back to report
      </button>
    </header>
    <div className="review-layout">
      <section ref={viewer} className="review-pdf" tabIndex={0} aria-labelledby="review-pdf-title">
        <div className="review-pdf-bar">
          <h3 id="review-pdf-title">Original policy</h3>
          {pages > 0 && <label>Page
            <select value={currentPage} onChange={event => openPage(Number(event.target.value))} disabled={busy}>
              {Array.from({length: pages}, (_, index) => <option key={index} value={index + 1}>{index + 1} of {pages}</option>)}
            </select>
          </label>}
          <a href={`${pdf}#page=${currentPage}`} target="_blank" rel="noreferrer">Open full PDF</a>
        </div>
        {pageError ? <div className="review-pdf-status">
          <p>Could not load the policy pages.</p>
          <button type="button" className="button secondary" onClick={() => { setPageError(false); setRetry(n => n + 1); }}>Try again</button>
        </div> : pages === 0 ? <p className="review-pdf-status" role="status">Loading policy pages…</p>
          : badImage === currentPage ? <p className="review-pdf-status">Preview unavailable. Open the original PDF to read this page.</p>
          : <div ref={canvas} className="review-page">
            <Image key={currentPage} src={`${url}?page=${currentPage}`} unoptimized height={2048} width={1448}
              alt={`Page ${currentPage} of ${run.filename}`} onLoad={() => scrollToRegion()} onError={() => setBadImage(currentPage)} />
            {annotations.flatMap((sources, group) => sources.map((source, index) => {
              if (source.page !== currentPage || !source.box) return null;
              const [left, top, right, bottom] = source.box;
              if (!(left >= 0 && left < right && right <= 1 && top >= 0 && top < bottom && bottom <= 1)) return null;
              return <span key={`${group}-${index}`} className="review-region" data-reader={group + 1}
                data-active={target === source} aria-hidden="true"
                style={{ left: `${left * 100}%`, top: `${top * 100}%`, width: `${(right - left) * 100}%`, height: `${(bottom - top) * 100}%` }}>
                <span>Reading {group + 1}</span>
              </span>;
            }))}
          </div>}
      </section>
      <div className="review-editor">
        <label className="review-field-picker">Field to review
          <select ref={picker} value={field} disabled={busy} onChange={event => selectField(event.target.value)}>
            {queue.map(name => <option key={name} value={name}>{fieldName(name)}{drafts[name] ? " · Confirmed" : ""}</option>)}
          </select>
        </label>
        <ConfirmField key={field} field={field} fact={report.fields[field]} page={currentPage} openPage={openPage} pages={pages}
          draft={drafts[field]} conflicting={fieldConflicts.has(field)} working={busy} advanced={Boolean(lastConfirmed)}
          finalField={finalField} onConfirm={confirm}
          gwpPreview={report.gwp_preview} pdf={pdf} />
      </div>
    </div>
    <footer className="review-footer">
      <div>
        <p role="status">
          {lastConfirmed && <strong key={lastConfirmed} className="review-step-done">{lastConfirmed} confirmed. </strong>}
          {working ? savingLabel
            : checking ? "Checking what’s still needed…" : ready ? "Ready to recalculate."
            : checked && uncheckedConflicts ? "You can save confirmed details while the other readings remain in review."
            : pending.length === 1 ? "One detail remaining." : pending.length ? `${pending.length} details remaining.` : ""}
        </p>
        {error && <p className="error" role="alert">{error}</p>}
      </div>
      {!checked && answers.length > 0 && !busy && <button type="button" className="button secondary"
        onClick={() => void checkRemaining()}>Check remaining details</button>}
      <button ref={saveButton} type="button" className="button primary" disabled={busy || !canSave} onClick={submit}>
        {working && <span className="review-spinner" aria-hidden="true" />}
        {working ? savingLabel : partial ? "Save confirmed details" : "Recalculate commission"}
      </button>
    </footer>
  </dialog>;
}

function Commission({ label, abbreviation, part, sharedReason, preferences }: {
  label: string; abbreviation: string; part: Rate; sharedReason: boolean; preferences?: Preferences;
}) {
  const rate = part.rate != null ? commissionLabel(part.rate, preferences) : part.applicable === false
    ? "Inapplicable" : part.status === "unsupported" ? "Unsupported" : "Undetermined";
  return <div className="run-coverage" data-status={part.status}>
    <dt><span className="run-coverage-code">{abbreviation}</span>{label}</dt>
    <dd>
      <strong className={part.rate != null ? "run-rate run-rate-numeric" : "run-rate"}>{rate}</strong>
      {!sharedReason && <p>{part.reason}</p>}
    </dd>
  </div>;
}

function Facts({ entries, pdf }: { entries: [string, Fact][]; pdf: string }) {
  return <dl className="run-fact-list">{entries.map(([field, fact]) => <div key={field} className="run-fact">
    <dt>{fieldName(field)}</dt>
    <dd>
      {fact.value != null ? <strong>{fact.value}</strong> : factReason(fact.reason)}
      {fact.confirmation && <p className="run-source-note">{fact.confirmation.basis === "previous_policy"
        ? "Reviewer confirmed previous-policy value for current policy · " : fact.confirmation.page ? "Reviewer confirmed on " : "Reviewer source · "}
        <Citation source={fact.confirmation} pdf={pdf} /></p>}
      <Sources items={fact.evidence} pdf={pdf} />
    </dd>
  </div>)}</dl>;
}

function Trace({ steps, pdf }: { steps: Report["trace"]; pdf: string }) {
  return <ol className="run-trace" role="list">{steps.map((step, index) => <li key={index} style={{ "--trace-index": index } as CSSProperties}>
    <span aria-hidden="true" className="run-trace-index">{index + 1}</span>
    <div>
      <p>{step.step}</p>
      <Sources items={step.sources} pdf={pdf} />
    </div>
  </li>)}</ol>;
}

type Panel = "trace" | "facts";

function RateCardForm({ question, decision, working, onSave }: {
  question: RateCardQuestion;
  decision?: RateCardReview;
  working: boolean;
  onSave: (review: RateCardReview) => Promise<void>;
}) {
  const name = useId();
  const [applies, setApplies] = useState(decision?.applies);
  const [source, setSource] = useState(decision?.source ?? "");
  const [error, setError] = useState("");
  const saving = useRef(false);
  const unchanged = decision?.applies === applies && (decision?.source ?? "") === source.trim();
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (working || saving.current || applies === undefined || unchanged) return;
    const reference = source.trim();
    if (applies && !reference) {
      setError("Enter a source confirming that the rate card applies.");
      return;
    }
    setError("");
    saving.current = true;
    try {
      await onSave({ key: question.key, applies, ...(reference && { source: reference }) });
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not save the rate-card decision.");
    } finally {
      saving.current = false;
    }
  }
  return <form className="run-rate-review" onSubmit={submit}>
    <fieldset disabled={working}>
      <legend>Does the cited {question.column} rate card apply on {question.date}?</legend>
      <label><input type="radio" name={name} checked={applies === true} onChange={() => {
        setApplies(true); setSource(decision?.applies === true ? decision.source ?? "" : ""); setError("");
      }} />
        Yes, this rate card applies
      </label>
      <label><input type="radio" name={name} checked={applies === false} onChange={() => {
        setApplies(false); setSource(decision?.applies === false ? decision.source ?? "" : ""); setError("");
      }} />
        No, a different rate card is needed
      </label>
      {applies !== undefined && <label className="run-rate-source">
        {applies ? "Confirmation source" : "Source (optional)"}
        <input value={source} onChange={event => { setSource(event.target.value); setError(""); }}
          maxLength={220} required={applies}
          placeholder="For example, Tata AIG email and date" />
      </label>}
    </fieldset>
    {error && <p role="alert" className="error">{error}</p>}
    <button type="submit" className="button primary"
      disabled={working || unchanged || applies === undefined || (applies && !source.trim())}>
      {working ? "Saving…" : "Save and recalculate"}
    </button>
  </form>;
}

type RunResultProps = {
  run: Run;
  preferences?: Preferences;
} & (
  | { readOnly: true; working?: never; onProcess?: never; onConfirm?: never }
  | { readOnly?: false; working: boolean; onProcess: () => Promise<void>; onConfirm: (value: ReviewSubmission) => Promise<void> }
);

export function RunResult({ run, working = false, onProcess, onConfirm, preferences, readOnly }: RunResultProps) {
  const baseId = useId();
  const [panel, setPanel] = useState<Panel>("trace");
  const tabButtons = useRef<Partial<Record<Panel, HTMLButtonElement>>>({});
  const pdf = readOnly || run.pdf_deleted_at || run.pdf_cleanup_pending ? "" : `/api/runs/${run.id}/pdf`;
  const report = run.result;
  const status = report?.status ?? (run.status === "processing" ? "failed" : run.status);
  const seconds = Math.round((run.duration_ms ?? 0) / 1000);
  const notice = readerNotice(report?.reader_failures);
  const facts = Object.entries(report?.fields ?? {});
  const confirmed = facts.filter(([, fact]) => fact.value != null &&
    (fact.status === "accepted" || fact.status === "confirmed_by_reviewer"));

  const required = report && !run.deleting_at && pdf ? requiredReviewFields(report) : [];
  const conflicts = report ? conflictFields(report).filter(field => required.includes(field)) : [];
  const policyReason = report?.blockers?.find(blocker => blocker.kind === "policy_fact" &&
    blocker.fields.some(field => required.includes(field)))?.reason;
  const gridRequests = report?.blockers?.filter(blocker =>
    blocker.kind === "grid" && report[blocker.component].next_step) ?? [];
  const rateQuestion = onConfirm && !run.deleting_at ? report?.rate_card_question : undefined;
  const traceStart = report?.rating_trace_start ?? 0;
  const decisions = report?.trace.slice(traceStart) ?? [];
  const policyTrace = report?.trace.slice(0, traceStart) ?? [];
  const cited = decisions.findLast(step => step.sources.some(gridSource))?.sources.findLast(gridSource);
  const [reviewQueue, setReviewQueue] = useState<string[]>([]);
  const [drafts, setDrafts] = useState<Record<string, Clarification>>({});
  const [confirmationMessage, setConfirmationMessage] = useState("");
  const brokerageGwp = required.length === 1 && required[0] === "eligible_private_car_gwp";
  const reviewAction = brokerageGwp ? "Add brokerage GWP" : conflicts.length ? "Resolve OCR conflicts" :
    required.length === 1 && required[0] === "rto" ? "Verify registration code" : "Verify policy details";
  const alternative = report?.od.alternative_review_field ?? report?.tp.alternative_review_field;

  function openReview(field?: string) {
    setConfirmationMessage("");
    setReviewQueue([...new Set([...(field ? [field] : []), ...required, ...Object.keys(drafts)])]);
  }

  const tabs: { id: Panel; text: string; count: number }[] = [
    { id: "trace", text: "Decision trace", count: decisions.length },
    { id: "facts", text: "Policy facts", count: confirmed.length },
  ];
  const activePanel = panel;
  const sharedReason = Boolean(report?.od.reason && report.od.reason === report.tp.reason);

  function activateTab(id: Panel) {
    setPanel(id);
    tabButtons.current[id]?.focus();
  }

  function navigateTabs(event: KeyboardEvent<HTMLDivElement>) {
    const current = tabs.findIndex(tab => tab.id === activePanel);
    let next: number;
    switch (event.key) {
      case "ArrowRight": next = (current + 1) % tabs.length; break;
      case "ArrowLeft": next = (current + tabs.length - 1) % tabs.length; break;
      case "Home": next = 0; break;
      case "End": next = tabs.length - 1; break;
      default: return;
    }
    event.preventDefault();
    activateTab(tabs[next].id);
  }

  return <section id="result" className="run-report analysis-card" aria-labelledby="result-title" tabIndex={-1}>
    <header className="run-head">
      <div className="result-identity">
        {report && <span className="result-eye" aria-hidden="true"><svg viewBox="0 0 32 24" fill="none">
          <path d="M2 12Q16-3 30 12Q16 27 2 12Z" stroke="currentColor" strokeWidth="1.5" />
          <rect x="13" y="9" width="6" height="6" rx="1" fill="currentColor" />
        </svg></span>}
        <div className="run-heading">
        <h1 id="result-title" tabIndex={-1}>{run.display_name || run.filename}</h1>
        {run.display_name && <p className="run-original-name">{run.filename}</p>}
        <p className="run-state"><RunStatus status={run.deleting_at ? "deleting" : status} /></p>
        {report && run.analysis_mode && <p className="cache-chip" data-hit={run.analysis_mode === "instant"}>
          {run.analysis_mode === "instant" ? "From saved analysis" : `${run.ocr_mode === "local" ? "Local analysis" : "Live OCR"}, ${seconds >= 60 ? `${Math.floor(seconds / 60)}m ` : ""}${seconds % 60}s`}
        </p>}
        </div>
      </div>
      {!run.deleting_at && pdf && <a className="button secondary run-open-original" href={pdf} target="_blank" rel="noreferrer" aria-label="Open original PDF in a new tab">
        Open original PDF
      </a>}
      {report && !readOnly && !run.deleting_at && <ExportButton type="run" runId={run.id} />}
    </header>
    {(run.pdf_deleted_at || run.pdf_cleanup_pending) && <p className="notice">
      {run.pdf_deleted_at ? "The original PDF was deleted after analysis." : "The original PDF is pending deletion."} Policy facts and rate evidence are still available.
    </p>}
    {report ? <>
      <section aria-labelledby="commission-title" className="run-outcome">
        <h2 id="commission-title">Broker commission</h2>
        <dl className="run-coverage-grid">
          <Commission label="Own damage" abbreviation="OD" part={report.od} sharedReason={sharedReason} preferences={preferences} />
          <Commission label="Third party" abbreviation="TP" part={report.tp} sharedReason={sharedReason} preferences={preferences} />
        </dl>
        {sharedReason && <p className="run-shared-reason">{report.od.reason}</p>}
        <div className="run-confidence">
          {cited && <p className="result-grid-evidence">Grid evidence: <Citation source={cited} pdf={pdf} highlight /></p>}
          <p><strong>{report.confidence.level} confidence.</strong> {report.confidence.reason}</p>
          {decisions.length > 0 && <button type="button" className="run-evidence-link" onClick={() => {
            activateTab("trace");
            tabButtons.current.trace?.scrollIntoView({ block: "start" });
          }}>View decision evidence</button>}
        </div>
      </section>
      {confirmationMessage && <p className="review-confirmed" role="status">{confirmationMessage}</p>}
      {run.status === "complete" && run.error && <p className="notice" role="status">{run.error}</p>}
      {onProcess && run.can_retry_ocr && notice && <div className="run-notice">
        <p>{notice}</p>
        <button type="button" className="button secondary" onClick={onProcess} disabled={working}>Retry OCR from saved PDF</button>
      </div>}
      {required.length > 0 && <section className="run-review-prompt" data-brokerage={brokerageGwp || undefined} aria-labelledby="required-review-title">
        <header>
          <div>
            <h2 id="required-review-title">{brokerageGwp ? "Brokerage GWP needed for own damage" :
              required.length === 1 ? "One policy detail to review" : `${required.length} policy details to review`}</h2>
            <p>{brokerageGwp ? "Get the eligible private-car GWP from the brokerage records to choose the rate slab."
              : policyReason || "Check these details against the original PDF."}</p>
          </div>
          <div className="run-review-actions">
            <button type="button" className="button primary" onClick={() => openReview()}>{reviewAction}</button>
            {alternative && <button type="button" className="button secondary" onClick={() => openReview(alternative)}>
              Verify printed vehicle class
            </button>}
          </div>
        </header>
        <ul>
          {required.map(field => {
            const fact = report.fields[field];
            const pages = field === "eligible_private_car_gwp" ? [] :
              [...new Set(fact?.evidence.flatMap(source => source.page ? [source.page] : []) ?? [])];
            return <li key={field}>
              <button type="button" className="run-review-field" onClick={() => openReview(field)}>
                {fieldName(field)}
              </button>
              <p>{field === "eligible_private_car_gwp"
                ? "Include comprehensive and stand-alone own damage. Exclude stand-alone third party."
                : factReason(fact?.reason ?? "")}</p>
              {pages.length > 0 && <div className="run-citation-links">
                {pages.map(page => <Citation key={page} source={{ file: run.filename, page }} pdf={pdf} />)}
              </div>}
            </li>;
          })}
        </ul>
      </section>}
      {(gridRequests.length > 0 || rateQuestion) && <section className="run-review-prompt" data-rate-evidence aria-labelledby="rate-evidence-title">
        <h2 id="rate-evidence-title" tabIndex={-1}>{gridRequests.length > 0 ? "Rate card evidence needed" : "Rate card applicability"}</h2>
        {gridRequests.map(blocker => <div key={blocker.component}>
          <p><strong>{report[blocker.component].next_step}</strong></p>
          <p>{blocker.reason}</p>
          <Sources items={blocker.sources} pdf={pdf} />
        </div>)}
        {rateQuestion && gridRequests.length === 0 && <Sources items={[rateQuestion.source]} pdf={pdf} />}
        {rateQuestion && onConfirm && <RateCardForm key={run.revision} question={rateQuestion}
          decision={report.rate_card_review} working={working}
          onSave={async rateCardReview => {
            await onConfirm({ rateCardReview, revision: run.revision });
            setConfirmationMessage("Rate-card decision saved. Commission recalculated.");
            requestAnimationFrame(() => document.getElementById("rate-evidence-title")?.focus());
          }} />}
      </section>}
      {notice && !run.can_retry_ocr && <details className="run-notice">
        <summary>OCR details</summary>
        <p>{notice}</p>
      </details>}
      {onConfirm && pdf && reviewQueue.length > 0 && <ReviewDesk key={run.revision} fields={reviewQueue} required={required} conflicts={conflicts} drafts={drafts}
        report={report} run={run} pdf={pdf} working={working} onDraft={answer => setDrafts(current => ({ ...current, [answer.field]: answer }))}
        onClose={() => setReviewQueue([])} onConfirm={async value => {
          await onConfirm(value);
          setDrafts({});
          setReviewQueue([]);
          setConfirmationMessage(value.guided
            ? "Review saved. Commission recalculated."
            : "Confirmed details saved.");
          requestAnimationFrame(() => document.getElementById("result")?.focus());
        }} />}


      <div className="run-evidence">
        <div className="run-tabs" role="tablist" aria-label="Analysis details" onKeyDown={navigateTabs}>
          {tabs.map(({ id, text, count }) => <button key={id} type="button" role="tab"
            ref={button => { if (button) tabButtons.current[id] = button; else delete tabButtons.current[id]; }}
            id={`${baseId}-${id}-tab`} aria-controls={`${baseId}-${id}`} aria-selected={activePanel === id}
            tabIndex={activePanel === id ? 0 : -1} onClick={() => setPanel(id)}>
            {text}{count > 0 && <span className="run-tab-count" aria-hidden="true">{count}</span>}
          </button>)}
        </div>
        {tabs.map(({ id }) => <div className="run-pane" key={id} id={`${baseId}-${id}`}
          role="tabpanel" aria-labelledby={`${baseId}-${id}-tab`} tabIndex={0} hidden={activePanel !== id}>
          {activePanel === id && (id === "trace" ? <>
            {decisions.length ? <Trace steps={decisions} pdf={pdf} /> :
              <p className="run-empty">A rate-card lookup needs verified policy facts. Check the Policy facts tab for fields that could not be read.</p>}
            {policyTrace.length > 0 && <details className="run-unverified">
              <summary>Verified policy inputs</summary>
              <Trace steps={policyTrace} pdf={pdf} />
            </details>}
            {report.rule_version && <p className="run-source-note">Rate-card version {report.rule_version}</p>}
          </> : <>
            {confirmed.length > 0
              ? <Facts entries={confirmed} pdf={pdf} />
              : <p className="run-empty">No policy facts could be verified for this run.</p>}
          </>)}
        </div>)}
      </div>
    </> : <div className="run-job">
      <div>
        <p>{run.error || "The original PDF is saved. You can resume analysis from this run."}</p>
        {onProcess && run.status !== "complete" && <button type="button" className="button primary" onClick={onProcess} disabled={working}>
          {["failed", "cancelled"].includes(status) ? "Retry analysis" : "Resume analysis"}
        </button>}
      </div>
    </div>}
  </section>;
}
