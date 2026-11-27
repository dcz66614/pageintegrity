/**
 * Tests for src/core/output-reader.ts and src/core/output-audit.ts
 * (P034-T007, PROJECT_BOOK §0.6, §8.3, §12).
 *
 * Ground truth: the T003 fixed fixtures in fixtures/s0/fixed/ (each
 * fault family F10–F12 has one fixed case; the clean and proof-gap
 * cases have clean outputs) and the Oracle's own output findings for
 * those cases (oracle/python/pageintegrity_oracle/output_audit.py;
 * the live cross-check is scripts/check-output-audit-parity.mjs,
 * which re-runs the Oracle and compares finding multisets +
 * outputRecordCount + fileSha256 case by case).
 *
 * Per-case output-finding expectations below are the Oracle's own
 * findings for the same inputs (verified by running the Oracle CLI
 * on each fixed case before writing them down); the parity script
 * re-verifies them live, so this file is a regression guard, not the
 * parity evidence itself.
 *
 * Run with: pnpm test:core -- output-audit
 * (also via `node --test tests/core/output-audit.test.ts`).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  auditOutput,
  normalizeKeyValue,
  normalizeOutputKey,
  resolveJsonPointer,
  type OutputFinding,
  type TraceKey,
} from "../../src/core/output-audit.ts";
import {
  OutputFileError,
  parseOutputBytes,
  readOutputFile,
  resolveOutputPath,
  type OutputFileErrorCode,
} from "../../src/core/output-reader.ts";
import {
  computePageSha256,
  rowSha256,
  sha256Hex,
} from "../../src/core/hash.ts";
import { canonicalizeJson } from "../../src/core/canonicalize.ts";
import { validateTraceText } from "../../src/contract/validator.ts";
import type { TraceV1 } from "../../src/contract/trace-v1.ts";

const FIXED_DIR = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "..",
  "..",
  "fixtures",
  "s0",
  "fixed",
);

const FIXED_CASES = [
  "F01-duplicate-key-same-page",
  "F02-duplicate-key-cross-page",
  "F03-duplicate-substitutes-missing",
  "F04-return-cursor-cycle",
  "F05-cursor-mismatch",
  "F06-duplicate-page-digest",
  "F07-page-index-gap",
  "F08-early-termination",
  "F09-hasmore-without-cursor",
  "F10-output-missing-record",
  "F11-output-extra-record",
  "F12-output-row-content-changed",
  "clean-3-records",
  "clean-empty-page",
  "clean-sha256-keys",
  "proof-gap-expected-total-missing",
  "proof-gap-key-missing",
  "proof-gap-output-not-provided",
  "proof-gap-records-not-captured",
  "proof-gap-scope-omitted",
  "proof-gap-snapshot-unknown",
  "proof-gap-user-asserted-total",
];

function loadCase(caseId: string): {
  text: string;
  trace: TraceV1;
  outputBytes: Uint8Array | null;
} {
  const text = readFileSync(join(FIXED_DIR, caseId, "trace.json"), "utf8");
  const jsonlPath = join(FIXED_DIR, caseId, "output.jsonl");
  const jsonPath = join(FIXED_DIR, caseId, "output.json");
  const outputBytes = existsSync(jsonlPath)
    ? readFileSync(jsonlPath)
    : existsSync(jsonPath)
      ? readFileSync(jsonPath)
      : null;
  return { text, trace: JSON.parse(text) as TraceV1, outputBytes };
}

/** Finding codes, sorted, for compact assertions. */
function codes(findings: OutputFinding[]): string[] {
  return findings.map((f) => f.code).sort();
}

/** SHA-256 hex via node:crypto — independent of src/core/hash.ts. */
function nodeSha256Hex(data: string): string {
  return createHash("sha256").update(data, "utf8").digest("hex");
}

function assertOutputThrows(
  fn: () => unknown,
  code: OutputFileErrorCode,
): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof OutputFileError, `expected OutputFileError, got ${String(error)}`);
    assert.equal(
      (error as OutputFileError).code,
      code,
      `expected ${code}, got ${(error as OutputFileError).code}: ${(error as Error).message}`,
    );
    return true;
  });
}

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

// ---------------------------------------------------------------------------
// F10–F12 on their fixed cases (Oracle findings, re-verified by the
// live parity script).
// ---------------------------------------------------------------------------

