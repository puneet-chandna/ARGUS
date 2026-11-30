import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { canonical, decide, extract, PdfError, type PageRead } from "../lib/ingestion/index.ts";
import { grounded, type Candidate } from "../lib/ingestion/facts.ts";
import { cacheKey, readLive } from "../lib/ingestion/providers.ts";
import { syntheticPdf } from "./fixtures/pdf.ts";

const read = (reader: PageRead["reader"], page: number, value: string, quote = `Engine capacity: ${value} cc`): PageRead => ({
  reader, model: reader, page, transcript: quote,
  candidates: [{field: "engine_cc", value, quote, box: null}],
});

test("fields require two independently grounded reads of the same page", () => {
  const sarvam = read("sarvam", 1, "998");
  const nvidia = read("nvidia-super-vl", 1, "998");
  assert.equal(decide("source.pdf", [sarvam, nvidia]).engine_cc.value, "998");
  assert.equal(decide("source.pdf", [sarvam, sarvam]).engine_cc.reason, "insufficient_agreement");
  assert.equal(decide("source.pdf", [sarvam, {...nvidia, page: 2}]).engine_cc.value, null);
  assert.equal(decide("source.pdf", [sarvam, {...nvidia, transcript: "Seats: 998"}]).engine_cc.value, null);
  assert.equal(decide("source.pdf", [sarvam, nvidia], false).engine_cc.reason, "incomplete_independent_page_coverage");
});

test("a quote-only reading needs an independent same-page transcript", () => {
  const sarvam = { ...read("sarvam", 11, "998"), transcript: "", quoteOnly: true as const };
  const peer = read("nvidia-super-vl", 11, "998");
  assert.equal(decide("source.pdf", [sarvam, peer]).engine_cc.value, "998");
  assert.equal(decide("source.pdf", [sarvam, {...peer, page: 12}]).engine_cc.value, null);
  assert.equal(decide("source.pdf", [sarvam, {...peer, candidates: []}]).engine_cc.value, null);
  assert.equal(decide("source.pdf", [sarvam, {...peer, transcript: ""}]).engine_cc.value, null);
});

test("later page disagreement preserves both citations and prevents acceptance", () => {
  const decisions = decide("source.pdf", [
    read("sarvam", 1, "998"), read("nvidia-super-vl", 1, "998"),
    read("sarvam", 2, "1086"), {...read("nvidia-super-vl", 2, "1086"), candidates: []},
  ]);
  assert.equal(decisions.engine_cc.reason, "conflicting_readings");
  assert.equal(decisions.engine_cc.value, null);
  assert.deepEqual(decisions.engine_cc.evidence.map(({file, page}) => [file, page]), [
    ["source.pdf", 1], ["source.pdf", 1], ["source.pdf", 2],
  ]);
});

test("extraction runs one PDF renderer at a time without skipping queued pages", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "argus-render-test-"));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const path = process.env.PATH;
  // Fail a render if another child is already running, then delegate to Poppler.
  await writeFile(join(directory, "pdftoppm"), `#!/bin/sh
lock="\${0%/*}/running"
mkdir "$lock" 2>/dev/null || exit 1
trap 'rmdir "$lock"' EXIT
sleep 0.1
PATH="\${PATH#*:}" pdftoppm "$@"
`, { mode: 0o700 });
  process.env.PATH = `${directory}:${path}`;
  t.after(() => { process.env.PATH = path; });
  const completed: number[] = [];
  await extract(syntheticPdf("First", "Second", "Third"), "concurrent.pdf", false, undefined,
    async (_done, _total, event) => { completed.splice(0, completed.length, ...event.completedPages); });
  assert.deepEqual(completed.sort((a, b) => a - b), [1, 2, 3]);
});

test("RTO location punctuation spacing does not trigger a false OCR conflict", () => {
  const reads = (["sarvam", "nvidia-super-vl"] as const).map((reader, i) => {
    const value = i === 0 ? "Kanpur Nagar, UTTAR PRADESH" : "Kanpur Nagar,UTTAR PRADESH";
    const quote = `RTO Location ${value}`;
    return { reader, model: reader, page: 1, transcript: quote,
      candidates: [{ field: "rto_location" as const, value, quote, box: null }] };
  });
  const result = decide("source.pdf", reads).rto_location;
  assert.equal(result.value, "kanpur nagar, uttar pradesh");
  assert.equal(result.evidence.length, 2);
});

test("RTO location needs a registration authority label and vehicle class excludes policy titles", () => {
  const valid = (field: Candidate["field"], value: string, quote: string) =>
    grounded({ field, value, quote, box: null }, quote);
  assert.ok(valid("rto_location", "Delhi", "RTO Location: Delhi"));
  assert.ok(!valid("rto_location", "Delhi", "Address for Communication: New Delhi"));
  assert.ok(!valid("rto_location", "Mumbai", "Place of issue: Mumbai"));
  assert.ok(!valid("vehicle_class", "Auto Secure - Liability Only Policy", "Auto Secure - Liability Only Policy"));
});

