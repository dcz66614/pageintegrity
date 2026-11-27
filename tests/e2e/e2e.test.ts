/**
 * Real-browser E2E tests for the P034-T011 Web UI (PROJECT_BOOK §7).
 *
 * Drives the cached Chromium binary over CDP against `dist-web/` served
 * on loopback by `scripts/serve-web.mjs`. Screenshots land in
 * `evidence/t011/`. Requires `pnpm build:web` first (the `test:e2e`
 * script runs it).
 *
 * Fixtures used (all frozen S0 fixed fixtures):
 * - clean-3-records → COMPLETE
 * - F01-duplicate-key-same-page → INCOMPLETE (duplicate key id-002)
 * - proof-gap-expected-total-missing → UNPROVABLE
 * - invalid-input-malformed-json → INVALID_INPUT error page
 * Plus two inputs generated in-test: the 90,000-record cancel case and
 * the oversized-record INPUT_LIMIT_EXCEEDED case (T011 review F2).
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { Browser } from "./cdp-driver.mjs";
import { serveWeb } from "../../scripts/serve-web.mjs";
import { canonicalizeJson } from "../../src/core/canonicalize.ts";
import { computePageSha256, sha256Hex } from "../../src/core/hash.ts";
import type { TraceV1 } from "../../src/contract/trace-v1.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const DIST = path.join(ROOT, "dist-web");
const EVIDENCE = path.join(ROOT, "evidence", "t011");
const DOWNLOADS = path.join(EVIDENCE, "downloads");
const FIXED = path.join(ROOT, "fixtures", "s0", "fixed");

function fixture(name: string, file: "trace.json" | "output.jsonl"): string {
  return path.join(FIXED, name, file);
}

function stateExpr(): string {
  return `window.__pi.state()`;
}

async function auditFixture(
  browser: Browser,
  traceName: string,
  outputName: string = traceName,
): Promise<void> {
  await browser.setFileInputFiles("#trace-input", [fixture(traceName, "trace.json")]);
  await browser.setFileInputFiles("#output-input", [fixture(outputName, "output.jsonl")]);
  await browser.waitFor(`(${stateExpr()}).hasTrace === true`, 10_000, "trace input accepted");
  await browser.click("#audit-btn");
}

async function waitVerdict(browser: Browser, verdict: string, timeoutMs = 30_000): Promise<void> {
  await browser.waitFor(
    `document.querySelector(".banner") !== null && document.querySelector(".banner").dataset.verdict === ${JSON.stringify(verdict)}`,
    timeoutMs,
    `verdict ${verdict}`,
  );
}

/**
 * Build a large but valid trace (900 pages × 100 records = 90,000
 * records) from the clean fixture's envelope, using the project's own
 * hash/canonicalize so every page digest verifies. Used only for the
 * cancel test: the audit must be slow enough to cancel mid-run.
 */
function buildLargeTrace(): { tracePath: string; outputPath: string } {
  const template = JSON.parse(
    readFileSync(fixture("clean-3-records", "trace.json"), "utf8"),
  ) as TraceV1;
  const pages: TraceV1["pages"] = [];
  const outputLines: Array<string> = [];
  for (let p = 0; p < 900; p++) {
    const records: Array<{ key: string; rowSha256: string }> = [];
    for (let j = 0; j < 100; j++) {
      const raw = { id: `k-${p}-${j}`, name: `n${j}`, value: j };
      const rowSha256 = sha256Hex(canonicalizeJson(raw));
      records.push({ key: raw.id, rowSha256 });
      outputLines.push(JSON.stringify(raw));
    }
    const page = {
      index: p,
      requestCursor: p === 0 ? null : { encoding: "PLAIN", value: `offset:${p * 100}` },
      returnCursor: { encoding: "PLAIN", value: `offset:${(p + 1) * 100}` },
      hasMore: p < 899,
      recordsCaptured: true,
      records,
      pageSha256: "",
    } as unknown as TraceV1["pages"][number];
    page.pageSha256 = computePageSha256(page);
    pages.push(page);
  }
  const outputBytes = Buffer.from(outputLines.join("\n") + "\n", "utf8");
  const trace = {
    ...template,
    pages,
    expectedTotal: { value: 90_000, basis: "SNAPSHOT", snapshotId: template.expectedTotal.snapshotId, scopeSha256: template.expectedTotal.scopeSha256 },
    output: {
      path: "output.jsonl",
      format: "JSONL",
      sha256: createHash("sha256").update(outputBytes).digest("hex"),
      recordCount: 90_000,
    },
  };
  const tracePath = path.join(EVIDENCE, "large-trace.json");
  const outputPath = path.join(EVIDENCE, "large-output.jsonl");
  writeFileSync(tracePath, JSON.stringify(trace));
  writeFileSync(outputPath, outputBytes);
  return { tracePath, outputPath };
}

