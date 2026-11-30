import { expect } from "@playwright/test";
import { test } from "./coverage";
import hdfc from "../../submission/pvt-car-comprehensive-hdfc-ergo.json" with { type: "json" };
import { rate } from "../../lib/rating/index.ts";
import reliance from "../../submission/pvt-car-comprehensive-reliance.json" with { type: "json" };
import tata from "../../submission/pvt-car-satp-tata-aig.json" with { type: "json" };

const id = "00000000-0000-4000-8000-000000000001";
const saved = {
  id, filename: "policy.pdf", status: "complete", decision: "resolved",
  created_at: "2026-11-16T16:12:00Z", revision: 2,
};

test.use({ timezoneId: "UTC" });

for (const width of [1440, 390]) {
  test(`intake requires consent and exposes saved run details at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await page.route("**/api/cache/check?*", route => route.fulfill({ json: { cache: "miss", pagesTotal: null, pagesCached: 0 } }));
    await page.route("**/api/session", route => route.fulfill({ json: { email: "reviewer@example.test" } }));
    const review = { ...saved, id: id.replace(/1$/, "2"), decision: "ambiguous" };
    const unsupported = { ...saved, id: id.replace(/1$/, "3"), decision: "unsupported" };
    await page.route("**/api/runs", route => route.fulfill({ json: {
      runs: [saved, review, unsupported], ocr: { live: "ready", cache: true },
    } }));
    await page.route(`**/api/runs/*`, route => {
      const item = [saved, review, unsupported].find(run => route.request().url().endsWith(run.id));
      return route.fulfill({ json: { run: {
        ...item, result: {
          status: item?.decision, fields: item === saved ? {
            insurer: { value: "Go Digit", status: "accepted" },
            model: { value: "Swift", status: "accepted" },
          } : {}, od: { rate: null }, tp: { rate: item === saved ? 29.5 : null },
        },
      } } });
    });
    await page.goto("/workspace");

    const analyze = page.getByRole("button", { name: "Analyze policy" });
    const consent = page.getByRole("checkbox", { name: consentLabel });
    const file = page.locator('input[type="file"]');
    const choose = page.getByRole("button", { name: "Choose PDF" });
    await expect(analyze).toBeDisabled();
    await choose.focus();
    const chooser = page.waitForEvent("filechooser");
    await page.keyboard.press("Enter");
    await chooser;
    await page.keyboard.press("Tab");
    await expect(consent).toBeFocused();
    await expect(consent).toHaveCSS("outline-style", "solid");
    await expect(consent).toHaveCSS("outline-width", "2px");
    await file.setInputFiles({ name: "invalid.txt", mimeType: "text/plain", buffer: Buffer.from("test") });
    await expect(page.locator(".file-control").getByRole("alert")).toHaveText("Choose a nonempty PDF up to 20 MiB.");
    await consent.check();
    await expect(analyze).toBeDisabled();
    await consent.uncheck();
    await file.setInputFiles({ name: "example.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-test") });
    await expect(analyze).toBeDisabled();
    await consent.check();
    await expect(analyze).toBeEnabled();
    await expect(page.locator(".workspace .button.primary")).toHaveCount(1);
    await expect(analyze).toHaveCSS("background-color", "rgb(15, 92, 110)");
    expect(await page.evaluate(() => [...document.querySelectorAll(".app-frame *")].filter(el =>
      el.getClientRects().length && [...el.childNodes].some(n => n.nodeType === Node.TEXT_NODE && n.textContent?.trim()))
      .map(el => parseFloat(getComputedStyle(el).fontSize)).every(size => size >= 12))).toBe(true);
    await page.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(analyze).toBeDisabled();
    await expect(analyze).toHaveCSS("background-color", "rgb(232, 227, 211)");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await expect(page.locator(".file-control")).toHaveCSS("min-height", width === 390 ? "180px" : "240px");
    if (width === 1440) await expect(page.getByRole("button", { name: /Go Digit.*Swift.*29\.5%/ })).toBeVisible();
    if (process.env.ARGUS_CAPTURE_UI) {
      await page.mouse.move(0, 0);
      await page.screenshot({ animations: "disabled", path: testInfo.outputPath("new-analysis.png") });
    }

    const drawer = page.getByRole("button", { name: "Saved runs", exact: true });
    if (width === 390) await drawer.click();
    await expect(page.getByRole("button", { name: /Go Digit.*Swift.*29\.5%/ })).toContainText("16 Nov, 16:12");
    await expect(page.getByRole("button", { name: "Run actions" })).toHaveCount(3);
    await expect(page.getByRole("button", { name: /Commission undetermined/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /Outside rate card coverage/ })).toBeVisible();
    if (width === 390) {
      if (process.env.ARGUS_CAPTURE_UI) await page.screenshot({ animations: "disabled", path: testInfo.outputPath("saved-runs.png") });
      await page.keyboard.press("Escape");
      await expect(drawer).toBeFocused();
    }
  });
}


const complete = { ...saved, analysis_mode: "instant", duration_ms: 150, result: {
  status: "resolved",
  confidence: { level: "high", reason: "The rate card matches." },
  fields: {},
  od: { rate: null, applicable: false, reason: "Third party only." },
  tp: { rate: 29.5, applicable: true, status: "resolved", reason: "Rate card match." },
  trace: [{ step: "Rate card match.", sources: [{ file: "Rate card.xlsx", sheet: "TP", cells: "B12" }] }],
} };

function running(pagesDone: number, cachedPages: number[] = []) {
  const now = new Date().toISOString();
  return { ...saved, status: "processing", decision: null, revision: 1, analysis_mode: "live",
    lease_until: "2099-01-01T00:00:00Z", progress: {
      stage: "reading", status: "processing", pagesDone, pagesTotal: 15,
      page: cachedPages.length ? 6 : pagesDone + 1, completedPages: Array.from({ length: pagesDone }, (_, i) => i + 1),
      cachedPages, startedAt: now, stageStartedAt: now, updatedAt: now,
    } };
}

const files = { name: "policy.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-test") };
const empty = { runs: [], ocr: { live: "ready", cache: false } };
const consentLabel = /^This PDF is synthetic or de-identified/;

test("the HDFC result calls out missing brokerage GWP before the trace", async ({ page }) => {
  const run = { ...saved, filename: hdfc.filename, decision: hdfc.status, result: hdfc };
  await page.setViewportSize({ width: 390, height: 900 });
  await page.route("**/api/session", route => route.fulfill({ json: { email: "reviewer@example.test" } }));
  await page.route("**/api/runs", route => route.fulfill({ json: { ...empty, runs: [run] } }));
  await page.route(`**/api/runs/${id}`, route => route.fulfill({ json: { run } }));
  await page.goto(`/workspace#${id}`);

  const review = page.getByRole("region", { name: "Brokerage GWP needed for own damage" });
  await expect(review).toBeVisible();
  await expect(review).toContainText("Get the eligible private-car GWP from the brokerage records");
  await expect(review).toContainText("Include comprehensive and stand-alone own damage. Exclude stand-alone third party.");
  await expect(review.getByRole("button", { name: "Add brokerage GWP" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Broker commission" })).toContainText("The package grid publishes an OD rate only.");
});

for (const [name, result, question, citation] of [
  ["Reliance", reliance, /Ask Reliance for .* rate card in force on 2025-12-23/, /PRIVATE CAR COMP, SAOD & STP!A1/],
  ["Tata AIG", tata, /Ask Tata AIG which DELHI column applies on 2026-04-01/, /Pvtcar!V1/],
] as const) {
  test(`${name} asks for the applicable rate card with the source evidence`, async ({ page }) => {
    const run = { ...saved, filename: result.filename, decision: result.status, result };
    await page.setViewportSize({ width: 390, height: 900 });
    await page.route("**/api/session", route => route.fulfill({ json: { email: "reviewer@example.test" } }));
    await page.route("**/api/runs", route => route.fulfill({ json: { ...empty, runs: [run] } }));
    await page.route(`**/api/runs/${id}`, route => route.fulfill({ json: { run } }));
    await page.goto(`/workspace#${id}`);

    const evidence = page.getByRole("region", { name: "Rate card evidence needed" });
    await expect(evidence).toBeVisible();
    await expect(evidence).toContainText(question);
    await expect(evidence.getByRole("button", { name: citation })).toBeVisible();
    await expect(page.getByRole("button", { name: "Verify policy details", exact: true })).toHaveCount(0);
  });
}

test("a Tata reviewer can verify the printed vehicle class when registration is unavailable", async ({ page }) => {
  const rated = rate({ insurer: "Tata AIG", policy_type: "Liability Only Policy", rto_location: "Delhi",
    business_type: "renewal", fuel: "CNG", start_date: "2026-03-25" });
  const run = { ...saved, filename: tata.filename, decision: rated.status, result: { ...tata, ...rated } };
  await page.route("**/api/session", route => route.fulfill({ json: { email: "reviewer@example.test" } }));
  await page.route("**/api/runs", route => route.fulfill({ json: { ...empty, runs: [run] } }));
  await page.route(`**/api/runs/${id}`, route => route.fulfill({ json: { run } }));
  await page.route(`**/api/runs/${id}/pages`, route => route.fulfill({ json: { pages: 12 } }));
  await page.goto(`/workspace#${id}`);

  await expect(page.getByRole("button", { name: "Verify registration code" })).toBeVisible();
  await page.getByRole("button", { name: "Verify printed vehicle class" }).click();
  await expect(page.getByRole("dialog").getByRole("heading", { name: "Vehicle class", exact: true })).toBeVisible();
});

test("the saved OCR choice is checked by default and switching to fresh OCR requires separate consent", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.route("**/api/session", route => route.fulfill({ json: { email: "reviewer@example.test" } }));
  await page.route("**/api/cache/check?*", route => route.fulfill({ json: { cache: "hit", pagesTotal: 15, pagesCached: 15 } }));
  const next = running(0);
  await page.route("**/api/runs", route => route.request().method() === "POST"
    ? route.fulfill({ json: { runId: id, mode: "live", cache: "miss", pagesToOcr: 15, run: next } })
    : route.fulfill({ json: empty }));
  await page.route(`**/api/runs/${id}`, route => route.fulfill({ json: { run: next } }));
  await page.goto("/workspace");
  await page.locator('input[type="file"]').setInputFiles(files);

  const reuse = page.getByRole("checkbox", { name: "Reuse saved OCR when available" });
  const consent = page.getByRole("checkbox", { name: consentLabel });
  const analyze = page.getByRole("button", { name: "Analyze policy" });
  await expect(reuse).toBeChecked();
  await expect(reuse).toHaveAccessibleDescription(/Uncheck to read every page again/);
  await expect(analyze).toBeEnabled();
  await expect(consent).toHaveCount(0);
  await page.getByRole("button", { name: "Remove", exact: true }).focus();
  await page.keyboard.press("Tab");
  await expect(reuse).toBeFocused();
  await page.keyboard.press("Space");
  await expect(reuse).not.toBeChecked();
  await expect(consent).not.toBeChecked();
  await expect(analyze).toBeDisabled();
  await expect(page.getByText("Fresh OCR selected.", { exact: false })).toBeVisible();
  await consent.check();
  const requested = page.waitForRequest(request => new URL(request.url()).pathname === "/api/runs" && request.method() === "POST");
  await analyze.click();
  const payload = await (await requested).postData();
  expect(payload).toMatch(/name="reuseSavedOcr"\r\n\r\nfalse/);
  expect(payload).toMatch(/name="allowCloud"\r\n\r\ntrue/);
  await expect(page.getByRole("progressbar", { name: "Policy analysis" })).toBeVisible();
});

test("older saved runs stay reachable when the loaded page has no matches", async ({ page }) => {
  const older = { ...saved, id: id.replace(/1$/, "2"), filename: "older-policy.pdf" };
  await page.route("**/api/session", route => route.fulfill({ json: { email: "reviewer@example.test" } }));
  await page.route("**/api/runs", route => route.fulfill({ json: { ...empty, runs: [saved], nextCursor: "next" } }));
  await page.route("**/api/runs?after=next", route => route.fulfill({ json: { runs: [older], nextCursor: null } }));
  await page.goto("/workspace");
  await page.getByRole("searchbox", { name: "Search saved runs" }).fill("older-policy");
  await expect(page.getByText("No matches in the loaded runs.")).toBeVisible();
  await page.getByRole("button", { name: "Load more saved runs" }).click();
  await expect(page.locator(".history-item")).toContainText("older-policy.pdf");
  await expect(page.getByRole("button", { name: "Load more saved runs" })).toHaveCount(0);
});

test("workspace refresh requests the session and run history once", async ({ page }) => {
  await page.route("**/api/session", route => route.fulfill({ json: { email: "reviewer@example.test" } }));
  await page.route("**/api/runs", route => route.fulfill({ json: empty }));
  const historyLoaded = () => page.waitForResponse(response =>
    new URL(response.url()).pathname === "/api/runs" && response.ok());
  await Promise.all([historyLoaded(), page.goto("/workspace")]);

  const requests: string[] = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (path === "/api/session" || path === "/api/runs") requests.push(path);
  });
  await Promise.all([historyLoaded(), page.reload()]);
  expect(requests).toEqual(["/api/session", "/api/runs"]);
});

