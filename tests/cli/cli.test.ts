/**
 * CLI tests for the PageIntegrity CLI (P034-T010, PROJECT_BOOK §9.3).
 *
 * The CLI is exercised as a black box: every test spawns
 * `node bin/pageintegrity` (which prefers the built `dist/cli/main.js`
 * when `pnpm build` has run) and asserts on the process exit code,
 * stdout, stderr and any files it writes. No test depends on the
 * clock: `--generated-at` is pinned wherever a report is compared.
 *
 * Fixture cases come from fixtures/s0/fixed/ (T003): clean-3-records
 * (COMPLETE), F01-duplicate-key-same-page (INCOMPLETE),
 * proof-gap-expected-total-missing (UNPROVABLE) and
 * invalid-input-malformed-json (INVALID_INPUT). Limit cases are built
 * in a temp dir (a sparse 129 MiB output file for OUTPUT_TOO_LARGE; a
 * single 1.2 MiB record for RECORD_TOO_LARGE; 100,001 records across
 * two pages for TOTAL_RECORDS_EXCEEDED). /proc and /sys --out cases
 * prove the bounded mkdir (T010 review O1) fails fast with exit 4.
 */
import Ajv2020Import from "ajv/dist/2020.js";
import addFormatsImport from "ajv-formats";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { canonicalizeJson, canonicalByteSize } from "../../src/core/canonicalize.ts";
import {
  pageSha256,
  rowSha256,
  sha256Hex,
} from "../../src/core/hash.ts";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CLI = join(REPO_ROOT, "bin", "pageintegrity");
const FIXED = join(REPO_ROOT, "fixtures", "s0", "fixed");

// Same Ajv cast pattern as src/contract/validator.ts: Ajv's bundled
// .d.ts files do not resolve under moduleResolution NodeNext, so the
// validator is typed structurally here.
interface CompiledReportValidator {
  (data: unknown): boolean;
  errors?:
    | Array<{
        instancePath: string;
        keyword: string;
        message?: string;
      }>
    | null;
}

type Ajv2020Constructor = new (opts?: {
  strict?: boolean;
  strictTuples?: boolean;
  allErrors?: boolean;
}) => { compile(schema: unknown): CompiledReportValidator };

const Ajv2020 = Ajv2020Import as unknown as Ajv2020Constructor;
const addFormats = addFormatsImport as unknown as (ajv: unknown) => void;

function fixtureCase(name: string): string {
  return join(FIXED, name, "trace.json");
}
function fixtureDir(name: string): string {
  return join(FIXED, name);
}

function runCli(args: string[]): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

/**
 * Like runCli, but kills the child after `timeoutMs` and reports a
 * timeout as status null. Used for the /proc --out regression (T012,
 * T010 review O1): a regression of the bounded-mkdir fix would hang
 * forever, and this test must fail fast instead of hanging the suite.
 */
function runCliBounded(
  args: string[],
  timeoutMs = 15_000,
): { status: number | null; stdout: string; stderr: string; timedOut: boolean } {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: timeoutMs,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    timedOut: result.error !== undefined && (result.error as { code?: string }).code === "ETIMEDOUT",
  };
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "pageintegrity-cli-"));
}

function reportSchemaValidate(report: unknown): {
  ok: boolean;
  errors: string[];
} {
  const schema = JSON.parse(
    readFileSync(
      join(REPO_ROOT, "specs", "pageintegrity.report.v1.schema.json"),
      "utf8",
    ),
  ) as unknown;
  const ajv = new Ajv2020({
    strict: true,
    strictTuples: false,
    allErrors: true,
  });
  addFormats(ajv);
  const validate = ajv.compile(schema);
  const ok = validate(report) as boolean;
  return {
    ok,
    errors: ok
      ? []
      : (validate.errors ?? []).map(
          (e) => `${e.instancePath} ${e.keyword}: ${e.message ?? ""}`,
        ),
  };
}

