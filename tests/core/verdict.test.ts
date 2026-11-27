/**
 * Tests for src/core/verdict.ts and src/core/report.ts (P034-T008,
 * PROJECT_BOOK §0.5, §8.4, §9).
 *
 * Ground truth: the T003 fixed fixtures in fixtures/s0/fixed/ (each
 * fault family F01–F12 has one fixed case with a manifest
 * expectedVerdict; the clean cases are COMPLETE; the 7 proof-gap
 * cases are UNPROVABLE; the 5 invalid-input cases are INVALID_INPUT)
 * and the Oracle's own verdicts for those cases
 * (oracle/python/pageintegrity_oracle/verdict.py + audit.py; the live
 * cross-check is scripts/check-verdict-parity.mjs, which re-runs the
 * Oracle and compares verdicts, findings, counts, proof conditions
 * and artifact hashes case by case, and
 * scripts/test-report-schema.mjs, which validates both sides'
 * reports against the report schema).
 *
 * Per-case verdict and finding-code expectations below are the
 * Oracle's own outputs for the same inputs (verified by running the
 * Oracle CLI on each fixed case before writing them down); the parity
 * script re-verifies them live, so this file is a regression guard,
 * not the parity evidence itself.
 *
 * Run with: pnpm test:core -- verdict
 * (also via `node --test tests/core/verdict.test.ts`).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { analyzePageChain } from "../../src/core/cursor-chain.ts";
import { analyzeKeyMultiset } from "../../src/core/key-multiset.ts";
import { auditOutput } from "../../src/core/output-audit.ts";
import {
  auditBundle,
  verdictExitCode,
  type AuditReport,
} from "../../src/core/report.ts";
import {
  deriveVerdict,
  type ReportFinding,
} from "../../src/core/verdict.ts";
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

const MANIFEST = JSON.parse(
  readFileSync(join(FIXED_DIR, "manifest.json"), "utf8"),
) as {
  cases: Array<{ id: string; kind: string; expectedVerdict: string }>;
};

/** The 11 COMPLETE premises, in the Oracle's order (ORACLE_CONTRACT §4.10). */
const CONDITION_IDS = [
  "TRACE_STRUCTURE_VALID",
  "CAPTURE_INSTRUMENTED",
  "SCOPE_BOUND",
  "SNAPSHOT_BOUND",
  "EXPECTED_TOTAL_BOUND_TO_SNAPSHOT",
  "STABLE_UNIQUE_KEY",
  "RECORDS_FULLY_CAPTURED",
  "PAGE_CHAIN_CLOSED",
  "COUNTS_MATCH_EXPECTED_TOTAL",
  "OUTPUT_EQUALS_PAGE_MULTISET",
  "OUTPUT_FILE_VERIFIED",
];

function loadCase(caseId: string): {
  traceBytes: Uint8Array;
  /** Null for the intentionally malformed fixture (auditBundle takes bytes, not the parsed trace). */
  trace: TraceV1 | null;
  outputBytes: Uint8Array | null;
} {
  const traceBytes = readFileSync(join(FIXED_DIR, caseId, "trace.json"));
  const jsonlPath = join(FIXED_DIR, caseId, "output.jsonl");
  const jsonPath = join(FIXED_DIR, caseId, "output.json");
  const outputBytes = existsSync(jsonlPath)
    ? readFileSync(jsonlPath)
    : existsSync(jsonPath)
      ? readFileSync(jsonPath)
      : null;
  let trace: TraceV1 | null = null;
  try {
    trace = JSON.parse(
      new TextDecoder("utf-8").decode(traceBytes),
    ) as TraceV1;
  } catch {
    // Intentionally malformed fixture: trace stays null.
  }
  return { traceBytes, trace, outputBytes };
}

/** loadCase for a fixture that must be a valid trace. */
function loadValidCase(caseId: string): {
  traceBytes: Uint8Array;
  trace: TraceV1;
  outputBytes: Uint8Array | null;
} {
  const loaded = loadCase(caseId);
  assert.ok(loaded.trace !== null, `${caseId} must parse as JSON`);
  return loaded as {
    traceBytes: Uint8Array;
    trace: TraceV1;
    outputBytes: Uint8Array | null;
  };
}