test("F10: output missing a trace record is detected", () => {
  const { trace, outputBytes } = loadCase("F10-output-missing-record");
  assert.ok(outputBytes !== null);
  const result = auditOutput(trace, outputBytes);
  assert.deepEqual(codes(result.findings), [
    "OUTPUT_MISSING_RECORD",
    "PAGE_OUTPUT_MULTIPLICITY_MISMATCH",
  ]);
  assert.equal(result.recordCount, 2);
  assert.equal(result.fileSha256, trace.output.sha256);
  assert.equal(result.multisetCompared, true);
  assert.equal(result.provided, true);
  assert.equal(result.bytesPresent, true);
  const missing = result.findings.find(
    (f) => f.code === "OUTPUT_MISSING_RECORD",
  );
  assert.ok(missing !== undefined);
  assert.equal(missing.family, "F10");
  assert.equal(missing.severity, "BLOCKING");
  assert.equal(missing.pageIndex, null);
  // Fingerprint is sha256("id-003"), cross-checked with node:crypto.
  assert.equal(missing.keyFingerprint, nodeSha256Hex("id-003"));
  assert.equal(missing.keyFingerprint, sha256Hex("id-003"));
  assert.equal(missing.fieldPath, "/output");
  assert.equal(missing.expected, "1 output row(s) with key digest 51e2656a4610...");
  assert.equal(missing.actual, "0");
});

test("F11: output holding an extra record is detected", () => {
  const { trace, outputBytes } = loadCase("F11-output-extra-record");
  assert.ok(outputBytes !== null);
  const result = auditOutput(trace, outputBytes);
  assert.deepEqual(codes(result.findings), [
    "OUTPUT_EXTRA_RECORD",
    "PAGE_OUTPUT_MULTIPLICITY_MISMATCH",
  ]);
  assert.equal(result.recordCount, 3);
  assert.equal(result.fileSha256, trace.output.sha256);
  const extra = result.findings.find((f) => f.code === "OUTPUT_EXTRA_RECORD");
  assert.ok(extra !== undefined);
  assert.equal(extra.family, "F11");
  assert.equal(extra.keyFingerprint, nodeSha256Hex("id-999"));
  assert.equal(extra.expected, "0 output rows beyond the page records");
  assert.equal(extra.actual, "1 row(s)");
});

test("F12: same key with changed row content is detected", () => {
  const { trace, outputBytes } = loadCase("F12-output-row-content-changed");
  assert.ok(outputBytes !== null);
  const result = auditOutput(trace, outputBytes);
  assert.deepEqual(codes(result.findings), [
    "OUTPUT_ROW_CHANGED",
    "PAGE_OUTPUT_MULTIPLICITY_MISMATCH",
  ]);
  assert.equal(result.recordCount, 2);
  assert.equal(result.fileSha256, trace.output.sha256);
  const changed = result.findings.find((f) => f.code === "OUTPUT_ROW_CHANGED");
  assert.ok(changed !== undefined);
  assert.equal(changed.family, "F12");
  assert.equal(changed.keyFingerprint, nodeSha256Hex("id-001"));
  // The trace row and the output row differ only in value (10 vs 99),
  // so the expected/actual digest lists differ in exactly one entry.
  const expectedDigests = JSON.parse(
    changed.expected.replace("row digests ", ""),
  ) as string[];
  const actualDigests = JSON.parse(
    changed.actual.replace("row digests ", ""),
  ) as string[];
  assert.equal(expectedDigests.length, 1);
  assert.equal(actualDigests.length, 1);
  assert.notEqual(expectedDigests[0], actualDigests[0]);
  assert.equal(
    expectedDigests[0],
    rowSha256({ id: "id-001", name: "alpha", value: 10 }),
  );
  assert.equal(
    actualDigests[0],
    rowSha256({ id: "id-001", name: "alpha", value: 99 }),
  );
});

test("F03: the duplicate row also surfaces as a missing output row (F10 overlap)", () => {
  const { trace, outputBytes } = loadCase("F03-duplicate-substitutes-missing");
  assert.ok(outputBytes !== null);
  const result = auditOutput(trace, outputBytes);
  // Pages hold 6 rows (id-003 twice); the output holds the 5 unique
  // rows, so the second id-003 instance is missing from the output.
  // The overlap is reported honestly, not suppressed (T003 review O1).
  assert.deepEqual(codes(result.findings), [
    "OUTPUT_MISSING_RECORD",
    "PAGE_OUTPUT_MULTIPLICITY_MISMATCH",
  ]);
  const missing = result.findings.find(
    (f) => f.code === "OUTPUT_MISSING_RECORD",
  );
  assert.ok(missing !== undefined);
  assert.equal(missing.keyFingerprint, nodeSha256Hex("id-003"));
});

// ---------------------------------------------------------------------------
// Clean and proof-gap cases.
// ---------------------------------------------------------------------------