interface ReportLike {
  schema: string;
  verdict: string;
  generatedAt?: string;
  findings: { code: string; message: string }[];
  limitCodeMapping: { literal: string; specific: Record<string, string> };
  knownDivergences: { id: string }[];
}

function readReport(path: string): ReportLike {
  return JSON.parse(readFileSync(path, "utf8")) as ReportLike;
}

function assertReportSchemaValid(path: string): void {
  const report = readReport(path);
  const check = reportSchemaValidate(report);
  assert.equal(check.ok, true, `report at ${path} fails the report schema: ${check.errors.join("; ")}`);
}

test("help: --help lists all four subcommands and exits 0", () => {
  const r = runCli(["--help"]);
  assert.equal(r.status, 0, r.stderr);
  for (const command of ["validate-trace", "audit", "report", "version"]) {
    assert.match(r.stdout, new RegExp(command));
  }
  assert.match(r.stdout, /EXIT CODES/);
});

test("help: audit --help documents --trace and exit codes, exits 0", () => {
  const r = runCli(["audit", "--help"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /--trace/);
  assert.match(r.stdout, /--out/);
  assert.match(r.stdout, /INPUT_LIMIT_EXCEEDED/);
});

test("version: prints tool, trace contract and report schema versions, exits 0", () => {
  const r = runCli(["version"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^pageintegrity 0\.1\.0$/m);
  assert.match(r.stdout, /trace contract: pageintegrity\.trace\/v1/);
  assert.match(r.stdout, /report schema: pageintegrity\.report\/v1/);
});

test("validate-trace: clean trace is valid, exits 0", () => {
  const r = runCli([
    "validate-trace",
    "--trace",
    fixtureCase("clean-3-records"),
  ]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /valid: true/);
  assert.match(r.stdout, /run: s0-clean-3-records/);
  assert.match(r.stdout, /pages: 2 records: 3/);
});

test("validate-trace: malformed trace is invalid, exits 3", () => {
  const r = runCli([
    "validate-trace",
    "--trace",
    fixtureCase("invalid-input-malformed-json"),
  ]);
  assert.equal(r.status, 3, r.stdout);
  assert.match(r.stdout, /valid: false/);
  assert.match(r.stdout, /PARSE_ERROR/);
});

test("validate-trace: missing file is an internal error, exits 4 (never 0)", () => {
  const r = runCli([
    "validate-trace",
    "--trace",
    join(REPO_ROOT, "does-not-exist.json"),
  ]);
  assert.equal(r.status, 4, r.stdout);
  assert.match(r.stderr, /cannot read trace file/);
});

test("audit: clean bundle exits 0 with a schema-valid COMPLETE report", () => {
  const dir = tempDir();
  try {
    const out = join(dir, "report.json");
    const r = runCli([
      "audit",
      "--trace",
      fixtureCase("clean-3-records"),
      "--bundle",
      fixtureDir("clean-3-records"),
      "--out",
      out,
      "--generated-at",
      "2026-11-27T06:30:00Z",
    ]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /verdict: COMPLETE/);
    assert.match(r.stdout, new RegExp(`report written to: ${out}`));
    assert.equal(existsSync(out), true);
    const report = readReport(out);
    assert.equal(report.verdict, "COMPLETE");
    assert.equal(report.generatedAt, "2026-11-27T06:30:00Z");
    assert.equal(report.limitCodeMapping.literal, "INPUT_LIMIT_EXCEEDED");
    assert.ok(
      report.knownDivergences.some(
        (d) => d.id === "ORACLE-NON-ASCII-KEY-PATH",
      ),
      "knownDivergences must be preserved in written reports",
    );
    assertReportSchemaValid(out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("audit: without --out the report JSON goes to stdout, exits 0", () => {
  const r = runCli([
    "audit",
    "--trace",
    fixtureCase("clean-3-records"),
    "--bundle",
    fixtureDir("clean-3-records"),
    "--generated-at",
    "2026-11-27T06:30:00Z",
  ]);
  assert.equal(r.status, 0, r.stderr);
  const report = JSON.parse(r.stdout) as ReportLike;
  assert.equal(report.verdict, "COMPLETE");
  assert.equal(report.generatedAt, "2026-11-27T06:30:00Z");
});

test("audit: F01 fault exits 1 INCOMPLETE with the family finding", () => {
  const dir = tempDir();
  try {
    const out = join(dir, "report.json");
    const r = runCli([
      "audit",
      "--trace",
      fixtureCase("F01-duplicate-key-same-page"),
      "--bundle",
      fixtureDir("F01-duplicate-key-same-page"),
      "--out",
      out,
      "--generated-at",
      "2026-11-27T06:30:00Z",
    ]);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stdout, /verdict: INCOMPLETE/);
    assert.match(r.stdout, /DUPLICATE_KEY_SAME_PAGE/);
    const report = readReport(out);
    assert.equal(report.verdict, "INCOMPLETE");
    assert.ok(
      report.findings.some((f) => f.code === "DUPLICATE_KEY_SAME_PAGE"),
    );
    assertReportSchemaValid(out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("audit: proof-gap bundle exits 2 UNPROVABLE", () => {
  const dir = tempDir();
  try {
    const out = join(dir, "report.json");
    const r = runCli([
      "audit",
      "--trace",
      fixtureCase("proof-gap-expected-total-missing"),
      "--bundle",
      fixtureDir("proof-gap-expected-total-missing"),
      "--out",
      out,
      "--generated-at",
      "2026-11-27T06:30:00Z",
    ]);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stdout, /verdict: UNPROVABLE/);
    assert.equal(readReport(out).verdict, "UNPROVABLE");
    assertReportSchemaValid(out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("audit: invalid-input trace exits 3 INVALID_INPUT (never 0)", () => {
  const dir = tempDir();
  try {
    const out = join(dir, "report.json");
    const r = runCli([
      "audit",
      "--trace",
      fixtureCase("invalid-input-malformed-json"),
      "--bundle",
      fixtureDir("invalid-input-malformed-json"),
      "--out",
      out,
      "--generated-at",
      "2026-11-27T06:30:00Z",
    ]);
    assert.equal(r.status, 3, r.stderr);
    assert.match(r.stdout, /verdict: INVALID_INPUT/);
    const report = readReport(out);
    assert.equal(report.verdict, "INVALID_INPUT");
    assert.equal(report.findings[0].code, "PARSE_ERROR");
    assertReportSchemaValid(out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("audit: missing trace file is an internal error, exits 4 (never 0)", () => {
  const r = runCli([
    "audit",
    "--trace",
    join(REPO_ROOT, "does-not-exist.json"),
    "--bundle",
    fixtureDir("clean-3-records"),
  ]);
  assert.equal(r.status, 4, r.stdout);
  assert.match(r.stderr, /cannot read trace file/);
});

test("audit: --output to a missing file is an internal error, exits 4", () => {
  const r = runCli([
    "audit",
    "--trace",
    fixtureCase("clean-3-records"),
    "--output",
    join(REPO_ROOT, "does-not-exist.jsonl"),
  ]);
  assert.equal(r.status, 4, r.stdout);
  assert.match(r.stderr, /cannot read output file/);
});

test("audit: declared output file absent from the bundle is INCOMPLETE, exits 1", () => {
  const dir = tempDir();
  try {
    // Clean trace, but the declared output file is renamed away: the
    // audit must report OUTPUT_MISSING as evidence, not a CLI error.
    const trace = JSON.parse(
      readFileSync(fixtureCase("clean-3-records"), "utf8"),
    ) as { output: { path: string } };
    trace.output.path = "missing.jsonl";
    const tracePath = join(dir, "trace.json");
    writeFileSync(tracePath, JSON.stringify(trace));
    const out = join(dir, "report.json");
    const r = runCli([
      "audit",
      "--trace",
      tracePath,
      "--bundle",
      dir,
      "--out",
      out,
      "--generated-at",
      "2026-11-27T06:30:00Z",
    ]);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stdout, /OUTPUT_MISSING/);
    const report = readReport(out);
    assert.equal(report.verdict, "INCOMPLETE");
    assert.ok(report.findings.some((f) => f.code === "OUTPUT_MISSING"));
    assertReportSchemaValid(out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("audit: output path escaping the bundle is INVALID_INPUT, exits 3", () => {
  const dir = tempDir();
  try {
    const trace = JSON.parse(
      readFileSync(fixtureCase("clean-3-records"), "utf8"),
    ) as { output: { path: string } };
    trace.output.path = "../escape.jsonl";
    const tracePath = join(dir, "trace.json");
    writeFileSync(tracePath, JSON.stringify(trace));
    const out = join(dir, "report.json");
    const r = runCli([
      "audit",
      "--trace",
      tracePath,
      "--bundle",
      dir,
      "--out",
      out,
      "--generated-at",
      "2026-11-27T06:30:00Z",
    ]);
    assert.equal(r.status, 3, r.stderr);
    assert.match(r.stdout, /OUTPUT_PATH_TRAVERSAL/);
    const report = readReport(out);
    assert.equal(report.verdict, "INVALID_INPUT");
    assert.ok(
      report.findings.some((f) => f.code === "OUTPUT_PATH_TRAVERSAL"),
    );
    assertReportSchemaValid(out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("audit: over-limit output shows INPUT_LIMIT_EXCEEDED + OUTPUT_TOO_LARGE, exits 3", () => {
  const dir = tempDir();
  try {
    // A sparse 129 MiB file: over the §0.6 128 MiB limit, but it
    // consumes (almost) no disk.
    const bigPath = join(dir, "big.jsonl");
    writeFileSync(bigPath, "");
    truncateSync(bigPath, 129 * 1024 * 1024);
    const trace = JSON.parse(
      readFileSync(fixtureCase("clean-3-records"), "utf8"),
    ) as { output: { path: string } };
    trace.output.path = "big.jsonl";
    const tracePath = join(dir, "trace.json");
    writeFileSync(tracePath, JSON.stringify(trace));
    const out = join(dir, "report.json");
    const r = runCli([
      "audit",
      "--trace",
      tracePath,
      "--bundle",
      dir,
      "--out",
      out,
      "--generated-at",
      "2026-11-27T06:30:00Z",
    ]);
    assert.equal(r.status, 3, r.stderr);
    assert.match(r.stdout, /INPUT_LIMIT_EXCEEDED/);
    assert.match(r.stdout, /OUTPUT_TOO_LARGE/);
    assert.match(r.stdout, /limit mapping: INPUT_LIMIT_EXCEEDED -> /);
    const report = readReport(out);
    assert.equal(report.verdict, "INVALID_INPUT");
    assert.equal(report.findings[0].code, "OUTPUT_TOO_LARGE");
    assert.match(report.findings[0].message, /\[INPUT_LIMIT_EXCEEDED\]/);
    assert.equal(report.limitCodeMapping.literal, "INPUT_LIMIT_EXCEEDED");
    assertReportSchemaValid(out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("audit: --format html writes a self-contained HTML report, exits 1 for F10", () => {
  const dir = tempDir();
  try {
    const out = join(dir, "report.html");
    const r = runCli([
      "audit",
      "--trace",
      fixtureCase("F10-output-missing-record"),
      "--bundle",
      fixtureDir("F10-output-missing-record"),
      "--out",
      out,
      "--format",
      "html",
      "--generated-at",
      "2026-11-27T06:30:00Z",
    ]);
    assert.equal(r.status, 1, r.stderr);
    const html = readFileSync(out, "utf8");
    assert.match(html, /^<!DOCTYPE html>/);
    assert.match(html, /INCOMPLETE/);
    assert.match(html, /OUTPUT_MISSING_RECORD/);
    assert.match(html, /Limit mapping/);
    assert.doesNotMatch(html, /https?:\/\//);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("audit: --out to an unwritable path exits 4 even when the verdict is COMPLETE (never swallows)", () => {
  const dir = tempDir();
  try {
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "not a directory");
    const r = runCli([
      "audit",
      "--trace",
      fixtureCase("clean-3-records"),
      "--bundle",
      fixtureDir("clean-3-records"),
      "--out",
      join(blocker, "report.json"),
      "--generated-at",
      "2026-11-27T06:30:00Z",
    ]);
    assert.equal(r.status, 4, r.stdout);
    assert.match(r.stderr, /cannot write/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("audit: --out into /proc exits 4 quickly instead of hanging (T010 review O1)", () => {
  // Node 24 recursive mkdirSync loops forever on procfs (reproduced
  // with stock Node: `timeout 5 node -e 'mkdirSync("/proc/x/y",
  // {recursive:true})'` is killed by the timeout). The CLI must use
  // the bounded per-component mkdir (T012) and fail fast with exit 4.
  // runCliBounded kills the child after 15 s, so a regression of the
  // fix fails this test instead of hanging the suite.
  const r = runCliBounded([
    "audit",
    "--trace",
    fixtureCase("clean-3-records"),
    "--bundle",
    fixtureDir("clean-3-records"),
    "--out",
    "/proc/does-not-exist-pageintegrity/report.json",
    "--generated-at",
    "2026-11-27T06:30:00Z",
  ]);
  assert.equal(r.timedOut, false, "CLI hung writing --out under /proc (bounded-mkdir regression)");
  assert.equal(r.status, 4, r.stdout);
  assert.match(r.stderr, /cannot write/);
});

test("audit: --out into /sys exits 4 quickly (T010 review O1)", () => {
  const r = runCliBounded([
    "audit",
    "--trace",
    fixtureCase("clean-3-records"),
    "--bundle",
    fixtureDir("clean-3-records"),
    "--out",
    "/sys/does-not-exist-pageintegrity/report.json",
    "--generated-at",
    "2026-11-27T06:30:00Z",
  ]);
  assert.equal(r.timedOut, false, "CLI hung writing --out under /sys");
  assert.equal(r.status, 4, r.stdout);
  assert.match(r.stderr, /cannot write/);
});

test("audit: --out to a deep new path creates parents and succeeds (bounded mkdir)", () => {
  const dir = tempDir();
  try {
    const out = join(dir, "a", "b", "c", "report.json");
    const r = runCli([
      "audit",
      "--trace",
      fixtureCase("clean-3-records"),
      "--bundle",
      fixtureDir("clean-3-records"),
      "--out",
      out,
      "--generated-at",
      "2026-11-27T06:30:00Z",
    ]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(existsSync(out), true, "deep --out path was not created");
    assertReportSchemaValid(out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Build a valid 2-record bundle whose second output record exceeds
 * the §0.6 1 MiB single-record limit WITHOUT any single string
 * exceeding 1 MiB (20 × 60 KiB pad fields), so the strict parser
 * accepts the JSON and the canonical-size check fires
 * RECORD_TOO_LARGE. Returns { dir, tracePath } (caller cleans up).
 */
function buildOversizedRecordBundle(): { dir: string; tracePath: string } {
  const dir = tempDir();
  const small = { id: "id-001", name: "alpha", value: 10 };
  const big: Record<string, string | number> = { id: "id-002", name: "beta", value: 20 };
  for (let i = 0; i < 20; i++) {
    big[`pad${String(i).padStart(2, "0")}`] = "x".repeat(60_000);
  }
  assert.ok(
    canonicalByteSize(big) > 1024 * 1024,
    `oversized record must exceed 1 MiB, got ${canonicalByteSize(big)}`,
  );
  const template = JSON.parse(
    readFileSync(fixtureCase("clean-3-records"), "utf8"),
  ) as {
    pages: unknown[];
    expectedTotal: { value: number };
    output: { path: string; format: string; sha256: string; recordCount: number };
  };
  const page = {
    index: 0,
    requestCursor: null,
    returnCursor: null,
    hasMore: false,
    recordsCaptured: true,
    records: [
      { key: "id-001", rowSha256: rowSha256(small) },
      { key: "id-002", rowSha256: rowSha256(big) },
    ],
    pageSha256: "",
  };
  page.pageSha256 = pageSha256(page.records);
  template.pages = [page];
  template.expectedTotal.value = 2;
  const outputText = [small, big].map((r) => `${canonicalizeJson(r)}\n`).join("");
  template.output = {
    path: "output.jsonl",
    format: "JSONL",
    sha256: sha256Hex(outputText),
    recordCount: 2,
  };
  const tracePath = join(dir, "trace.json");
  writeFileSync(tracePath, JSON.stringify(template));
  writeFileSync(join(dir, "output.jsonl"), outputText);
  return { dir, tracePath };
}

test("audit: oversized single record shows INPUT_LIMIT_EXCEEDED + RECORD_TOO_LARGE, exits 3 (T010 review O4)", () => {
  const { dir, tracePath } = buildOversizedRecordBundle();
  try {
    const out = join(dir, "report.json");
    const r = runCli([
      "audit",
      "--trace",
      tracePath,
      "--bundle",
      dir,
      "--out",
      out,
      "--generated-at",
      "2026-11-27T06:30:00Z",
    ]);
    assert.equal(r.status, 3, r.stderr);
    assert.match(r.stdout, /INPUT_LIMIT_EXCEEDED/);
    assert.match(r.stdout, /RECORD_TOO_LARGE/);
    const report = readReport(out);
    assert.equal(report.verdict, "INVALID_INPUT");
    assert.equal(report.findings[0].code, "RECORD_TOO_LARGE");
    assert.match(report.findings[0].message, /\[INPUT_LIMIT_EXCEEDED\]/);
    assert.equal(report.limitCodeMapping.literal, "INPUT_LIMIT_EXCEEDED");
    assertReportSchemaValid(out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Build a valid bundle with 100,001 records across two pages (50,001
 * + 50,000). The frozen schema caps one page's records at 100,000,
 * so the total must be split across pages for the cross-page
 * TOTAL_RECORDS_EXCEEDED check to fire instead of a schema violation.
 */
function buildOverTotalBundle(): { dir: string; tracePath: string } {
  const dir = tempDir();
  const buildPage = (
    start: number,
    count: number,
    index: number,
    requestCursor: { encoding: string; value: string } | null,
    returnCursor: { encoding: string; value: string } | null,
    hasMore: boolean,
  ): { page: Record<string, unknown>; records: Record<string, string | number>[] } => {
    const records: Record<string, string | number>[] = [];
    const pageRecords: { key: string; rowSha256: string }[] = [];
    for (let i = 0; i < count; i++) {
      const rec = {
        id: `id-${String(start + i).padStart(6, "0")}`,
        name: "n",
        value: (start + i) % 1000,
      };
      records.push(rec);
      pageRecords.push({ key: rec.id, rowSha256: rowSha256(rec) });
    }
    const page: Record<string, unknown> = {
      index,
      requestCursor,
      returnCursor,
      hasMore,
      recordsCaptured: true,
      records: pageRecords,
      pageSha256: pageSha256(pageRecords),
    };
    return { page, records };
  };
  const p0 = buildPage(0, 50_001, 0, null, { encoding: "PLAIN", value: "offset:50001" }, true);
  const p1 = buildPage(50_001, 50_000, 1, { encoding: "PLAIN", value: "offset:50001" }, null, false);
  const template = JSON.parse(
    readFileSync(fixtureCase("clean-3-records"), "utf8"),
  ) as {
    pages: unknown[];
    expectedTotal: { value: number };
    output: { path: string; format: string; sha256: string; recordCount: number };
  };
  template.pages = [p0.page, p1.page];
  template.expectedTotal.value = 100_001;
  const all = [...p0.records, ...p1.records];
  const outputText = all.map((r) => `${canonicalizeJson(r)}\n`).join("");
  template.output = {
    path: "output.jsonl",
    format: "JSONL",
    sha256: sha256Hex(outputText),
    recordCount: all.length,
  };
  const tracePath = join(dir, "trace.json");
  writeFileSync(tracePath, JSON.stringify(template));
  writeFileSync(join(dir, "output.jsonl"), outputText);
  return { dir, tracePath };
}

test("audit: cross-page total over 100,000 shows INPUT_LIMIT_EXCEEDED + TOTAL_RECORDS_EXCEEDED, exits 3 (T010 review O4)", () => {
  const { dir, tracePath } = buildOverTotalBundle();
  try {
    const out = join(dir, "report.json");
    const r = runCli([
      "audit",
      "--trace",
      tracePath,
      "--bundle",
      dir,
      "--out",
      out,
      "--generated-at",
      "2026-11-27T06:30:00Z",
    ]);
    assert.equal(r.status, 3, r.stderr);
    assert.match(r.stdout, /INPUT_LIMIT_EXCEEDED/);
    assert.match(r.stdout, /TOTAL_RECORDS_EXCEEDED/);
    const report = readReport(out);
    assert.equal(report.verdict, "INVALID_INPUT");
    assert.equal(report.findings[0].code, "TOTAL_RECORDS_EXCEEDED");
    assert.match(report.findings[0].message, /\[INPUT_LIMIT_EXCEEDED\]/);
    assert.equal(report.limitCodeMapping.literal, "INPUT_LIMIT_EXCEEDED");
    assertReportSchemaValid(out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("audit: same inputs with a pinned --generated-at produce byte-identical reports", () => {
  const dir = tempDir();
  try {
    const args = [
      "audit",
      "--trace",
      fixtureCase("clean-3-records"),
      "--bundle",
      fixtureDir("clean-3-records"),
      "--generated-at",
      "2026-11-27T06:30:00Z",
    ];
    const first = runCli([...args, "--out", join(dir, "a.json")]);
    const second = runCli([...args, "--out", join(dir, "b.json")]);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(
      readFileSync(join(dir, "a.json"), "utf8"),
      readFileSync(join(dir, "b.json"), "utf8"),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("audit: a non-UTC --generated-at is a usage error, exits 2", () => {
  const r = runCli([
    "audit",
    "--trace",
    fixtureCase("clean-3-records"),
    "--bundle",
    fixtureDir("clean-3-records"),
    "--generated-at",
    "2026-11-27 06:30:00",
  ]);
  assert.equal(r.status, 2, r.stdout);
  assert.match(r.stderr, /--generated-at must be an ISO-8601 UTC timestamp/);
});

test("report: renders a COMPLETE report as HTML, exits 0", () => {
  const dir = tempDir();
  try {
    const auditOut = join(dir, "audit.json");
    const audit = runCli([
      "audit",
      "--trace",
      fixtureCase("clean-3-records"),
      "--bundle",
      fixtureDir("clean-3-records"),
      "--out",
      auditOut,
      "--generated-at",
      "2026-11-27T06:30:00Z",
    ]);
    assert.equal(audit.status, 0, audit.stderr);
    const htmlOut = join(dir, "report.html");
    const r = runCli([
      "report",
      "--input",
      auditOut,
      "--format",
      "html",
      "--out",
      htmlOut,
    ]);
    assert.equal(r.status, 0, r.stderr);
    const html = readFileSync(htmlOut, "utf8");
    assert.match(html, /^<!DOCTYPE html>/);
    assert.match(html, /COMPLETE/);
    assert.match(html, /2026-11-27T06:30:00Z/);
    assert.doesNotMatch(html, /https?:\/\//);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("report: HTML-escapes values from the report", () => {
  const dir = tempDir();
  try {
    const auditOut = join(dir, "audit.json");
    const audit = runCli([
      "audit",
      "--trace",
      fixtureCase("clean-3-records"),
      "--bundle",
      fixtureDir("clean-3-records"),
      "--out",
      auditOut,
      "--generated-at",
      "2026-11-27T06:30:00Z",
    ]);
    assert.equal(audit.status, 0, audit.stderr);
    const report = JSON.parse(readFileSync(auditOut, "utf8")) as {
      assumptions: string[];
    };
    report.assumptions[0] = "<script>alert(1)</script>";
    const evil = join(dir, "evil.json");
    writeFileSync(evil, JSON.stringify(report));
    const htmlOut = join(dir, "report.html");
    const r = runCli(["report", "--input", evil, "--out", htmlOut]);
    assert.equal(r.status, 0, r.stderr);
    const html = readFileSync(htmlOut, "utf8");
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("report: --format json preserves generatedAt and exits 0", () => {
  const dir = tempDir();
  try {
    const auditOut = join(dir, "audit.json");
    const audit = runCli([
      "audit",
      "--trace",
      fixtureCase("clean-3-records"),
      "--bundle",
      fixtureDir("clean-3-records"),
      "--out",
      auditOut,
      "--generated-at",
      "2026-11-27T06:30:00Z",
    ]);
    assert.equal(audit.status, 0, audit.stderr);
    const r = runCli(["report", "--input", auditOut, "--format", "json"]);
    assert.equal(r.status, 0, r.stderr);
    const rendered = JSON.parse(r.stdout) as ReportLike;
    assert.equal(rendered.verdict, "COMPLETE");
    assert.equal(rendered.generatedAt, "2026-11-27T06:30:00Z");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("report: non-JSON input is INVALID_INPUT, exits 3", () => {
  const r = runCli([
    "report",
    "--input",
    fixtureCase("invalid-input-malformed-json"),
  ]);
  assert.equal(r.status, 3, r.stdout);
  assert.match(r.stderr, /not valid JSON/);
});

test("report: valid JSON that fails the report schema is INVALID_INPUT, exits 3", () => {
  const dir = tempDir();
  try {
    const bad = join(dir, "bad.json");
    writeFileSync(bad, JSON.stringify({ foo: 1 }));
    const r = runCli(["report", "--input", bad]);
    assert.equal(r.status, 3, r.stdout);
    assert.match(r.stderr, /fails the pageintegrity\.report\/v1 schema/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("report: missing input file is an internal error, exits 4", () => {
  const r = runCli([
    "report",
    "--input",
    join(REPO_ROOT, "does-not-exist.json"),
  ]);
  assert.equal(r.status, 4, r.stdout);
  assert.match(r.stderr, /cannot read report file/);
});

test("usage errors: unknown command, unknown option, duplicated option and missing value all exit 2", () => {  const cases: string[][] = [
    ["bogus"],
    ["audit", "--trace", fixtureCase("clean-3-records"), "--nope", "x"],
    [
      "audit",
      "--trace",
      fixtureCase("clean-3-records"),
      "--trace",
      fixtureCase("clean-3-records"),
    ],
    ["audit", "--trace"],
    ["audit", "--trace", fixtureCase("clean-3-records"), "extra"],
    ["audit", "--format", "xml", "--trace", fixtureCase("clean-3-records")],
    ["version", "extra"],
    ["audit"],
  ];
  for (const args of cases) {
    const r = runCli(args);
    assert.equal(r.status, 2, `args ${JSON.stringify(args)} gave ${r.status}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /usage error|--format must be/);
  }
});

test("a closed stdout pipe exits 141 without an unhandled-exception trace", async () => {
  // Destroy the read end before the CLI finishes loading its modules
  // and writes, so the first stdout write raises EPIPE.
  const child = spawn(process.execPath, [CLI, "--help"], {
    cwd: REPO_ROOT,
  });
  if (child.stdout !== null) child.stdout.destroy();
  const result = await new Promise<{
    status: number | null;
    stderr: string;
  }>((resolvePromise) => {
    let stderr = "";
    if (child.stderr !== null) {
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });
    }
    child.on("close", (status) => resolvePromise({ status, stderr }));
  });
  assert.equal(result.status, 141, result.stderr);
  assert.doesNotMatch(result.stderr, /Unhandled 'error' event/);
});