function auditCase(caseId: string): AuditReport {
  const { traceBytes, outputBytes } = loadCase(caseId);
  return auditBundle(traceBytes, outputBytes);
}

/** Finding codes, sorted, for compact assertions. */
function codes(findings: ReportFinding[]): string[] {
  return findings.map((f) => f.code).sort();
}

function conditionStatus(
  report: AuditReport,
  conditionId: string,
): string {
  const found = report.proofConditions.find(
    (c) => c.conditionId === conditionId,
  );
  assert.ok(found, `condition ${conditionId} missing`);
  return found.status;
}

function nonPassConditions(report: AuditReport): string[] {
  return report.proofConditions
    .filter((c) => c.status !== "PASS")
    .map((c) => `${c.conditionId}:${c.status}`);
}

/** SHA-256 hex via node:crypto — independent of src/core/hash.ts. */
function nodeSha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

test("all 27 fixed cases yield their manifest verdict", () => {
  for (const c of MANIFEST.cases) {
    const report = auditCase(c.id);
    assert.equal(
      report.verdict,
      c.expectedVerdict,
      `${c.id}: expected ${c.expectedVerdict}, got ${report.verdict}`,
    );
  }
});

test("clean cases are COMPLETE with all 11 premises PASS", () => {
  for (const caseId of [
    "clean-3-records",
    "clean-empty-page",
    "clean-sha256-keys",
  ]) {
    const report = auditCase(caseId);
    assert.equal(report.verdict, "COMPLETE", caseId);
    assert.deepEqual(report.findings, [], `${caseId} findings`);
    assert.deepEqual(
      report.proofConditions.map((c) => c.conditionId),
      CONDITION_IDS,
      `${caseId} condition order`,
    );
    assert.ok(
      report.proofConditions.every((c) => c.status === "PASS"),
      `${caseId} non-PASS: ${nonPassConditions(report).join(",")}`,
    );
    assert.deepEqual(report.limitations, [], `${caseId} limitations`);
    assert.equal(report.assumptions.length, 1, `${caseId} assumptions`);
    assert.match(
      report.assumptions[0],
      /条件性结论/,
      `${caseId} assumption text`,
    );
  }
});

test("clean-3-records report carries verified counts and hashes", () => {
  const { traceBytes, outputBytes, trace } = loadValidCase("clean-3-records");
  assert.ok(outputBytes !== null);
  const report = auditBundle(traceBytes, outputBytes);
  assert.equal(report.schema, "pageintegrity.report/v1");
  assert.equal(report.schemaVersion, "pageintegrity.trace/v1");
  assert.equal(report.runId, trace.run.id);
  assert.equal(report.scopeSha256, trace.scope.sha256 ?? null);
  assert.deepEqual(report.counts, {
    pageCount: 2,
    pageRecordCount: 3,
    uniqueKeyCount: 3,
    duplicateKeyCount: 0,
    outputRecordCount: 3,
    expectedTotal: 3,
  });
  assert.equal(
    report.artifactHashes.traceSha256,
    nodeSha256Hex(traceBytes),
    "trace hash is the raw-bytes SHA-256",
  );
  assert.equal(report.artifactHashes.traceSha256Kind, "bytes");
  assert.equal(
    report.artifactHashes.outputSha256,
    nodeSha256Hex(outputBytes),
    "output hash is the raw-bytes SHA-256",
  );
  assert.equal(
    report.artifactHashes.outputSha256Claimed,
    trace.output.sha256,
  );
});