test("clean cases: no output findings; sha and count match the claims", () => {
  for (const caseId of [
    "clean-3-records",
    "clean-empty-page",
    "clean-sha256-keys",
  ]) {
    const { trace, outputBytes } = loadCase(caseId);
    assert.ok(outputBytes !== null, caseId);
    const result = auditOutput(trace, outputBytes);
    assert.deepEqual(codes(result.findings), [], caseId);
    assert.equal(result.multisetCompared, true, caseId);
    assert.equal(result.recordCount, trace.output.recordCount, caseId);
    assert.equal(result.fileSha256, trace.output.sha256, caseId);
  }
});

test("proof-gap-output-not-provided: no output declared, no findings", () => {
  const { trace, outputBytes } = loadCase("proof-gap-output-not-provided");
  assert.equal(outputBytes, null);
  assert.equal(trace.output.path, null);
  const result = auditOutput(trace, outputBytes);
  assert.deepEqual(codes(result.findings), []);
  assert.equal(result.provided, false);
  assert.equal(result.bytesPresent, false);
  assert.equal(result.recordCount, null);
  assert.equal(result.fileSha256, null);
  assert.equal(result.multisetCompared, false);
});

test("proof-gap cases with an output file: comparison suspended only where the page side is incomplete", () => {
  // key-missing and records-not-captured suspend the multiset
  // comparison (Oracle I5); the other proof gaps still compare.
  const suspended = ["proof-gap-key-missing", "proof-gap-records-not-captured"];
  const compared = [
    "proof-gap-expected-total-missing",
    "proof-gap-snapshot-unknown",
    "proof-gap-user-asserted-total",
    "proof-gap-scope-omitted",
  ];
  for (const caseId of suspended) {
    const { trace, outputBytes } = loadCase(caseId);
    assert.ok(outputBytes !== null, caseId);
    const result = auditOutput(trace, outputBytes);
    assert.deepEqual(codes(result.findings), [], caseId);
    assert.equal(result.multisetCompared, false, caseId);
    assert.equal(result.recordCount, trace.output.recordCount, caseId);
    assert.equal(result.fileSha256, trace.output.sha256, caseId);
  }
  for (const caseId of compared) {
    const { trace, outputBytes } = loadCase(caseId);
    assert.ok(outputBytes !== null, caseId);
    const result = auditOutput(trace, outputBytes);
    assert.deepEqual(codes(result.findings), [], caseId);
    assert.equal(result.multisetCompared, true, caseId);
  }
});

test("output findings for all 22 non-invalid fixed cases match the Oracle's codes", () => {
  const expected: Record<string, string[]> = {
    "F01-duplicate-key-same-page": [],
    "F02-duplicate-key-cross-page": [],
    "F03-duplicate-substitutes-missing": [
      "OUTPUT_MISSING_RECORD",
      "PAGE_OUTPUT_MULTIPLICITY_MISMATCH",
    ],
    "F04-return-cursor-cycle": [],
    "F05-cursor-mismatch": [],
    "F06-duplicate-page-digest": [],
    "F07-page-index-gap": [],
    "F08-early-termination": [],
    "F09-hasmore-without-cursor": [],
    "F10-output-missing-record": [
      "OUTPUT_MISSING_RECORD",
      "PAGE_OUTPUT_MULTIPLICITY_MISMATCH",
    ],
    "F11-output-extra-record": [
      "OUTPUT_EXTRA_RECORD",
      "PAGE_OUTPUT_MULTIPLICITY_MISMATCH",
    ],
    "F12-output-row-content-changed": [
      "OUTPUT_ROW_CHANGED",
      "PAGE_OUTPUT_MULTIPLICITY_MISMATCH",
    ],
    "clean-3-records": [],
    "clean-empty-page": [],
    "clean-sha256-keys": [],
    "proof-gap-expected-total-missing": [],
    "proof-gap-key-missing": [],
    "proof-gap-output-not-provided": [],
    "proof-gap-records-not-captured": [],
    "proof-gap-scope-omitted": [],
    "proof-gap-snapshot-unknown": [],
    "proof-gap-user-asserted-total": [],
  };
  for (const caseId of FIXED_CASES) {
    const { trace, outputBytes } = loadCase(caseId);
    const result = auditOutput(trace, outputBytes);
    assert.deepEqual(codes(result.findings), expected[caseId], caseId);
  }
});

test("all 22 non-invalid fixed traces validate (T002)", () => {
  for (const caseId of FIXED_CASES) {
    const { text } = loadCase(caseId);
    const validation = validateTraceText(text);
    assert.equal(validation.valid, true, caseId);
  }
});

// ---------------------------------------------------------------------------
// File SHA-256 / recordCount claims, missing file.
// ---------------------------------------------------------------------------