for (const cache of ["miss", "partial"] as const) {
  test(`Reading Eye reports persisted ${cache} progress, reattaches and reveals the result`, async ({ page }) => {
    let next: object = cache === "partial" ? running(9, [1,2,3,4,5,12,13,14,15]) : running(0);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.route("**/api/session", route => route.fulfill({ json: { email: "reviewer@example.test" } }));
    await page.route("**/api/cache/check?*", route => route.fulfill({ json: {
      cache, pagesTotal: 15, pagesCached: cache === "partial" ? 9 : 0,
    } }));
    await page.route("**/api/runs", route => {
      if (route.request().method() === "POST") {
        expect(route.request().postData()).toContain('name="allowCloud"');
        return route.fulfill({ json: { runId: id, mode: "live", cache, pagesToOcr: cache === "partial" ? 6 : 15, run: next } });
      }
      return route.fulfill({ json: empty });
    });
    await page.route(`**/api/runs/${id}`, route => route.fulfill({ json: { run: next } }));
    await page.goto("/workspace");
    await page.locator('input[type="file"]').setInputFiles(files);
    await page.getByRole("checkbox", { name: consentLabel }).check();
    await page.getByRole("button", { name: "Analyze policy", exact: true }).click();
    const meter = page.getByRole("progressbar", { name: "Policy analysis" });
    const iris = page.locator(".reading-eye");
    await expect(iris).toHaveCSS("width", "144px");
    await expect(iris.locator(".eye-pixels i")).toHaveCount(45);
    await expect(iris.locator(".eye-pixels i").first()).toHaveCSS("animation-name", "none");
    if (cache === "partial") {
      await expect(meter).toHaveAttribute("aria-valuenow", "44");
      await expect(meter).toHaveAttribute("aria-valuetext", "Reading page 6 of 15 (9 already analyzed)");
      await expect(page.locator('.eye-page[data-state="cached"]')).toHaveCount(9);
    } else {
      await expect(meter).toHaveAttribute("aria-valuetext", "Reading page 1 of 15");
      next = running(5);
      await expect(meter).toHaveAttribute("aria-valuetext", "Reading page 6 of 15");
    }
    await page.getByRole("button", { name: "New analysis", exact: true }).click();
    await expect(iris).toHaveCount(0);
    await page.getByRole("button", { name: /Analyzing [59]\/15/ }).click();
    await expect(iris).toBeVisible();
    const cancel = page.getByRole("button", { name: "Cancel analysis" });
    await cancel.focus();
    await expect(cancel).toBeFocused();
    next = { ...complete, analysis_mode: "live" };
    await expect(page.getByRole("heading", { name: "Broker commission" })).toBeVisible();
    await expect(iris).toHaveCount(0);
    await expect(page.getByRole("heading", { name: files.name })).toBeFocused();
    await expect(page.locator(".cited-cell")).toHaveText("TP!B12");
  });
}