test("transcribed registrations and current premium NCB work across policies", () => {
  for (const [plate, rto] of [["MH-12-AB-0123", "MH12"], ["UP 78 CC 9844", "UP78"], ["DL 1C AA 1234", "DL1C"]]) {
    const reads: PageRead[] = (["sarvam", "nvidia-super-vl"] as const).map((reader, i) => ({
      reader, page: i + 1, model: "test",
      transcript: `Vehicle Registration No: ${plate}\nLess: No Claim Bonus (35%) 852\nNCB 25%`,
      candidates: [{ field: "current_ncb", value: "25", quote: "NCB 25%", box: null }],
    }));
    const result = decide("unseen.pdf", reads);
    assert.equal(result.rto.value, rto);
    assert.equal(result.current_ncb.value, "35");
    assert.equal(decide("unseen.pdf", reads.slice(0, 1)).rto.value, null);
    const different = { ...reads[1], transcript: reads[1].transcript.replace("35%", "45%") };
    assert.equal(decide("unseen.pdf", [reads[0], different]).current_ncb.reason, "conflicting_readings");
  }
});

test("previous-policy deductions cannot override the current NCB", () => {
  const prior = "Less: No Claim Bonus (25%)";
  const current = "No Claim Bonus 0%";
  const reads: PageRead[] = (["sarvam", "nvidia-super-vl"] as const).map(reader => ({
    reader, model: reader, page: 1,
    transcript: `Current Policy Premium\n${current}\nPrevious Insurance Details\n${prior} 200`,
    candidates: [{ field: "current_ncb", value: "0", quote: current, box: null }],
  }));
  const decision = decide("unseen.pdf", reads).current_ncb;
  assert.equal(decision.value, "0");
  assert.ok(decision.evidence.every(source => source.quote === current));
  assert.equal(grounded({ field: "current_ncb", value: "25", quote: prior, box: null }, reads[0].transcript), false);
  const reopened = reads.map(reading => ({ ...reading, transcript: `Previous Insurance Details\n${prior}\nCurrent Policy Premium\n${current}` }));
  assert.equal(decide("unseen.pdf", reopened).current_ncb.value, "0");
  for (const heading of ["3. Previous Insurance Details", "Previous Policy Details (if applicable)", "Previous Insurance Details |",
    "II. Previous Insurance Details", "## Previous Insurance Details", "Previous Insurer Details", "Previous Policy No: 4501000"]) {
    const decorated = reads.map(reading => ({ ...reading, transcript: reading.transcript.replace("Previous Insurance Details", heading) }));
    assert.equal(decide("unseen.pdf", decorated).current_ncb.value, "0", heading);
  }
});

test("NCB readings need a printed percentage unit", () => {
  for (const field of ["current_ncb", "previous_ncb"] as const) {
    const label = field === "current_ncb" ? "NCB" : "Previous NCB";
    for (const suffix of [": 35%", " percentage: 35", " (%) | 35", ": 35 per cent"]) {
      const quote = label + suffix;
      assert.ok(grounded({ field, value: "35", quote, box: null }, quote), quote);
    }
    for (const suffix of [": 35", " discount: ₹35", " amount (Rs): 35", " percentage: INR 35"]) {
      const quote = label + suffix;
      assert.equal(grounded({ field, value: "35", quote, box: null }, quote), false, quote);
    }
  }
  assert.equal(canonical("current_ncb", "₹35"), null);
});

test("normalizes unambiguous dates and exact amounts conservatively", () => {
  assert.equal(canonical("start_date", "03/04/2026"), null);
  assert.equal(canonical("start_date", "2026-02-31"), null);
  assert.equal(canonical("start_date", "13/04/2026"), "2026-04-13");
  assert.equal(canonical("start_date", "28-February-2026"), "2026-02-28");
  assert.equal(canonical("net_premium", "₹१,२३,४५६.५०"), "123456.5");
  assert.equal(canonical("net_premium", "1,234,50"), null);
  assert.equal(canonical("engine_cc", "1O00"), null);
});

test("independent coverage dates agree when one reader includes the printed time", () => {
  const reads: PageRead[] = (["nvidia-super-vl", "sarvam"] as const).map((reader, index) => {
    const start = index === 0 ? "29 Mar, 2026 00:01 hrs" : "29/03/2026";
    const end = index === 0 ? "28 Mar, 2027 23:59" : "28/03/2027";
    const transcript = `Period of Insurance\nFrom ${start}\nTo ${end}`;
    return { reader, page: 1, model: "test", transcript, candidates: [
      { field: "start_date", value: start, quote: `From ${start}`, box: null },
      { field: "end_date", value: end, quote: `To ${end}`, box: null },
    ] };
  });
  const result = decide("coverage.pdf", reads);
  assert.equal(result.start_date.value, "2026-03-29");
  assert.equal(result.end_date.value, "2027-03-28");
  assert.equal(result.start_date.evidence.length, 2);
  assert.equal(canonical("start_date", "03/04/2026 00:01 hrs"), null);
  assert.equal(canonical("start_date", "29 Mar, 2026 25:01 hrs"), null);
});