test("each fault family F01–F12 yields INCOMPLETE with its finding codes", () => {
  const expected: Record<string, string[]> = {
    "F01-duplicate-key-same-page": [
      "COUNT_MISMATCH",
      "DUPLICATE_KEY_SAME_PAGE",
    ],
    "F02-duplicate-key-cross-page": [
      "COUNT_MISMATCH",
      "DUPLICATE_KEY_CROSS_PAGE",
    ],
    "F03-duplicate-substitutes-missing": [
      "COUNT_MISMATCH",
      "DUPLICATE_KEY_CROSS_PAGE",
      "DUPLICATE_SUBSTITUTES_MISSING",
      "OUTPUT_MISSING_RECORD",
      "PAGE_OUTPUT_MULTIPLICITY_MISMATCH",
    ],
    "F04-return-cursor-cycle": [
      "CURSOR_CYCLE",
      "CURSOR_CYCLE",
      "CURSOR_CYCLE",
    ],
    "F05-cursor-mismatch": ["CURSOR_MISMATCH"],
    "F06-duplicate-page-digest": [
      "COUNT_MISMATCH",
      "DUPLICATE_KEY_CROSS_PAGE",
      "DUPLICATE_KEY_CROSS_PAGE",
      "DUPLICATE_PAGE",
    ],
    "F07-page-index-gap": ["PAGE_INDEX_GAP"],
    "F08-early-termination": ["EARLY_TERMINATION"],
    "F09-hasmore-without-cursor": ["HASMORE_WITHOUT_CURSOR"],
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
  };
  for (const [caseId, want] of Object.entries(expected)) {
    const report = auditCase(caseId);
    assert.equal(report.verdict, "INCOMPLETE", caseId);
    assert.deepEqual(codes(report.findings), want, `${caseId} codes`);
    assert.equal(report.assumptions.length, 0, `${caseId} assumptions`);
    assert.ok(
      report.proofConditions.some((c) => c.status === "FAIL"),
      `${caseId} has a FAIL condition`,
    );
  }
});

test("counter-evidence beats premise gaps (INCOMPLETE, not UNPROVABLE)", () => {
  // F03 has a premise gap nowhere, but F06's duplicate page also
  // breaks the chain while counts mismatch: findings decide.
  const report = auditCase("F06-duplicate-page-digest");
  assert.equal(report.verdict, "INCOMPLETE");
  assert.deepEqual(nonPassConditions(report), [
    "PAGE_CHAIN_CLOSED:FAIL",
    "COUNTS_MATCH_EXPECTED_TOTAL:FAIL",
  ]);
});

test("each proof-gap case is UNPROVABLE with 0 findings and its gap conditions", () => {
  const expected: Record<string, string[]> = {
    "proof-gap-expected-total-missing": [
      "SCOPE_BOUND:FAIL",
      "EXPECTED_TOTAL_BOUND_TO_SNAPSHOT:FAIL",
      "COUNTS_MATCH_EXPECTED_TOTAL:UNKNOWN",
    ],
    "proof-gap-snapshot-unknown": [
      "SCOPE_BOUND:FAIL",
      "SNAPSHOT_BOUND:FAIL",
      "EXPECTED_TOTAL_BOUND_TO_SNAPSHOT:FAIL",
    ],
    "proof-gap-key-missing": [
      "STABLE_UNIQUE_KEY:FAIL",
      "COUNTS_MATCH_EXPECTED_TOTAL:UNKNOWN",
      "OUTPUT_EQUALS_PAGE_MULTISET:UNKNOWN",
    ],
    "proof-gap-records-not-captured": [
      "RECORDS_FULLY_CAPTURED:FAIL",
      "COUNTS_MATCH_EXPECTED_TOTAL:UNKNOWN",
      "OUTPUT_EQUALS_PAGE_MULTISET:UNKNOWN",
    ],
    "proof-gap-output-not-provided": [
      "OUTPUT_EQUALS_PAGE_MULTISET:UNKNOWN",
      "OUTPUT_FILE_VERIFIED:UNKNOWN",
    ],
    "proof-gap-user-asserted-total": [
      "EXPECTED_TOTAL_BOUND_TO_SNAPSHOT:FAIL",
      "COUNTS_MATCH_EXPECTED_TOTAL:UNKNOWN",
    ],
    "proof-gap-scope-omitted": [
      "SCOPE_BOUND:FAIL",
      "EXPECTED_TOTAL_BOUND_TO_SNAPSHOT:FAIL",
    ],
  };
  for (const [caseId, want] of Object.entries(expected)) {
    const report = auditCase(caseId);
    assert.equal(report.verdict, "UNPROVABLE", caseId);
    assert.deepEqual(report.findings, [], `${caseId} findings`);
    assert.deepEqual(nonPassConditions(report), want, `${caseId} gaps`);
    assert.equal(report.assumptions.length, 0, `${caseId} assumptions`);
  }
});