test("OUTPUT_SHA256_MISMATCH: whitespace-only byte change alters the file hash, not the records", () => {
  const { trace, outputBytes } = loadCase("clean-3-records");
  assert.ok(outputBytes !== null);
  const text = new TextDecoder().decode(outputBytes);
  // Insert one space after the first colon: the parsed records are
  // identical, only the raw bytes (and hence the file hash) change.
  const tampered = utf8(text.replace('{"id":', '{"id": ', 1));
  assert.notEqual(sha256Hex(tampered), trace.output.sha256);
  const result = auditOutput(trace, tampered);
  assert.deepEqual(codes(result.findings), ["OUTPUT_SHA256_MISMATCH"]);
  const mismatch = result.findings[0];
  assert.equal(mismatch.fieldPath, "/output/sha256");
  assert.equal(mismatch.expected, trace.output.sha256);
  assert.equal(mismatch.actual, sha256Hex(tampered));
  assert.equal(result.recordCount, 3);
});

test("OUTPUT_RECORD_COUNT_MISMATCH: trace claims fewer records than the file holds", () => {
  const { trace, outputBytes } = loadCase("clean-3-records");
  assert.ok(outputBytes !== null);
  const mutated = JSON.parse(JSON.stringify(trace)) as TraceV1;
  mutated.output.recordCount = 2;
  const result = auditOutput(mutated, outputBytes);
  assert.deepEqual(codes(result.findings), ["OUTPUT_RECORD_COUNT_MISMATCH"]);
  const mismatch = result.findings[0];
  assert.equal(mismatch.fieldPath, "/output/recordCount");
  assert.equal(mismatch.expected, "2");
  assert.equal(mismatch.actual, "3");
});

test("OUTPUT_MISSING: declared output file with no bytes supplied", () => {
  const { trace } = loadCase("clean-3-records");
  const result = auditOutput(trace, null);
  assert.deepEqual(codes(result.findings), ["OUTPUT_MISSING"]);
  assert.equal(result.provided, true);
  assert.equal(result.bytesPresent, false);
  assert.equal(result.recordCount, null);
  assert.equal(result.fileSha256, null);
  assert.equal(result.multisetCompared, false);
  assert.equal(result.findings[0].fieldPath, "/output/path");
});

test("output.path null short-circuits even when bytes are supplied", () => {
  const { trace, outputBytes } = loadCase("clean-3-records");
  assert.ok(outputBytes !== null);
  const mutated = JSON.parse(JSON.stringify(trace)) as TraceV1;
  mutated.output.path = null;
  mutated.output.sha256 = null;
  mutated.output.recordCount = null;
  const result = auditOutput(mutated, outputBytes);
  assert.deepEqual(codes(result.findings), []);
  assert.equal(result.provided, false);
});

// ---------------------------------------------------------------------------
// I9: INTEGER keys — a string-form integer id is not an INTEGER key.
// ---------------------------------------------------------------------------

/** Build a synthetic INTEGER-key trace whose pages match `records`. */
function integerKeyTrace(
  records: Array<Record<string, unknown>>,
): { trace: TraceV1; outputBytes: Uint8Array } {
  const page0Records = records.slice(0, 2).map((record) => ({
    key: String((record as { id: number }).id),
    rowSha256: rowSha256(record),
  }));
  const page1Records = records.slice(2).map((record) => ({
    key: String((record as { id: number }).id),
    rowSha256: rowSha256(record),
  }));
  const trace = JSON.parse(
    JSON.stringify(loadCase("clean-3-records").trace),
  ) as TraceV1;
  trace.key = {
    path: "/id",
    type: "INTEGER",
    encoding: "PLAIN",
    uniqueWithinSnapshot: true,
    uniquenessBasis: "SOURCE_CONSTRAINT",
  };
  trace.pages = [
    {
      index: 0,
      requestCursor: null,
      returnCursor: { encoding: "PLAIN", value: "offset:2" },
      hasMore: true,
      recordsCaptured: true,
      records: page0Records,
      pageSha256: "0000000000000000000000000000000000000000000000000000000000000000",
    },
    {
      index: 1,
      requestCursor: { encoding: "PLAIN", value: "offset:2" },
      returnCursor: null,
      hasMore: false,
      recordsCaptured: true,
      records: page1Records,
      pageSha256: "0000000000000000000000000000000000000000000000000000000000000000",
    },
  ];
  trace.pages[0].pageSha256 = computePageSha256(trace.pages[0]);
  trace.pages[1].pageSha256 = computePageSha256(trace.pages[1]);
  const outputText = `${records.map((r) => canonicalizeJson(r)).join("\n")}\n`;
  const outputBytes = utf8(outputText);
  trace.output = {
    path: "output.jsonl",
    format: "JSONL",
    sha256: sha256Hex(outputBytes),
    recordCount: records.length,
  };
  trace.expectedTotal = {
    value: 3,
    basis: "SOURCE_COUNT",
    snapshotId: trace.snapshot.id,
    scopeSha256: trace.scope.sha256 ?? null,
  };
  return { trace, outputBytes };
}