test("verified file hit hides consent and skips the stage and analyzing row", async ({ page }) => {
  await page.route("**/api/session", route => route.fulfill({ json: { email: "reviewer@example.test" } }));
  await page.route("**/api/cache/check?*", route => {
    expect(new URL(route.request().url()).search).toMatch(/^\?hash=[0-9a-f]{64}$/);
    return route.fulfill({ json: { cache: "hit", pagesTotal: 15, pagesCached: 15 } });
  });
  await page.route("**/api/runs", route => {
    if (route.request().method() === "POST") {
      expect(route.request().postData()).not.toContain("allowCloud");
      return route.fulfill({ json: { runId: id, mode: "instant", cache: "hit", pagesToOcr: 0, run: complete } });
    }
    return route.fulfill({ json: empty });
  });
  await page.route(`**/api/runs/${id}`, route => route.fulfill({ json: { run: complete } }));
  await page.goto("/workspace");
  await page.locator('input[type="file"]').setInputFiles(files);
  await expect(page.getByText("Analyzed before. Result is instant, no external OCR needed.")).toBeVisible();
  await expect(page.getByRole("checkbox", { name: consentLabel })).toHaveCount(0);
  await expect(page.getByRole("checkbox", { name: "Reuse saved OCR when available" })).toBeChecked();
  await page.evaluate(() => new MutationObserver(() => {
    if (document.querySelector(".reading-stage, .history-row .state.processing")) document.body.dataset.flashed = "true";
  }).observe(document.body, { subtree: true, childList: true }));
  await page.getByRole("button", { name: "Analyze policy", exact: true }).click();
  await expect(page.getByText("From saved analysis")).toBeVisible();
  await expect(page.getByRole("heading", { name: files.name })).toBeFocused();
  await expect(page.locator("body")).not.toHaveAttribute("data-flashed", "true");
});