test("wrong term, premium component and partial RTO cannot ground a candidate", () => {
  const valid = (field: Candidate["field"], value: string, quote: string) => grounded({field, value, quote, box: null}, quote);
  assert.equal(valid("current_ncb", "35%", "Previous NCB: 35%"), false);
  assert.equal(valid("net_premium", "1180.50", "Net OD premium: INR 1,180.50"), false);
  assert.equal(valid("basic_od_premium", "765", "Basic OD/TP premium: 1230 | 765"), false);
  assert.equal(valid("net_od_premium", "100", "Net OD premium: INR 100.10"), false);
  assert.equal(valid("net_od_premium", "100.1", "Net OD premium: INR 100.10"), true);
  assert.equal(valid("rto", "UP7", "Registration No. UP78AB1234"), false);
  assert.equal(valid("rto", "UP78", "Registration No. UP78AB1234"), true);
  assert.equal(valid("rto", "MH01", "RTO: MH-01"), true);
  assert.equal(valid("rto", "DL1C", "Registration No: DL 1C AA 1234"), true);
  assert.equal(valid("rto", "DL1", "Registration No: DL 1C AA 1234"), false);
  assert.equal(valid("rto", "DL14", "Registration No: DL14CAA1234"), false);
  assert.equal(valid("rto", "DL14C", "Registration No: DL14CAA1234"), false);
  assert.equal(valid("rto", "DL14C", "RTO: DL14C"), true);
  assert.equal(valid("rto", "DL1C", "| Registration No | DL 1 C AA 1234 |"), true);
  assert.equal(valid("rto", "DL1", "| Registration No | DL 1 C AA 1234 |"), false);
  assert.equal(valid("rto", "DL1", "Registration Mark: DL 1 C AA 1234"), false);
  assert.equal(valid("rto", "DL14C", "| Registration No | DL14CAA1234 |"), false);
  assert.equal(valid("rto", "DL1C", "RTO / Regn No: DL 1 C AA 1234"), true);
  assert.equal(valid("rto", "DL1", "RTO / Regn No: DL 1 C AA 1234"), false);
  assert.equal(valid("rto", "DL14", "RTO / Regn No: DL14CAA1234"), false);
  assert.equal(valid("rto", "DL14C", "RTO: DL14CAA1234"), false);
  assert.equal(valid("rto", "DL14C", "| RTO Code | DL 14C |"), true);
});