test("I9: JSON-number INTEGER keys audit clean", () => {
  const records = [
    { id: 1, name: "alpha", value: 10 },
    { id: 2, name: "beta", value: 20 },
    { id: 3, name: "gamma", value: 30 },
  ];
  const { trace, outputBytes } = integerKeyTrace(records);
  const result = auditOutput(trace, outputBytes);
  assert.deepEqual(codes(result.findings), []);
  assert.equal(result.multisetCompared, true);
});

test("I9: string-form integer id in output is OUTPUT_RECORD_KEY_MISSING", () => {
  const records = [
    { id: "1", name: "alpha", value: 10 },
    { id: 2, name: "beta", value: 20 },
    { id: 3, name: "gamma", value: 30 },
  ];
  const { trace } = integerKeyTrace([
    { id: 1, name: "alpha", value: 10 },
    { id: 2, name: "beta", value: 20 },
    { id: 3, name: "gamma", value: 30 },
  ]);
  // The trace expects JSON-number keys 1/2/3; the output file carries
  // a string "1" for the first record — that is not an INTEGER key.
  const stringFormBytes = utf8(
    `${records.map((r) => canonicalizeJson(r)).join("\n")}\n`,
  );
  const tamperedTrace = JSON.parse(JSON.stringify(trace)) as TraceV1;
  tamperedTrace.output.sha256 = sha256Hex(stringFormBytes);
  const result = auditOutput(tamperedTrace, stringFormBytes);
  // The string-form record has no usable key (I9) and is excluded
  // from the output multiset, so the page row it should have matched
  // is also missing from the multiset's perspective (F10) — the
  // Oracle reports the same three findings on this input.
  assert.deepEqual(codes(result.findings), [
    "OUTPUT_MISSING_RECORD",
    "OUTPUT_RECORD_KEY_MISSING",
    "PAGE_OUTPUT_MULTIPLICITY_MISMATCH",
  ]);
  const missing = result.findings.find(
    (f) => f.code === "OUTPUT_RECORD_KEY_MISSING",
  );
  assert.ok(missing !== undefined);
  assert.equal(missing.family, "");
  assert.equal(missing.fieldPath, "/output");
  // The finding names the 1-based JSONL line (T004 review O3).
  assert.match(missing.message, /line 1/);
});

test("I9: non-integral and boolean INTEGER keys are also missing", () => {
  const base = integerKeyTrace([
    { id: 1, name: "alpha", value: 10 },
    { id: 2, name: "beta", value: 20 },
    { id: 3, name: "gamma", value: 30 },
  ]);
  for (const badId of [1.5, true]) {
    const records = [
      { id: badId, name: "alpha", value: 10 },
      { id: 2, name: "beta", value: 20 },
      { id: 3, name: "gamma", value: 30 },
    ];
    const bytes = utf8(`${records.map((r) => canonicalizeJson(r)).join("\n")}\n`);
    const mutated = JSON.parse(JSON.stringify(base.trace)) as TraceV1;
    mutated.output.sha256 = sha256Hex(bytes);
    const result = auditOutput(mutated, bytes);
    assert.ok(
      codes(result.findings).includes("OUTPUT_RECORD_KEY_MISSING"),
      `id ${String(badId)}`,
    );
  }
});

test("STRING key with a non-string raw value has no usable key", () => {
  const { trace, outputBytes } = loadCase("clean-3-records");
  assert.ok(outputBytes !== null);
  const records = [
    { id: 7, name: "alpha", value: 10 },
    { id: "id-002", name: "beta", value: 20 },
    { id: "id-003", name: "gamma", value: 30 },
  ];
  const bytes = utf8(`${records.map((r) => canonicalizeJson(r)).join("\n")}\n`);
  const mutated = JSON.parse(JSON.stringify(trace)) as TraceV1;
  mutated.output.sha256 = sha256Hex(bytes);
  const result = auditOutput(mutated, bytes);
  assert.ok(codes(result.findings).includes("OUTPUT_RECORD_KEY_MISSING"));
});