/**
 * Build a trace whose single output record canonicalizes to > 1 MiB
 * (20 pad fields of 60 KiB each — the same construction as the T012 CLI
 * live test for RECORD_TOO_LARGE; no single string exceeds the 1 MiB
 * strict-parser cap, so the trace stays valid and the output audit fires
 * RECORD_TOO_LARGE). Used only for the INPUT_LIMIT_EXCEEDED banner test
 * (T011 review F2).
 */
function buildOversizedRecordTrace(): { tracePath: string; outputPath: string } {
  const template = JSON.parse(
    readFileSync(fixture("clean-3-records", "trace.json"), "utf8"),
  ) as TraceV1;
  const raw: Record<string, unknown> = { id: "big-001" };
  for (let i = 0; i < 20; i++) raw[`pad${i}`] = "x".repeat(60 * 1024);
  const rowSha256 = sha256Hex(canonicalizeJson(raw));
  const page = {
    index: 0,
    requestCursor: null,
    returnCursor: { encoding: "PLAIN", value: "offset:1" },
    hasMore: false,
    recordsCaptured: true,
    records: [{ key: "big-001", rowSha256 }],
    pageSha256: "",
  } as unknown as TraceV1["pages"][number];
  page.pageSha256 = computePageSha256(page);
  const outputBytes = Buffer.from(JSON.stringify(raw) + "\n", "utf8");
  const trace = {
    ...template,
    pages: [page],
    expectedTotal: { ...template.expectedTotal, value: 1 },
    output: {
      path: "output.jsonl",
      format: "JSONL",
      sha256: createHash("sha256").update(outputBytes).digest("hex"),
      recordCount: 1,
    },
  };
  const tracePath = path.join(EVIDENCE, "limit-trace.json");
  const outputPath = path.join(EVIDENCE, "limit-output.jsonl");
  writeFileSync(tracePath, JSON.stringify(trace));
  writeFileSync(outputPath, outputBytes);
  return { tracePath, outputPath };
}