test("a synthetic PDF uses its rendered image cache or fails closed with zero network calls", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "argus-ocr-test-"));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("attempted network call"); });
  const previous = process.env.ARGUS_OCR_CACHE_DIR;
  process.env.ARGUS_OCR_CACHE_DIR = directory;
  t.after(() => {
    if (previous === undefined) delete process.env.ARGUS_OCR_CACHE_DIR;
    else process.env.ARGUS_OCR_CACHE_DIR = previous;
  });
  const pdf = syntheticPdf("Engine capacity: 998 cc");
  const absent = await extract(pdf, "unseen.pdf", false);
  assert.match(absent.checksum, /^[0-9a-f]{64}$/);
  assert.ok(Object.values(absent.fields).every(field => field.value === null));
  assert.equal(absent.reader_failures[1].sarvam, "cloud_not_authorized");

  const file = join(directory, "synthetic.pdf");
  await writeFile(file, pdf);
  const {stdout: image} = await promisify(execFile)("pdftoppm", [
    "-f", "1", "-l", "1", "-r", "225", "-scale-to", "2048", "-png", "-singlefile", file,
  ], {encoding: "buffer", maxBuffer: 16 * 1024 * 1024});
  const {transcript, candidates: fields} = read("sarvam", 1, "998");
  const sarvam = {transcript, fields};
  const superVl = {choices: [{finish_reason: "stop", message: {content: JSON.stringify(sarvam)}}]};
  await Promise.all([
    writeFile(join(directory, `${cacheKey("sarvam", image)}.json`), JSON.stringify(sarvam)),
    writeFile(join(directory, `${cacheKey("nvidia-super-vl", image)}.json`), JSON.stringify(superVl)),
  ]);
  const progress: [number, number][] = [];
  const replay = await extract(pdf, "unseen.pdf", false, undefined, async (completed, total) => {
    progress.push([completed, total]);
  });
  assert.deepEqual(progress, [[0, 1], [1, 1]]);
  assert.equal(replay.fields.engine_cc.value, "998");
  assert.equal(replay.fields.engine_cc.evidence.length, 2);
  assert.deepEqual(replay.reader_failures, {});
  const fresh = await extract(pdf, "unseen.pdf", false, undefined, undefined, undefined, undefined, undefined, false);
  assert.equal(fresh.fields.engine_cc.value, null);
  assert.equal(fresh.reader_failures[1].sarvam, "cloud_not_authorized");

  const path = process.env.PATH;
  // Render one page, then hold the next child while the remaining pages queue.
  await writeFile(join(directory, "pdftoppm"), `#!/bin/sh
marker="\${0%/*}/rendered"
if [ -e "$marker" ]; then
  exec sleep 10
fi
: > "$marker"
PATH="\${PATH#*:}" exec pdftoppm "$@"
`, { mode: 0o700 });
  process.env.PATH = `${directory}:${path}`;
  t.after(() => { process.env.PATH = path; });
  const originalTimeout = AbortSignal.timeout;
  const timeout = new AbortController();
  const caller = new AbortController();
  let activeDeadline = timeout.signal;
  t.mock.method(AbortSignal, "timeout", (duration: number) =>
    duration === 12 * 60_000 ? activeDeadline : originalTimeout(duration));
  const multipage = syntheticPdf(transcript, transcript, transcript, transcript);
  let completedPage: number | undefined;
  const partial = await extract(multipage, "unseen.pdf", false, undefined, async (completed, _, event) => {
    if (completed === 1) {
      completedPage = event.completedPages[0];
      timeout.abort(new DOMException("Extraction deadline", "TimeoutError"));
    }
  });
  assert.ok(completedPage);
  assert.equal(partial.fields.engine_cc.reason, "incomplete_independent_page_coverage");
  assert.deepEqual(partial.fields.engine_cc.evidence.map(source => source.page), [completedPage, completedPage]);
  const skipped = [1, 2, 3, 4].filter(page => page !== completedPage);
  assert.deepEqual(partial.reader_failures, Object.fromEntries(skipped.map(page => [page,
    { sarvam: "ocr_deadline", "nvidia-super-vl": "ocr_deadline" }])));

  await rm(join(directory, "rendered"));
  activeDeadline = new AbortController().signal;
  const cancelled = new Error("Caller cancelled");
  await assert.rejects(extract(multipage, "unseen.pdf", false, undefined, async completed => {
    if (completed === 1) caller.abort(cancelled);
  }, undefined, caller.signal), error => error === cancelled);

  await writeFile(join(directory, "pdftoppm"), "#!/bin/sh\nexit 1\n");
  t.mock.method(console, "warn", () => {});
  await assert.rejects(extract(pdf, "unseen.pdf", false),
    error => error instanceof PdfError && error.code === "pdf_render_failed");
  assert.equal(fetch.mock.callCount(), 0);
});