test("UUID keys: uppercase output values normalize to lowercase", () => {
  const uuidLower = "11111111-1111-4111-8111-111111111111";
  const uuidUpper = uuidLower.toUpperCase();
  const recordUpper = { name: "alpha", uuid: uuidUpper, value: 10 };
  const trace = JSON.parse(
    JSON.stringify(loadCase("clean-sha256-keys").trace),
  ) as TraceV1;
  // One page, one record: the trace key is sha256(lowercase uuid)
  // (SHA256 encoding) and the row digest is computed from the record
  // exactly as it appears in the output file (uppercase uuid).
  const rowDigest = rowSha256(recordUpper);
  trace.pages = [
    {
      index: 0,
      requestCursor: null,
      returnCursor: null,
      hasMore: false,
      recordsCaptured: true,
      records: [{ key: sha256Hex(uuidLower), rowSha256: rowDigest }],
      pageSha256: "0000000000000000000000000000000000000000000000000000000000000000",
    },
  ];
  trace.pages[0].pageSha256 = computePageSha256(trace.pages[0]);
  const outputBytes = utf8(`${canonicalizeJson([recordUpper])}`);
  trace.output = {
    path: "output.json",
    format: "JSON_ARRAY",
    sha256: sha256Hex(outputBytes),
    recordCount: 1,
  };
  trace.expectedTotal = {
    value: 1,
    basis: "SOURCE_COUNT",
    snapshotId: trace.snapshot.id,
    scopeSha256: trace.scope.sha256 ?? null,
  };
  const result = auditOutput(trace, outputBytes);
  assert.deepEqual(codes(result.findings), []);
  assert.equal(result.multisetCompared, true);
});

test("normalizeOutputKey: SHA256 encoding hashes the normalized key", () => {
  const uuid = "11111111-1111-4111-8111-111111111111";
  const keySpec: TraceKey = {
    path: "/uuid",
    type: "UUID",
    encoding: "SHA256",
    uniqueWithinSnapshot: true,
    uniquenessBasis: "SOURCE_CONSTRAINT",
  };
  assert.equal(
    normalizeOutputKey({ uuid }, keySpec),
    sha256Hex(uuid),
  );
  assert.equal(
    normalizeOutputKey({ uuid: uuid.toUpperCase() }, keySpec),
    sha256Hex(uuid),
  );
  assert.equal(normalizeOutputKey({ name: "no uuid here" }, keySpec), null);
  assert.equal(normalizeOutputKey({ uuid: "not-a-uuid" }, keySpec), null);
});

// ---------------------------------------------------------------------------
// Key normalization units.
// ---------------------------------------------------------------------------

test("normalizeKeyValue: type rules (Oracle keys.py)", () => {
  assert.equal(normalizeKeyValue("abc", "STRING"), "abc");
  assert.equal(normalizeKeyValue(7, "STRING"), null);
  assert.equal(normalizeKeyValue(7, "INTEGER"), "7");
  assert.equal(normalizeKeyValue(-3, "INTEGER"), "-3");
  assert.equal(normalizeKeyValue(-0, "INTEGER"), "0");
  assert.equal(normalizeKeyValue("7", "INTEGER"), null); // I9
  assert.equal(normalizeKeyValue(1.5, "INTEGER"), null);
  assert.equal(normalizeKeyValue(true, "INTEGER"), null);
  assert.equal(normalizeKeyValue(2 ** 53, "INTEGER"), null);
  assert.equal(
    normalizeKeyValue("AAAAAAAA-1111-4111-8111-111111111111", "UUID"),
    "aaaaaaaa-1111-4111-8111-111111111111",
  );
  assert.equal(normalizeKeyValue("not-a-uuid", "UUID"), null);
  assert.equal(normalizeKeyValue(42, "UUID"), null);
  assert.equal(normalizeKeyValue("abc", null), null);
});

test("resolveJsonPointer: RFC 6901, including escapes and array indices", () => {
  const record = {
    id: "x",
    nested: { "a/b": 1, "c~d": 2 },
    items: [{ v: 9 }, { v: 8 }],
  };
  assert.deepEqual(resolveJsonPointer(record, ""), { found: true, value: record });
  assert.deepEqual(resolveJsonPointer(record, "/id"), { found: true, value: "x" });
  assert.deepEqual(resolveJsonPointer(record, "/nested/a~1b"), { found: true, value: 1 });
  assert.deepEqual(resolveJsonPointer(record, "/nested/c~0d"), { found: true, value: 2 });
  assert.deepEqual(resolveJsonPointer(record, "/items/1/v"), { found: true, value: 8 });
  assert.deepEqual(resolveJsonPointer(record, "/items/-"), { found: false });
  assert.deepEqual(resolveJsonPointer(record, "/items/2"), { found: false });
  assert.deepEqual(resolveJsonPointer(record, "/missing"), { found: false });
  assert.deepEqual(resolveJsonPointer(record, "id"), { found: false });
  assert.deepEqual(resolveJsonPointer(record, "/items/01/v"), { found: true, value: 8 });
});