test("scope omitted caps the verdict at UNPROVABLE (decision 10)", () => {
  const report = auditCase("proof-gap-scope-omitted");
  assert.equal(report.verdict, "UNPROVABLE");
  assert.equal(conditionStatus(report, "SCOPE_BOUND"), "FAIL");
  assert.equal(
    conditionStatus(report, "EXPECTED_TOTAL_BOUND_TO_SNAPSHOT"),
    "FAIL",
  );
  // The multiset itself compared fine — the gap is a verdict-layer
  // premise (TRACE_CONTRACT §8 decision 10), not a multiset finding.
  assert.equal(conditionStatus(report, "COUNTS_MATCH_EXPECTED_TOTAL"), "PASS");
  assert.deepEqual(report.findings, []);
});

test("invalid-input cases yield INVALID_INPUT, never a verdict", () => {
  const expected: Record<string, string[]> = {
    "invalid-input-credential-cursor": [
      "CURSOR_CREDENTIAL",
      "CURSOR_CREDENTIAL",
    ],
    "invalid-input-duplicate-property": ["DUPLICATE_PROPERTY"],
    "invalid-input-malformed-json": ["PARSE_ERROR"],
    "invalid-input-protocol-relative-cursor": [
      "CURSOR_CREDENTIAL",
      "CURSOR_CREDENTIAL",
    ],
    "invalid-input-scope-sha256-null": ["SCHEMA_VIOLATION"],
  };
  for (const [caseId, want] of Object.entries(expected)) {
    const { traceBytes } = loadCase(caseId);
    const report = auditBundle(traceBytes, null);
    assert.equal(report.verdict, "INVALID_INPUT", caseId);
    assert.deepEqual(codes(report.findings), want, `${caseId} codes`);
    assert.equal(report.runId, null, `${caseId} runId`);
    assert.deepEqual(report.proofConditions, [], `${caseId} conditions`);
    assert.deepEqual(
      report.counts,
      {
        pageCount: null,
        pageRecordCount: null,
        uniqueKeyCount: null,
        duplicateKeyCount: null,
        outputRecordCount: null,
        expectedTotal: null,
      },
      `${caseId} counts`,
    );
    assert.equal(
      report.artifactHashes.traceSha256,
      nodeSha256Hex(traceBytes),
      `${caseId} trace hash`,
    );
    assert.deepEqual(report.limitations, [
      "the trace failed validation; no verdict can be derived",
    ]);
  }
});

test("declared output file with no bytes is INCOMPLETE (OUTPUT_MISSING)", () => {
  const { traceBytes } = loadCase("clean-3-records");
  const report = auditBundle(traceBytes, null);
  assert.equal(report.verdict, "INCOMPLETE");
  assert.deepEqual(codes(report.findings), ["OUTPUT_MISSING"]);
  assert.equal(conditionStatus(report, "OUTPUT_FILE_VERIFIED"), "FAIL");
  assert.equal(report.counts.outputRecordCount, null);
});

test("missing output digest/count claims cap at UNPROVABLE (Oracle I8)", () => {
  const { trace, outputBytes } = loadValidCase("clean-3-records");
  const noSha = JSON.parse(JSON.stringify(trace)) as TraceV1;
  noSha.output.sha256 = null;
  const reportSha = auditBundle(
    new TextEncoder().encode(JSON.stringify(noSha)),
    outputBytes,
  );
  assert.equal(reportSha.verdict, "UNPROVABLE");
  assert.deepEqual(reportSha.findings, []);
  assert.equal(conditionStatus(reportSha, "OUTPUT_FILE_VERIFIED"), "FAIL");

  const noCount = JSON.parse(JSON.stringify(trace)) as TraceV1;
  noCount.output.recordCount = null;
  const reportCount = auditBundle(
    new TextEncoder().encode(JSON.stringify(noCount)),
    outputBytes,
  );
  assert.equal(reportCount.verdict, "UNPROVABLE");
  assert.deepEqual(reportCount.findings, []);
  assert.equal(conditionStatus(reportCount, "OUTPUT_FILE_VERIFIED"), "FAIL");
});