test("OCR tries Sarvam first and only reserves Gemini quota", async t => {
  const directory = await mkdtemp(join(tmpdir(), "argus-live-cache-"));
  t.after(() => rm(directory, {recursive: true, force: true}));
  for (const [key, value] of Object.entries({
    SARVAM_API_KEY: "test", GEMINI_API_KEY: "test", NVIDIA_API_KEY: "test",
    ARGUS_OCR_CACHE_DIR: directory, ARGUS_WRITE_OCR_CACHE: "0", ARGUS_NVIDIA_ENDPOINT: "",
  })) {
    const saved = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
    });
  }

  const {transcript, candidates: fields} = read("sarvam", 1, "998");
  const response = {transcript, fields};
  const submissions: string[] = [];
  let sarvamStatus = 200;
  let geminiStatus = 200;
  let sarvamQuoteOnly = false;
  let sarvamQuoteMismatch = false;
  let waitForPeers = false;
  let arrivals = 0;
  const peers = Promise.withResolvers<void>();
  const transport = t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.equal(options.redirect, "error");
    if (url.endsWith("/extract")) {
      assert.ok(options.body instanceof FormData);
      assert.ok(options.body.get("file") instanceof File);
      submissions.push("sarvam");
      return Response.json({job_id: "synthetic-job", status: "completed"}, {status: sarvamStatus});
    }
    if (url.endsWith("/results")) {
      const reading = sarvamQuoteMismatch
        ? { value: "777", quote: "Engine capacity: 777 cc" }
        : { value: "998", quote: transcript };
      return Response.json({result: {transcript: sarvamQuoteOnly ? null : transcript, fuel: "unreadable",
        engine_cc: [null, {value: null, quote: null}, reading]}});
    }
    assert.equal(typeof options.body, "string");
    const payload = JSON.parse(options.body as string);
    if (url.startsWith("https://generativelanguage.googleapis.com/")) {
      assert.ok(url.endsWith("/gemini-3.8-flash:generateContent"));
      assert.equal(payload.contents[0].parts[1].inlineData.mimeType, "image/png");
      assert.equal(payload.generationConfig.responseMimeType, "application/json");
      submissions.push("gemini-flash");
      return Response.json({modelVersion: "gemini-3.8-flash", candidates: [{
        finishReason: "STOP", content: {parts: [{text: JSON.stringify(response)}]},
      }]}, {status: geminiStatus});
    }
    assert.equal(url, "https://integrate.api.nvidia.com/v1/chat/completions");
    if (payload.model === "nvidia/nemotron-3.5-super-vl-120b-a12b") {
      assert.equal(payload.chat_template_kwargs.enable_thinking, false);
      submissions.push("nvidia-super-vl");
      if (waitForPeers) {
        if (++arrivals === 3) peers.resolve();
        await peers.promise;
      }
    } else {
      assert.equal(payload.model, "mistralai/mistral-large-4-1t-a52b");
      assert.equal(payload.reasoning_effort, undefined);
      submissions.push("nvidia-mistral");
    }
    return Response.json({model: payload.model, choices: [{finish_reason: "stop", message: {content: JSON.stringify(response)}}]});
  });

  const pdf = syntheticPdf(transcript);
  for (const scenario of [
    { name: "Sarvam works", sarvamStatus: 200, geminiStatus: 200, geminiAvailable: false,
      secondary: "sarvam", requests: ["sarvam"] },
    { name: "Sarvam returned a quote without a transcript", sarvamStatus: 200, quoteOnly: true, geminiStatus: 200, geminiAvailable: false,
      secondary: "sarvam", requests: ["sarvam"] },
    { name: "Sarvam returned an uncorroborated quote", sarvamStatus: 200, quoteOnly: true, quoteMismatch: true, geminiStatus: 200, geminiAvailable: true,
      secondary: "gemini-flash", requests: ["sarvam", "gemini-flash"] },
    { name: "Sarvam credits exhausted", sarvamStatus: 402, geminiStatus: 200, geminiAvailable: true,
      secondary: "gemini-flash", requests: ["sarvam", "gemini-flash"] },
    { name: "Gemini daily cap reached", sarvamStatus: 402, geminiStatus: 200, geminiAvailable: false,
      secondary: "nvidia-mistral", requests: ["sarvam", "nvidia-mistral"] },
    { name: "Gemini rate limited", sarvamStatus: 402, geminiStatus: 429, geminiAvailable: true,
      secondary: "nvidia-mistral", requests: ["sarvam", "gemini-flash", "nvidia-mistral"] },
  ]) {
    submissions.length = 0;
    sarvamStatus = scenario.sarvamStatus;
    geminiStatus = scenario.geminiStatus;
    sarvamQuoteOnly = scenario.quoteOnly ?? false;
    sarvamQuoteMismatch = scenario.quoteMismatch ?? false;
    const reservations: number[] = [];
    const result = await extract(pdf, "unseen.pdf", true, async page => {
      reservations.push(page);
      return scenario.geminiAvailable;
    });
    assert.deepEqual(reservations, scenario.secondary === "sarvam" ? [] : [1], scenario.name);
    assert.deepEqual(submissions.filter(reader => reader !== "nvidia-super-vl"), scenario.requests, scenario.name);
    assert.deepEqual(submissions.filter(reader => reader === "nvidia-super-vl"), ["nvidia-super-vl"], scenario.name);
    assert.deepEqual(result.reader_failures, {}, scenario.name);
    assert.equal(result.fields.engine_cc.value, "998", scenario.name);
    assert.deepEqual(result.fields.engine_cc.evidence.map(item => item.reader).sort(),
      [scenario.secondary, "nvidia-super-vl"].sort(), scenario.name);
  }

  process.env.ARGUS_WRITE_OCR_CACHE = "1";
  const live = await extract(pdf, "unseen.pdf", true);
  assert.deepEqual(live.fields.engine_cc.evidence.map(item => item.reader).sort(), ["nvidia-mistral", "nvidia-super-vl"]);
  const originalCalls = transport.mock.callCount();
  const replay = await extract(pdf, "unseen.pdf", false);
  assert.equal(replay.fields.engine_cc.value, "998");
  assert.equal(transport.mock.callCount(), originalCalls);

  sarvamStatus = 200;
  const recovered = await extract(pdf, "unseen.pdf", true);
  assert.deepEqual(recovered.fields.engine_cc.evidence.map(item => item.reader).sort(), ["nvidia-super-vl", "sarvam"]);

  process.env.ARGUS_WRITE_OCR_CACHE = "0";
  const checked: number[] = [];
  const active: (number | undefined)[] = [];
  waitForPeers = true;
  const timer = setTimeout(() => peers.reject(new Error("Expected three concurrent page reads")), 5000);
  const multi = await extract(syntheticPdf("First", "Second", "Third", "Fourth"), "multi.pdf", true, undefined,
    async (completed, _total, event) => {
      checked.push(completed);
      active.push(event.page);
      assert.equal(new Set(event.completedPages).size, completed);
      assert.ok(!event.page || !event.completedPages.includes(event.page));
    }).finally(() => clearTimeout(timer));
  assert.deepEqual([...new Set(checked)], [0, 1, 2, 3, 4]);
  assert.equal(active[0], 1);
  assert.equal(active.at(-1), undefined);
  assert.deepEqual(multi.reader_failures, {});
  assert.equal(arrivals, 4);
});