// ---------------------------------------------------------------------------
// Reader: JSONL / JSON_ARRAY rejection rules (§0.6, Oracle I7).
// ---------------------------------------------------------------------------

test("JSONL: BOM is rejected", () => {
  const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8('{"id":"id-001"}\n')]);
  assertOutputThrows(() => parseOutputBytes(bom, "JSONL"), "OUTPUT_PARSE_ERROR");
});

test("JSONL: blank record lines are rejected", () => {
  for (const text of [
    '{"id":"id-001"}\n\n{"id":"id-002"}\n',
    '{"id":"id-001"}\n   \n',
    "\n",
    '{"id":"id-001"}\n\n',
  ]) {
    assertOutputThrows(() => parseOutputBytes(utf8(text), "JSONL"), "OUTPUT_PARSE_ERROR");
  }
});

test("JSONL: non-object lines are rejected", () => {
  for (const text of [
    '{"id":"id-001"}\n[1, 2]\n',
    '{"id":"id-001"}\n42\n',
    '{"id":"id-001"}\n"a string"\n',
    '{"id":"id-001"}\nnull\n',
  ]) {
    assertOutputThrows(() => parseOutputBytes(utf8(text), "JSONL"), "OUTPUT_PARSE_ERROR");
  }
});

test("JSONL: malformed JSON, duplicate properties and lone surrogates are rejected", () => {
  assertOutputThrows(
    () => parseOutputBytes(utf8('{"id":"id-001"}\n{bad json}\n'), "JSONL"),
    "OUTPUT_PARSE_ERROR",
  );
  assertOutputThrows(
    () => parseOutputBytes(utf8('{"id":"id-001","id":"id-002"}\n'), "JSONL"),
    "OUTPUT_PARSE_ERROR",
  );
  assertOutputThrows(
    () => parseOutputBytes(utf8('{"id":"\\ud800"}\n'), "JSONL"),
    "OUTPUT_PARSE_ERROR",
  );
});

test("JSONL: invalid UTF-8 is rejected", () => {
  const bad = new Uint8Array([0x7b, 0x22, 0x69, 0x64, 0x22, 0x3a, 0xff, 0x7d, 0x0a]);
  assertOutputThrows(() => parseOutputBytes(bad, "JSONL"), "OUTPUT_PARSE_ERROR");
});

test("JSONL: no trailing newline parses; empty file parses to zero records", () => {
  const noTrailing = parseOutputBytes(
    utf8('{"id":"id-001"}\n{"id":"id-002"}'),
    "JSONL",
  );
  assert.equal(noTrailing.length, 2);
  assert.deepEqual(parseOutputBytes(new Uint8Array(0), "JSONL"), []);
});

test("JSON_ARRAY: top level must be an array of objects", () => {
  assertOutputThrows(
    () => parseOutputBytes(utf8('{"id":"id-001"}'), "JSON_ARRAY"),
    "OUTPUT_PARSE_ERROR",
  );
  assertOutputThrows(
    () => parseOutputBytes(utf8('[{"id":"id-001"}, 42]'), "JSON_ARRAY"),
    "OUTPUT_PARSE_ERROR",
  );
  assertOutputThrows(
    () => parseOutputBytes(utf8('[{"id":"id-001"}, "str"]'), "JSON_ARRAY"),
    "OUTPUT_PARSE_ERROR",
  );
  assertOutputThrows(
    () => parseOutputBytes(
      new Uint8Array([0xef, 0xbb, 0xbf, ...utf8('[{"id":"id-001"}]')]),
      "JSON_ARRAY",
    ),
    "OUTPUT_PARSE_ERROR",
  );
  assert.deepEqual(parseOutputBytes(utf8("[]"), "JSON_ARRAY"), []);
  const records = parseOutputBytes(
    utf8('[{"id":"id-001"},{"id":"id-002"}]'),
    "JSON_ARRAY",
  );
  assert.equal(records.length, 2);
});

test("RECORD_TOO_LARGE: a record over 1 MiB canonical is rejected", () => {
  // Three 400 KiB strings: no single string exceeds 1 MiB (so the
  // strict parser accepts them), but the canonical record is ~1.2 MiB.
  const big = {
    id: "id-001",
    a: "x".repeat(400_000),
    b: "y".repeat(400_000),
    c: "z".repeat(400_000),
  };
  assertOutputThrows(
    () => parseOutputBytes(utf8(`${canonicalizeJson(big)}\n`), "JSONL"),
    "RECORD_TOO_LARGE",
  );
});