test("MANUAL capture mode caps at UNPROVABLE", () => {
  const { trace, outputBytes } = loadValidCase("clean-3-records");
  const manual = JSON.parse(JSON.stringify(trace)) as TraceV1;
  manual.capture.mode = "MANUAL";
  const report = auditBundle(
    new TextEncoder().encode(JSON.stringify(manual)),
    outputBytes,
  );
  assert.equal(report.verdict, "UNPROVABLE");
  assert.deepEqual(report.findings, []);
  assert.equal(conditionStatus(report, "CAPTURE_INSTRUMENTED"), "FAIL");
});

test("test_no_integrity_oracle_never_complete", () => {
  const { trace, outputBytes } = loadValidCase("clean-3-records");
  assert.equal(
    auditBundle(
      new TextEncoder().encode(JSON.stringify(trace)),
      outputBytes,
    ).verdict,
    "COMPLETE",
    "baseline must be COMPLETE before removing premises",
  );
  const variants: Array<{
    name: string;
    mutate: (t: TraceV1) => void;
  }> = [
    {
      name: "expectedTotal.value removed",
      mutate: (t) => {
        t.expectedTotal.value = null;
      },
    },
    {
      name: "snapshot.id removed",
      mutate: (t) => {
        t.snapshot.id = null;
      },
    },
    {
      name: "snapshot.kind UNKNOWN",
      mutate: (t) => {
        t.snapshot.kind = "UNKNOWN";
      },
    },
    {
      name: "key.path removed",
      mutate: (t) => {
        t.key.path = null;
      },
    },
    {
      name: "key.uniqueWithinSnapshot false",
      mutate: (t) => {
        t.key.uniqueWithinSnapshot = false;
      },
    },
    {
      name: "a page not fully captured",
      mutate: (t) => {
        t.pages[0].recordsCaptured = false;
        t.pages[0].pageSha256 = null;
      },
    },
  ];
  for (const variant of variants) {
    const copy = JSON.parse(JSON.stringify(trace)) as TraceV1;
    variant.mutate(copy);
    const report = auditBundle(
      new TextEncoder().encode(JSON.stringify(copy)),
      outputBytes,
    );
    assert.notEqual(
      report.verdict,
      "COMPLETE",
      `fail-closed variant must never be COMPLETE: ${variant.name}`,
    );
    assert.ok(
      report.verdict === "UNPROVABLE" || report.verdict === "INVALID_INPUT",
      `${variant.name}: got ${report.verdict}`,
    );
  }
});

test("deriveVerdict priority: one finding beats all-PASS premises", () => {
  const { trace, outputBytes } = loadValidCase("clean-3-records");
  const chain = analyzePageChain(trace);
  const multiset = analyzeKeyMultiset(trace);
  const output = auditOutput(trace, outputBytes);
  assert.deepEqual(chain, []);
  assert.deepEqual(multiset.findings, []);
  assert.deepEqual(output.findings, []);
  const inputs = {
    keyUsable: multiset.keyUsable,
    allCaptured: multiset.allCaptured,
    totalAuthoritative: multiset.totalAuthoritative,
    countsCompared: multiset.countsCompared,
    outputProvided: output.provided,
    outputBytesPresent: output.bytesPresent,
    outputMultisetCompared: output.multisetCompared,
  };
  const clean = deriveVerdict(trace, [], inputs);
  assert.equal(clean.verdict, "COMPLETE");
  const synthetic: ReportFinding = {
    code: "COUNT_MISMATCH",
    severity: "BLOCKING",
    pageIndex: null,
    keyFingerprint: "",
    fieldPath: "/expectedTotal/value",
    expected: "3",
    actual: "2",
    family: "",
    message: "synthetic counter-evidence",
  };
  const withFinding = deriveVerdict(trace, [synthetic], inputs);
  assert.equal(withFinding.verdict, "INCOMPLETE");
  const countsCondition = withFinding.proofConditions.find(
    (c) => c.conditionId === "COUNTS_MATCH_EXPECTED_TOTAL",
  );
  assert.ok(countsCondition);
  assert.equal(countsCondition.status, "FAIL");
});