test("Super VL preserves grounded fields when a response includes missing or malformed candidates", async t => {
  const oldKey = process.env.NVIDIA_API_KEY;
  const oldCache = process.env.ARGUS_WRITE_OCR_CACHE;
  process.env.NVIDIA_API_KEY = "test";
  process.env.ARGUS_WRITE_OCR_CACHE = "0";
  t.after(() => {
    if (oldKey === undefined) delete process.env.NVIDIA_API_KEY;
    else process.env.NVIDIA_API_KEY = oldKey;
    if (oldCache === undefined) delete process.env.ARGUS_WRITE_OCR_CACHE;
    else process.env.ARGUS_WRITE_OCR_CACHE = oldCache;
  });
  const transcript = "Engine capacity: 998 cc";
  const valid = { field: "engine_cc", value: "998", quote: transcript };
  const bad = { field: "fuel", value: null, quote: null };
  let fields: unknown[] = [bad, valid, { field: "engine_cc", value: 999, quote: "Engine capacity: 999 cc" }];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const payload = JSON.parse(String(init.body));
    assert.equal(payload.stream, false);
    assert.equal(payload.response_format.type, "json_schema");
    return Response.json({
      model: "private/nvidia/nemotron-3.5-super-120b-a12b",
      choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ transcript, fields }) } }],
    });
  });
  const result = await readLive("nvidia-super-vl", 1, Buffer.from("image"), AbortSignal.timeout(5000));
  assert.deepEqual(result.candidates, [{...valid, box: null}]);
  fields = [{ field: "engine_cc", value: 999, quote: "Engine capacity: 999 cc" }];
  await assert.rejects(readLive("nvidia-super-vl", 1, Buffer.from("image"), AbortSignal.timeout(5000)), /invalid_provider_response/);
});

test("independent fuel labels can agree across different pages without promoting partial OCR", () => {
  const quote = "Fuel Type: CNG";
  const reads = [
    { reader: "sarvam" as const, page: 4, model: "test", transcript: quote,
      candidates: [{ field: "fuel" as const, quote, value: "CNG", box: null }] },
    { reader: "nvidia-super-vl" as const, page: 11, model: "test", transcript: quote,
      candidates: [{ field: "fuel" as const, quote, value: "CNG", box: null }] },
  ];
  assert.equal(decide("policy.pdf", reads).fuel.value, "cng");
  assert.equal(decide("policy.pdf", reads, false).fuel.value, null);
  assert.equal(decide("policy.pdf", [reads[0], { ...reads[1], reader: "sarvam" }]).fuel.value, null);
});

test("a previous-insurance section grounds its insurer while unrelated headings do not", () => {
  const value = "TATA AIG GENERAL INSURANCE CO. LTD.";
  const quote = `Name of the Insurer: ${value}`;
  const candidate = { field: "previous_insurer" as const, value, quote, box: null };
  assert.ok(grounded(candidate, `Previous Insurance Details:\n${quote}`));
  assert.ok(!grounded(candidate, `Proposed Insurance Details:\n${quote}`));
  assert.ok(!grounded(candidate, `Previous Insurance Details:\nNominee Details:\n${quote}`));
  assert.ok(!grounded({ ...candidate, field: "insurer" }, `Previous Insurance Details:\n${quote}`));
  const prior = `II. Previous Insurance Details:\nPolicy number: 12345\nPeriod of cover: 2025\n${quote}`;
  assert.ok(grounded(candidate, prior));
  assert.ok(!grounded({ ...candidate, field: "insurer" }, prior));
  assert.ok(!grounded({ ...candidate, field: "insurer", quote: value }, prior));
  const reads: PageRead[] = [
    { reader: "sarvam", model: "test", page: 1, transcript: prior, candidates: [{ ...candidate, field: "insurer", quote: value }] },
    { reader: "nvidia-super-vl", model: "test", page: 1, transcript: value, candidates: [{ ...candidate, field: "insurer", quote: value }] },
  ];
  assert.equal(decide("policy.pdf", reads).insurer.value, null);
  assert.ok(grounded({ ...candidate, field: "insurer", quote: value }, prior + `\nCurrent Policy Details:\n${value}`));
});