describe("web ui e2e", () => {
  let server: { server: { close(): void }; port: number; url: string };
  let browser: Browser;

  before(async () => {
    mkdirSync(EVIDENCE, { recursive: true });
    mkdirSync(DOWNLOADS, { recursive: true });
    // Drop stale downloads from earlier runs so the export test
    // sees exactly the files this run produces.
    for (const f of readdirSync(DOWNLOADS)) {
      rmSync(path.join(DOWNLOADS, f), { force: true });
    }
    server = await serveWeb(DIST, 0);
    browser = new Browser();
    await browser.launch(server.url);
    await browser.setDownloadPath(DOWNLOADS);
    await browser.waitFor(`(${stateExpr()}).workerReady === true`, 30_000, "worker ready");
  });

  after(async () => {
    await browser?.close();
    server?.server.close();
  });

  it("loads offline: no console errors, no non-loopback requests, no stored state", async () => {
    assert.deepEqual(browser.consoleErrors, []);
    const offOrigin = browser.networkUrls.filter(
      (u) => !u.startsWith("http://127.0.0.1") && !u.startsWith("data:") && !u.startsWith("blob:") && u !== "about:blank",
    );
    assert.deepEqual(offOrigin, [], `non-loopback requests: ${offOrigin.join(", ")}`);
    const stored = (await browser.evaluate(
      `(async () => ({ local: localStorage.length, cookie: document.cookie, indexed: (await indexedDB.databases()).length }))()`,
    )) as { local: number; cookie: string; indexed: number };
    assert.deepEqual(stored, { local: 0, cookie: "", indexed: 0 });
    const badge = (await browser.evaluate(
      `document.querySelector(".offline-badge")?.textContent ?? ""`,
    )) as string;
    assert.match(badge, /本地离线/);
  });

  it("clean fixture → COMPLETE with counts, proof conditions and generatedAt", async () => {
    await auditFixture(browser, "clean-3-records");
    await waitVerdict(browser, "COMPLETE");
    const banner = (await browser.evaluate(
      `document.querySelector(".banner").textContent`,
    )) as string;
    assert.match(banner, /COMPLETE/);
    const counts = (await browser.evaluate(
      `document.querySelector(".counts").textContent`,
    )) as string;
    assert.match(counts, /3/); // 3 records, 3 unique keys
    const proof = (await browser.evaluate(
      `document.querySelector("#proof-list").textContent`,
    )) as string;
    assert.match(proof, /PASS/);
    assert.doesNotMatch(proof, /FAIL|UNKNOWN/);
    const summary = (await browser.evaluate(`document.querySelector("#summary").textContent`)) as string;
    assert.match(summary, /生成时间/);
    assert.match(summary, /已知差异/); // ORACLE-NON-ASCII-KEY-PATH preserved
    assert.match(summary, /ORACLE-NON-ASCII-KEY-PATH/);
    await browser.screenshot(path.join(EVIDENCE, "complete.png"));
    assert.ok(existsSync(path.join(EVIDENCE, "complete.png")));
  });

  it("F01 fixture → INCOMPLETE with first counter-evidence and diff panel", async () => {
    await auditFixture(browser, "F01-duplicate-key-same-page");
    await waitVerdict(browser, "INCOMPLETE");
    const banner = (await browser.evaluate(
      `document.querySelector(".banner").textContent`,
    )) as string;
    assert.match(banner, /INCOMPLETE/);
    // First counter-evidence is findings[0] in report order: for
    // F01 the duplicate makes unique keys (3) fall short of the
    // expected total (4), so COUNT_MISMATCH comes first.
    assert.match(banner, /第一处反证：(COUNT_MISMATCH|DUPLICATE_KEY)/);
    const diff = (await browser.evaluate(
      `document.querySelector("#diff-panel").textContent`,
    )) as string;
    assert.match(diff, /重复键/);
    assert.match(diff, /sha256:/); // default redaction: fingerprint, not raw key
    assert.doesNotMatch(diff, /id-002/);
    await browser.screenshot(path.join(EVIDENCE, "incomplete.png"));
  });

  it("proof-gap fixture → UNPROVABLE, never implying pass", async () => {
    await auditFixture(browser, "proof-gap-expected-total-missing");
    await waitVerdict(browser, "UNPROVABLE");
    const banner = (await browser.evaluate(
      `document.querySelector(".banner").textContent`,
    )) as string;
    assert.match(banner, /无法证明完整/);
    assert.match(banner, /这不是通过/);
    const pageText = (await browser.evaluate(`document.body.innerText`)) as string;
    // No green pass language anywhere in the UNPROVABLE view.
    assert.doesNotMatch(pageText, /基本通过|已通过|完整性已验证/);
    const bannerClass = (await browser.evaluate(
      `document.querySelector(".banner").className`,
    )) as string;
    assert.match(bannerClass, /banner-unprovable/);
    await browser.screenshot(path.join(EVIDENCE, "unprovable.png"));
  });

  it("malformed fixture → INVALID_INPUT error page, not a verdict", async () => {
    await auditFixture(browser, "invalid-input-malformed-json");
    await browser.waitFor(
      `document.querySelector("#error-panel").hidden === false`,
      30_000,
      "error panel",
    );
    const errorText = (await browser.evaluate(
      `document.querySelector("#error-panel").textContent`,
    )) as string;
    assert.match(errorText, /INVALID_INPUT/);
    assert.match(errorText, /PARSE_ERROR/);
    assert.match(errorText, /检查 trace 文件是否为合法 JSON/);
    const bannerPresent = (await browser.evaluate(
      `document.querySelector(".banner") !== null`,
    )) as boolean;
    assert.equal(bannerPresent, false);
    await browser.screenshot(path.join(EVIDENCE, "invalid-input.png"));
  });

  it("oversized record → INPUT_LIMIT_EXCEEDED banner, not a verdict (T011 review F2)", async () => {
    const { tracePath, outputPath } = buildOversizedRecordTrace();
    await browser.setFileInputFiles("#trace-input", [tracePath]);
    await browser.setFileInputFiles("#output-input", [outputPath]);
    // Wait for BOTH inputs to be read: the 1.2 MiB output file takes
    // measurably longer than the small fixtures, and clicking audit
    // before hasOutput leaves the button disabled (no audit runs).
    await browser.waitFor(`(${stateExpr()}).hasTrace === true`, 10_000, "trace input accepted");
    await browser.waitFor(`(${stateExpr()}).hasOutput === true`, 10_000, "output input accepted");
    await browser.click("#audit-btn");
    // 60 s, not the usual 30 s: the 1.2 MiB output file makes this the
    // heaviest input in the suite, and on this loaded VM (1.5 shared
    // CPUs) the file-read → worker → render chain has twice exceeded
    // 30 s right after a full `pnpm test` run, while the audit itself
    // is sub-second. The timeout covers scheduling starvation, not
    // audit time.
    await browser.waitFor(
      `document.querySelector("#error-panel").hidden === false`,
      60_000,
      "error panel",
    );
    const errorText = (await browser.evaluate(
      `document.querySelector("#error-panel").textContent`,
    )) as string;
    assert.match(errorText, /INVALID_INPUT/);
    assert.match(errorText, /RECORD_TOO_LARGE/);
    assert.match(errorText, /这不是审计结论/);
    const banner = (await browser.evaluate(
      `document.querySelector(".limit-banner").textContent`,
    )) as string;
    assert.match(banner, /INPUT_LIMIT_EXCEEDED/);
    assert.match(banner, /RECORD_TOO_LARGE/);
    assert.match(banner, /PROJECT_BOOK §0.6/);
    // F3 wording: the status line must not call an invalid input "审计完成".
    const status = (await browser.evaluate(
      `document.querySelector("#worker-status").textContent`,
    )) as string;
    assert.equal(status, "输入无效 — 未进行审计");
    const bannerPresent = (await browser.evaluate(
      `document.querySelector(".banner") !== null`,
    )) as boolean;
    assert.equal(bannerPresent, false);
    await browser.screenshot(path.join(EVIDENCE, "limit-exceeded.png"));
  });

  it("redaction: fingerprint by default, explicit expand reveals the raw key", async () => {
    await auditFixture(browser, "F01-duplicate-key-same-page");
    await waitVerdict(browser, "INCOMPLETE");
    // Default (hash): the raw key is not visible anywhere in the diff.
    let diff = (await browser.evaluate(
      `document.querySelector("#diff-panel").textContent`,
    )) as string;
    assert.doesNotMatch(diff, /id-002/);
    // Expand the first key → raw key appears after an explicit click.
    await browser.click("#diff-panel .expand-btn");
    diff = (await browser.evaluate(
      `document.querySelector("#diff-panel").textContent`,
    )) as string;
    assert.match(diff, /id-002/);
    // Mask mode: head/tail only (id-002 is 6 chars → fully masked).
    await browser.evaluate(
      `(() => { const s = document.querySelector("#redaction-select"); s.value = "mask"; s.dispatchEvent(new Event("change")); return true; })()`,
    );
    diff = (await browser.evaluate(
      `document.querySelector("#diff-panel").textContent`,
    )) as string;
    assert.doesNotMatch(diff, /id-002/);
    assert.match(diff, /•••/);
    // Retain mode: raw key visible without expanding.
    await browser.evaluate(
      `(() => { const s = document.querySelector("#redaction-select"); s.value = "retain"; s.dispatchEvent(new Event("change")); return true; })()`,
    );
    diff = (await browser.evaluate(
      `document.querySelector("#diff-panel").textContent`,
    )) as string;
    assert.match(diff, /id-002/);
    // Back to hash for the export test.
    await browser.evaluate(
      `(() => { const s = document.querySelector("#redaction-select"); s.value = "hash"; s.dispatchEvent(new Event("change")); return true; })()`,
    );
  });

  it("export: JSON validates against the report schema; HTML export honours redaction", async () => {
    // Still on the F01 result from the previous test.
    const before = readdirSync(DOWNLOADS);
    await browser.click("#download-json");
    await browser.click("#download-html");
    const jsonFile = await waitForDownload(DOWNLOADS, before, ".json");
    const htmlFile = await waitForDownload(DOWNLOADS, before, ".html");
    const report = JSON.parse(readFileSync(jsonFile, "utf8")) as Record<string, unknown>;
    assert.equal(report.verdict, "INCOMPLETE");
    assert.ok(typeof report.generatedAt === "string" && report.generatedAt !== "");
    assert.ok(Array.isArray(report.knownDivergences));
    assert.ok(
      (report.knownDivergences as Array<{ id: string }>).some(
        (d) => d.id === "ORACLE-NON-ASCII-KEY-PATH",
      ),
    );
    const schema = JSON.parse(
      readFileSync(path.join(ROOT, "specs", "pageintegrity.report.v1.schema.json"), "utf8"),
    ) as Record<string, unknown>;
    const ajv = new Ajv2020({ strict: true, strictTuples: false, allErrors: true });
    addFormats(ajv);
    const validate = ajv.compile(schema);
    assert.equal(validate(report), true, JSON.stringify(validate.errors));
    const html = readFileSync(htmlFile, "utf8");
    assert.match(html, /INCOMPLETE/);
    // Hash mode: the HTML export must not leak the raw key.
    assert.doesNotMatch(html, /id-002/);
    assert.match(html, /sha256:/);
    await browser.screenshot(path.join(EVIDENCE, "report-export.png"));
  });

  it("replacing an input clears the displayed report immediately", async () => {
    // A report is on screen (F01). Selecting a different trace must
    // clear it before any new audit runs.
    await browser.setFileInputFiles("#trace-input", [fixture("clean-3-records", "trace.json")]);
    await browser.waitFor(`(${stateExpr()}).hasReport === false`, 10_000, "report cleared on input change");
    const bannerPresent = (await browser.evaluate(
      `document.querySelector(".banner") !== null`,
    )) as boolean;
    assert.equal(bannerPresent, false);
  });

  it("cancel mid-run discards the old result; the next audit wins", async () => {
    const { tracePath, outputPath } = buildLargeTrace();
    await browser.setFileInputFiles("#trace-input", [tracePath]);
    await browser.setFileInputFiles("#output-input", [outputPath]);
    await browser.waitFor(`(${stateExpr()}).hasTrace === true`, 10_000, "large trace accepted");
    await browser.click("#audit-btn");
    // Cancel immediately — the 90,000-record audit is still running.
    await browser.click("#cancel-btn");
    await browser.waitFor(`(${stateExpr()}).running === false`, 10_000, "cancelled");
    const afterCancel = (await browser.evaluate(stateExpr())) as {
      hasReport: boolean;
      running: boolean;
    };
    assert.equal(afterCancel.hasReport, false);
    // A fresh, fast audit must show — and the cancelled run's result
    // must never surface afterwards.
    await auditFixture(browser, "F01-duplicate-key-same-page");
    await waitVerdict(browser, "INCOMPLETE");
    await new Promise((r) => setTimeout(r, 3_000));
    const verdict = (await browser.evaluate(
      `document.querySelector(".banner").dataset.verdict`,
    )) as string;
    assert.equal(verdict, "INCOMPLETE");
  });

  it("clear releases all in-memory input and report", async () => {
    await browser.click("#clear-btn");
    const state = (await browser.evaluate(stateExpr())) as {
      hasTrace: boolean;
      hasOutput: boolean;
      hasReport: boolean;
      verdict: string | null;
      running: boolean;
      workerReady: boolean;
      redaction: string;
    };
    assert.deepEqual(state, {
      hasTrace: false,
      hasOutput: false,
      hasReport: false,
      verdict: null,
      running: false,
      workerReady: false,
      redaction: "hash",
    });
    const traceMeta = (await browser.evaluate(
      `document.querySelector("#trace-meta").textContent`,
    )) as string;
    assert.match(traceMeta, /未选择文件/);
  });
});

async function waitForDownload(
  dir: string,
  before: Array<string>,
  ext: string,
  timeoutMs = 15_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const now = readdirSync(dir).filter((f) => !before.includes(f) && f.endsWith(ext) && !f.endsWith(".crdownload"));
    if (now.length > 0) return path.join(dir, now[0] as string);
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`no ${ext} download appeared in ${dir}`);
}