test("a stalled run can be cancelled and retried from the original", async ({ page }) => {
  let next = running(5);
  next.progress.updatedAt = new Date(Date.now() - 95_000).toISOString();
  let cancelRequests = 0;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route("**/api/session", route => route.fulfill({ json: { email: "reviewer@example.test" } }));
  await page.route("**/api/runs", route => route.fulfill({ json: { ...empty, runs: [next] } }));
  await page.route(`**/api/runs/${id}`, route => {
    if (route.request().method() === "POST") next = { ...running(0), revision: 3 };
    return route.fulfill({ json: { run: next } });
  });
  await page.route(`**/api/runs/${id}/cancel`, route => {
    cancelRequests++;
    next = { ...next, status: "cancelled", revision: 2,
      progress: { ...next.progress, stage: "cancelled", status: "cancelled" } };
    return route.fulfill({ json: { run: next } });
  });
  await page.goto(`/workspace#${id}`);
  await expect(page.getByText("Still working on page 6. Scanned pages take longer.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Cancel analysis", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Analysis cancelled" })).toBeVisible();
  await expect(page.getByRole("button", { name: "View run details" })).toBeVisible();
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByRole("progressbar")).toHaveAttribute("aria-valuetext", "Reading page 1 of 15");
  expect(cancelRequests).toBe(1);
});