test("an inline previous policy reference does not start a section", () => {
  const quote = "Policy Start Date: 2026-03-25";
  const start = { field: "start_date" as const, value: "2026-03-25", quote, box: null };
  const transcript = `Current Policy Schedule\nPrevious Policy Number: XYZ\n${quote}`;
  const reads: PageRead[] = (["sarvam", "nvidia-super-vl"] as const).map(reader => ({
    reader, model: "test", page: 1, transcript, candidates: [start],
  }));
  assert.equal(decide("policy.pdf", reads).start_date.value, "2026-03-25");
  assert.equal(grounded(start, `Previous Policy Details:\n${quote}`), false);
});

test("a previous policy number anchors the previous insurer and current headings reset the role", () => {
  const value = "TATA AIG GENERAL INSURANCE CO. LTD.";
  const quote = `Name of the Insurer: ${value}`;
  const prior = `Previous Policy No: P123\n${quote}`;
  const candidates: Candidate[] = (["insurer", "previous_insurer"] as const).map(field => ({
    field, value, quote, box: null,
  }));
  const reads: PageRead[] = (["sarvam", "nvidia-super-vl"] as const).map(reader => ({
    reader, model: "test", page: 1, transcript: prior, candidates,
  }));
  const previous = decide("unseen.pdf", reads);
  assert.equal(previous.insurer.value, null);
  assert.equal(previous.previous_insurer.value, value.toLowerCase());
  const current = decide("unseen.pdf", reads.map(reading => ({
    ...reading, transcript: `Previous Policy No: P123\nCurrent Policy Details\n${quote}`,
  })));
  assert.equal(current.insurer.value, value.toLowerCase());
  assert.equal(current.previous_insurer.value, null);
});

test("a previous policy's coverage does not identify current coverage", () => {
  const prior = "Private Car Package Policy";
  const current = "Digit Private Car Liability Only Policy";
  const reads: PageRead[] = (["sarvam", "nvidia-super-vl"] as const).map(reader => ({
    reader, model: "test", page: 1, transcript: `Previous Policy Details:\nPolicy Type: ${prior}\nCurrent Policy Details:\n${current}`,
    candidates: [
      { field: "policy_type", value: prior, quote: `Policy Type: ${prior}`, box: null },
      { field: "policy_type", value: current, quote: current, box: null },
    ],
  }));
  const result = decide("unseen.pdf", reads).policy_type;
  assert.equal(result.value, current.toLowerCase());
  assert.equal(result.rejected_evidence?.length, 2);
});

test("previous policy sections cannot supply current vehicle, business or premium facts", () => {
  const old: Candidate[] = [
    { field: "fuel", value: "Diesel", quote: "Fuel Type: Diesel", box: null },
    { field: "engine_cc", value: "999", quote: "Engine capacity: 999 cc", box: null },
    { field: "business_type", value: "Renewal", quote: "Business Type: Renewal", box: null },
    { field: "net_od_premium", value: "4000", quote: "Net OD Premium: 4000", box: null },
    { field: "extended_warranty", value: "yes", quote: "Extended Warranty: Included", box: null },
  ];
  const current: Candidate = { field: "fuel", value: "Petrol", quote: "Fuel Type: Petrol", box: null };
  const reads: PageRead[] = (["sarvam", "nvidia-super-vl"] as const).map(reader => ({
    reader, model: "test", page: 1, transcript: `Previous Policy Details\n${old.map(item => item.quote).join("\n")}`,
    candidates: old,
  }));
  const prior = decide("policy.pdf", reads);
  for (const candidate of old) assert.equal(prior[candidate.field].value, null, candidate.field);
  const reset = decide("policy.pdf", reads.map(reading => ({ ...reading,
    transcript: `${reading.transcript}\nCurrent Policy Details\n${current.quote}`, candidates: [...old, current],
  })));
  assert.equal(reset.fuel.value, "petrol");
});

test("a package premium label does not conflict with the printed policy heading", () => {
  const heading = "PRIVATE CAR COMPREHENSIVE POLICY";
  const premium = "Total Package Premium (a+b)";
  const reads: PageRead[] = (["sarvam", "nvidia-super-vl"] as const).map(reader => ({
    reader, model: "test", page: 1, transcript: `${heading}\n${premium}`,
    candidates: [
      { field: "policy_type", value: heading, quote: heading, box: null },
      { field: "policy_type", value: "Package", quote: premium, box: null },
    ],
  }));
  const result = decide("policy.pdf", reads).policy_type;
  assert.equal(result.value, heading.toLowerCase());
  assert.equal(result.rejected_evidence?.length, 2);
  assert.equal(grounded({ field: "policy_type", value: "Package", quote: "Type of Cover: Package", box: null }, "Type of Cover: Package"), true);
  const otherTitle = "Comprehensive Motor Insurance Policy";
  assert.equal(grounded({ field: "policy_type", value: otherTitle, quote: otherTitle, box: null }, otherTitle), true);
});