test("INPUT_LIMIT_EXCEEDED mapping is recorded in every report", () => {
  const report = auditCase("clean-3-records");
  assert.equal(
    report.limitCodeMapping.literal,
    "INPUT_LIMIT_EXCEEDED",
  );
  assert.deepEqual(Object.keys(report.limitCodeMapping.specific).sort(), [
    "OUTPUT_TOO_LARGE",
    "RECORD_TOO_LARGE",
    "TOTAL_RECORDS_EXCEEDED",
  ]);
  assert.ok(
    report.knownDivergences.some(
      (d) => d.id === "ORACLE-NON-ASCII-KEY-PATH",
    ),
    "knownDivergences carries the T007 O1 entry",
  );
});

test("over-limit output record is INVALID_INPUT with the literal code named", () => {
  const { traceBytes } = loadCase("clean-3-records");
  // Three 400 KiB fields: no single string exceeds the 1 MiB parse
  // limit, but the canonical record exceeds 1 MiB (RECORD_TOO_LARGE).
  const big = {
    id: "id-001",
    value: 10,
    a: "x".repeat(400_000),
    b: "y".repeat(400_000),
    c: "z".repeat(400_000),
  };
  const outputBytes = new TextEncoder().encode(
    `${canonicalizeJson(big)}\n`,
  );
  const report = auditBundle(traceBytes, outputBytes);
  assert.equal(report.verdict, "INVALID_INPUT");
  assert.deepEqual(codes(report.findings), ["RECORD_TOO_LARGE"]);
  assert.match(report.findings[0].message, /\[INPUT_LIMIT_EXCEEDED\]/);
});

test("over-limit record total is INVALID_INPUT with the literal code named", () => {
  const { trace } = loadValidCase("clean-3-records");
  const over = JSON.parse(JSON.stringify(trace)) as TraceV1;
  const perPage = 50_001;
  const makeRecords = (start: number) =>
    Array.from({ length: perPage }, (_, i) => ({
      key: `id-${start + i}`,
      rowSha256: "0".repeat(64),
    }));
  over.pages = [0, 1].map((p) => ({
    index: p,
    requestCursor:
      p === 0 ? null : { encoding: "PLAIN", value: "offset:50001" },
    returnCursor:
      p === 0 ? { encoding: "PLAIN", value: "offset:50001" } : null,
    hasMore: p === 0,
    recordsCaptured: true,
    records: makeRecords(p * perPage),
    pageSha256: "",
  }));
  for (const page of over.pages) {
    page.pageSha256 = computePageSha256(page);
  }
  over.expectedTotal.value = 100_002;
  const report = auditBundle(
    new TextEncoder().encode(JSON.stringify(over)),
    null,
  );
  assert.equal(report.verdict, "INVALID_INPUT");
  assert.deepEqual(codes(report.findings), ["TOTAL_RECORDS_EXCEEDED"]);
  assert.match(report.findings[0].message, /\[INPUT_LIMIT_EXCEEDED\]/);
});

test("auditBundle is deterministic; generatedAt only when supplied", () => {
  const { traceBytes, outputBytes } = loadCase("clean-3-records");
  const first = auditBundle(traceBytes, outputBytes);
  const second = auditBundle(traceBytes, outputBytes);
  assert.deepEqual(first, second);
  assert.equal(first.generatedAt, undefined);
  const stamped = auditBundle(traceBytes, outputBytes, {
    generatedAt: "2026-11-27T00:00:00Z",
  });
  assert.equal(stamped.generatedAt, "2026-11-27T00:00:00Z");
  assert.equal(stamped.verdict, first.verdict);
});