// ---------------------------------------------------------------------------
// Reader: path safety (§0.6).
// ---------------------------------------------------------------------------

test("resolveOutputPath: traversal and absolute paths are rejected", () => {
  const bundle = mkdtempSync(join(tmpdir(), "t007-bundle-"));
  try {
    for (const bad of [
      "/etc/passwd",
      "C:\\Windows\\x",
      "\\server\\share",
      "../outside.jsonl",
      "sub/../../outside.jsonl",
      "a\\b.jsonl",
      "",
    ]) {
      assertOutputThrows(
        () => resolveOutputPath(bundle, bad),
        "OUTPUT_PATH_TRAVERSAL",
      );
    }
    // A ".." inside an ordinary file name is not a segment (§8 decision 7).
    writeFileSync(join(bundle, "a..b.jsonl"), '{"id":"id-001"}\n');
    assert.equal(
      resolveOutputPath(bundle, "a..b.jsonl"),
      join(bundle, "a..b.jsonl"),
    );
    writeFileSync(join(bundle, "output.jsonl"), '{"id":"id-001"}\n');
    assert.equal(
      resolveOutputPath(bundle, "output.jsonl"),
      join(bundle, "output.jsonl"),
    );
  } finally {
    rmSync(bundle, { recursive: true, force: true });
  }
});

test("readOutputFile: round-trip, missing file, symlink escape, oversize file", () => {
  const bundle = mkdtempSync(join(tmpdir(), "t007-bundle-"));
  const outside = mkdtempSync(join(tmpdir(), "t007-outside-"));
  try {
    const bytes = utf8('{"id":"id-001"}\n{"id":"id-002"}\n');
    writeFileSync(join(bundle, "output.jsonl"), bytes);
    // readFileSync returns a Buffer; compare byte-for-byte as Buffers.
    assert.deepEqual(Buffer.from(readOutputFile(bundle, "output.jsonl")), Buffer.from(bytes));
    assertOutputThrows(
      () => readOutputFile(bundle, "no-such-file.jsonl"),
      "OUTPUT_MISSING",
    );
    // Symlink inside the bundle pointing outside it escapes the root.
    writeFileSync(join(outside, "secret.jsonl"), '{"id":"id-999"}\n');
    symlinkSync(join(outside, "secret.jsonl"), join(bundle, "escape.jsonl"));
    assertOutputThrows(
      () => readOutputFile(bundle, "escape.jsonl"),
      "OUTPUT_PATH_TRAVERSAL",
    );
    // Symlink to a file inside the bundle stays inside and reads fine.
    symlinkSync(join(bundle, "output.jsonl"), join(bundle, "link.jsonl"));
    assert.deepEqual(Buffer.from(readOutputFile(bundle, "link.jsonl")), Buffer.from(bytes));
    // Sparse over-limit file: the size check fires before any read,
    // so no 128 MiB buffer is ever allocated.
    const hugePath = join(bundle, "huge.jsonl");
    writeFileSync(hugePath, "");
    truncateSync(hugePath, 128 * 1024 * 1024 + 1);
    assertOutputThrows(
      () => readOutputFile(bundle, "huge.jsonl"),
      "OUTPUT_TOO_LARGE",
    );
  } finally {
    rmSync(bundle, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

// (The >128 MiB path of parseOutputBytes is the same one-line length
// check proven by the sparse-file test above; no 128 MiB buffer is
// allocated anywhere in this suite.)

// ---------------------------------------------------------------------------
// Determinism / purity.
// ---------------------------------------------------------------------------

test("auditOutput is pure and deterministic", () => {
  const { trace, outputBytes } = loadCase("F12-output-row-content-changed");
  assert.ok(outputBytes !== null);
  const before = JSON.stringify(trace);
  const first = auditOutput(trace, outputBytes);
  const second = auditOutput(trace, outputBytes);
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(trace), before);
  assert.deepEqual(first.findings, [...first.findings].sort((a, b) => {
    const pa = a.pageIndex === null ? -1 : a.pageIndex;
    const pb = b.pageIndex === null ? -1 : b.pageIndex;
    if (pa !== pb) return pa - pb;
    if (a.code !== b.code) return a.code < b.code ? -1 : 1;
    if (a.fieldPath !== b.fieldPath) return a.fieldPath < b.fieldPath ? -1 : 1;
    if (a.keyFingerprint !== b.keyFingerprint) {
      return a.keyFingerprint < b.keyFingerprint ? -1 : 1;
    }
    return a.message < b.message ? -1 : a.message > b.message ? 1 : 0;
  }));
});