test("narrow From and To quotes can use the surrounding policy period rows", () => {
  const from = "From 25-Mar-2026 00:00:01";
  const to = "To 24-Mar-2027 23:59:59";
  const dates: Candidate[] = [
    { field: "start_date", value: "25-Mar-2026", quote: "From 25-Mar-2026", box: null },
    { field: "end_date", value: "24-Mar-2027", quote: "To 24-Mar-2027", box: null },
  ];
  for (const transcript of [`Period of Policy\n${from}\n${to}`,
    `Period of Policy ${from} Invoice Date 24-Mar-2026\n${to}`]) {
    const reads: PageRead[] = [
      { reader: "nvidia-super-vl", model: "test", page: 1, transcript, candidates: dates },
      { reader: "sarvam", model: "test", page: 1, transcript: "", quoteOnly: true, candidates: dates },
    ];
    const result = decide("policy.pdf", reads);
    assert.equal(result.start_date.value, "2026-03-25");
    assert.equal(result.end_date.value, "2027-03-24");
    assert.equal(decide("policy.pdf", [{ ...reads[0], page: 2 }, reads[1]]).start_date.value, null);
    for (const candidate of dates) {
      assert.equal(grounded(candidate, `Previous Policy Details\n${transcript}`), false);
      assert.equal(grounded(candidate, `Previous Policy Number: P123\n${transcript}`), false);
      assert.equal(grounded(candidate, `Period of Policy\nInvoice Date: ${candidate.quote}`), false);
      assert.equal(grounded(candidate, `Period of Policy\nYour Vehicle Details\n${from}\n${to}`), false);
    }
    assert.equal(grounded(dates[0], `Period of Insurance for Previous Policy\n${from}`), false);
  }
});

test("coverage dates must quote the matching period boundary and cannot borrow an issue date", () => {
  const valid = (field: "start_date" | "end_date", value: string, quote: string) =>
    grounded({ field, value, quote, box: null }, quote);
  assert.equal(valid("start_date", "2026-03-25", "Issue Date: 2026-03-25"), false);
  assert.equal(valid("start_date", "2026-03-25", "Policy expiry date: 2026-03-25"), false);
  assert.equal(valid("end_date", "2026-03-25", "Policy start date: 2026-03-25"), false);
  assert.equal(valid("start_date", "2026-02-14", "Period of insurance from: 2026-02-14"), true);
  assert.equal(valid("start_date", "2026-03-25", "Period of insurance from: 2026-02-14 | Issue Date: 2026-03-25"), false);
  assert.equal(valid("end_date", "2027-02-13", "Period of Insurance: From 14/02/2026 To 13/02/2027"), true);
  assert.equal(valid("start_date", "2026-02-14", "Period of Insurance: From 14/02/2026 To 13/02/2027"), true);
  assert.equal(valid("start_date", "2027-02-13", "Period of Insurance: From 14/02/2026 To 13/02/2027"), false);
});

test("previous-role row labels cannot corroborate current facts even when quotes omit the label", () => {
  const raw: ReadonlyArray<[Candidate["field"], string, string]> = [
    ["fuel", "Petrol", "Fuel Type: Petrol"],
    ["business_type", "Renewal", "Business Type: Renewal"],
    ["basic_od_premium", "100", "Basic OD Premium: 100"],
    ["standalone_zd", "Yes", "Standalone ZD: Yes"],
  ];
  for (const [field, value, quote] of raw) {
    for (const labelled of [`Previous ${quote}`, `${quote} (Previous Policy)`]) {
      for (const fragment of [quote, labelled]) {
        const reads: PageRead[] = (["sarvam", "nvidia-super-vl"] as const).map(reader => ({
          page: 1, reader, model: "test", transcript: labelled, candidates: [{ field, value, quote: fragment, box: null }],
        }));
        const decision = decide("policy.pdf", reads)[field];
        assert.equal(decision.value, null, labelled);
        assert.ok(decision.evidence.every(source => source.scope === "previous_policy"), labelled);
        assert.equal(decide("policy.pdf", reads.map(reading => ({
          ...reading, transcript: quote, candidates: [{ field, value, quote, box: null }],
        })))[field].value, value.toLowerCase());
      }
    }
  }
  const ncb = "NCB: 25% (Previous Policy)";
  assert.ok(grounded({ field: "previous_ncb", value: "25", quote: ncb, box: null }, ncb));
  assert.ok(grounded({ field: "vehicle_age", value: "2", quote: "Vehicle age: 2 years old", box: null }, "Vehicle age: 2 years old"));
});