test("rendered numbers are JSON integers, not floats", () => {
  const report = auditCase("F07-page-index-gap");
  assert.equal(report.verdict, "INCOMPLETE");
  const gap = report.findings.find((f) => f.code === "PAGE_INDEX_GAP");
  assert.ok(gap);
  assert.equal(gap.expected, "1");
  assert.equal(gap.actual, "2");
  assert.ok(!gap.expected.includes(".0") && !gap.actual.includes(".0"));
  assert.equal(typeof report.counts.pageRecordCount, "number");
});

test("verdict exit codes match PROJECT_BOOK §9.3", () => {
  assert.equal(verdictExitCode("COMPLETE"), 0);
  assert.equal(verdictExitCode("INCOMPLETE"), 1);
  assert.equal(verdictExitCode("UNPROVABLE"), 2);
  assert.equal(verdictExitCode("INVALID_INPUT"), 3);
});

test("non-ASCII key path: TS is fail-closed where the Oracle is not (T007 O1)", () => {
  // Build a minimal valid bundle whose key.path uses an Arabic-Indic
  // digit array index. The Oracle resolves it (str.isdigit() +
  // int()) and reports COMPLETE; the TS side (RFC 6901, ASCII digits
  // only) cannot resolve the key and reports INCOMPLETE. This is a
  // KNOWN divergence, recorded in the report — parity is NOT claimed
  // for non-ASCII key paths.
  const base = loadValidCase("clean-3-records").trace;
  const record = { items: ["x", "y"] };
  const digest = rowSha256(record);
  const trace = JSON.parse(JSON.stringify(base)) as TraceV1;
  trace.key.path = "/items/١";
  trace.key.type = "STRING";
  trace.expectedTotal.value = 1;
  trace.pages = [
    {
      index: 0,
      requestCursor: null,
      returnCursor: null,
      hasMore: false,
      recordsCaptured: true,
      records: [{ key: "y", rowSha256: digest }],
      pageSha256: "",
    },
  ];
  trace.pages[0].pageSha256 = computePageSha256(trace.pages[0]);
  const traceBytes = new TextEncoder().encode(JSON.stringify(trace));
  assert.equal(validateTraceText(new TextDecoder().decode(traceBytes)).valid, true);
  const outputBytes = new TextEncoder().encode(
    `${canonicalizeJson(record)}\n`,
  );
  trace.output.sha256 = sha256Hex(outputBytes);
  trace.output.recordCount = 1;
  const finalTraceBytes = new TextEncoder().encode(JSON.stringify(trace));
  const tsReport = auditBundle(finalTraceBytes, outputBytes);
  assert.equal(tsReport.verdict, "INCOMPLETE");
  assert.ok(
    tsReport.findings.some((f) => f.code === "OUTPUT_RECORD_KEY_MISSING"),
    "TS reports the unresolvable key",
  );
  assert.ok(
    tsReport.knownDivergences.some(
      (d) => d.id === "ORACLE-NON-ASCII-KEY-PATH",
    ),
  );

  // The Oracle on the identical bundle: run its CLI from a temp dir.
  const dir = mkdtempSync(join(tmpdir(), "t008-nonascii-"));
  try {
    writeFileSync(join(dir, "trace.json"), finalTraceBytes);
    writeFileSync(join(dir, "output.jsonl"), outputBytes);
    const oracle = spawnSync(
      "python3",
      [
        "-m",
        "pageintegrity_oracle",
        "audit",
        "--trace",
        join(dir, "trace.json"),
        "--output",
        join(dir, "output.jsonl"),
        "--no-generated-at",
      ],
      {
        cwd: join(
          fileURLToPath(new URL(".", import.meta.url)),
          "..",
          "..",
          "oracle",
          "python",
        ),
        encoding: "utf8",
      },
    );
    assert.equal(oracle.status, 0, `Oracle CLI rc=${oracle.status}: ${oracle.stderr}`);
    const oracleReport = JSON.parse(oracle.stdout) as {
      verdict: string;
    };
    assert.equal(
      oracleReport.verdict,
      "COMPLETE",
      "the Oracle resolves the non-ASCII index and reports COMPLETE — the documented divergence",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
