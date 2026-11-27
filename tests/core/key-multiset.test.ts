/**
 * Tests for src/core/key-multiset.ts (P034-T006, PROJECT_BOOK §0.5, §8.2, §12.1).
 *
 * Ground truth: the T003 fixed fixtures in fixtures/s0/fixed/ (each fault
 * family F01–F03 has one fixed case; the clean and proof-gap cases have
 * clean multisets) and the Oracle's own multiset findings for those cases
 * (oracle/python/pageintegrity_oracle/multiset.py; the live cross-check
 * is scripts/check-key-multiset-parity.mjs, which re-runs the Oracle and
 * compares finding multisets + counts case by case).
 *
 * The count formulas (pageRecordCount, uniqueKeyCount,
 * duplicateKeyCount) are INDEPENDENTLY recomputed in these tests from the
 * raw trace JSON with separate code — the tests never assert the
 * analyzer's counts against themselves.
 *
 * Run with: pnpm test:core -- key-multiset
 * (also via `node --test tests/core/key-multiset.test.ts`).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  analyzeKeyMultiset,
  type KeyFinding,
  type KeyMultisetResult,
} from "../../src/core/key-multiset.ts";
import { computePageSha256, sha256Hex } from "../../src/core/hash.ts";
import { validateTraceText } from "../../src/contract/validator.ts";
import type { TraceV1, TracePage } from "../../src/contract/trace-v1.ts";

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

function loadCase(caseId: string): { text: string; trace: TraceV1 } {
  const text = readFileSync(join(FIXED_DIR, caseId, "trace.json"), "utf8");
  return { text, trace: JSON.parse(text) as TraceV1 };
}

/** Semantic signature of a finding (parity granularity vs the Oracle). */
function sig(f: KeyFinding): string {
  return `${f.code}|${f.pageIndex}|${f.fieldPath}|${f.family}|${f.keyFingerprint}`;
}

function sigs(findings: KeyFinding[]): string[] {
  return findings.map(sig).sort();
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** A page with a recomputed digest, for synthetic traces. */
function pageWithDigest(page: TracePage): TracePage {
  return { ...page, pageSha256: computePageSha256(page) };
}

function row(key: string): { key: string; rowSha256: string } {
  // The analyzer never recomputes rowSha256 (T002/T007 own digests);
  // a fixed lowercase hex placeholder keeps synthetic traces shaped
  // like real ones. Page digests ARE recomputed (see pageWithDigest)
  // so synthetic traces stay validator-valid.
  return {
    key,
    rowSha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  };
}

/**
 * Independent recomputation of the §8.2 counts from the raw trace.
 * Written separately from the analyzer: plain loops, a Set for
 * distinct keys, no shared code with src/core/key-multiset.ts.
 * Mirrors the spec rules the analyzer implements (captured pages only
 * for the multiset; all pages for pageRecordCount; key unusable when
 * path/type is null or uniqueWithinSnapshot is false).
 */
function recomputeCounts(trace: TraceV1): {
  pageRecordCount: number;
  uniqueKeyCount: number | null;
  duplicateKeyCount: number | null;
  capturedRecordCount: number;
} {
  let pageRecordCount = 0;
  for (const page of trace.pages) {
    pageRecordCount += page.records.length;
  }
  const keyUsable =
    trace.key.path !== null &&
    trace.key.type !== null &&
    trace.key.uniqueWithinSnapshot === true;
  if (!keyUsable) {
    return {
      pageRecordCount,
      uniqueKeyCount: null,
      duplicateKeyCount: null,
      capturedRecordCount: 0,
    };
  }
  const seen = new Set<string>();
  let capturedRecordCount = 0;
  for (const page of trace.pages) {
    if (page.recordsCaptured !== true) {
      continue;
    }
    for (const record of page.records) {
      capturedRecordCount += 1;
      // Identity scoped by the declared key type, as in the analyzer:
      // INTEGER "1" and STRING "1" must never be confused.
      seen.add(`${trace.key.type}\n${record.key}`);
    }
  }
  const uniqueKeyCount = seen.size;
  return {
    pageRecordCount,
    uniqueKeyCount,
    duplicateKeyCount: capturedRecordCount - uniqueKeyCount,
    capturedRecordCount,
  };
}

// ---------------------------------------------------------------------------
// F01–F03: one fixed case per family, each fault actually detected.
// ---------------------------------------------------------------------------

test("F01: same-page duplicate key is detected (page 0, id-002)", () => {
  const { trace } = loadCase("F01-duplicate-key-same-page");
  const result = analyzeKeyMultiset(trace);
  // Page 0 carries id-002 twice; page 1 carries id-003 once.
  // N=4, U=3, D=1, value=4: the duplicate finding plus the
  // COUNT_MISMATCH consequence (U=3 != value=4); N==value, so no
  // N-mismatch.
  assert.deepEqual(sigs(result.findings), [
    `COUNT_MISMATCH|null|/expectedTotal/value||`,
    `DUPLICATE_KEY_SAME_PAGE|0|/pages/0/records|F01|${sha256Hex("id-002")}`,
  ]);
  assert.deepEqual(result.counts, {
    pageRecordCount: 4,
    uniqueKeyCount: 3,
    duplicateKeyCount: 1,
  });
  assert.equal(result.keyUsable, true);
  assert.equal(result.allCaptured, true);
  assert.equal(result.totalAuthoritative, true);
  assert.equal(result.countsCompared, true);
  for (const f of result.findings) {
    assert.equal(f.severity, "BLOCKING");
  }
  const dup = result.findings.find((f) => f.code === "DUPLICATE_KEY_SAME_PAGE");
  assert.equal(dup?.message, "key occurs 2 times on page 0");
});

test("F02: cross-page duplicate key is detected (page 1, id-002)", () => {
  const { trace } = loadCase("F02-duplicate-key-cross-page");
  const result = analyzeKeyMultiset(trace);
  // id-002 on pages 0 and 1. N=4, U=3, D=1, value=4.
  assert.deepEqual(sigs(result.findings), [
    `COUNT_MISMATCH|null|/expectedTotal/value||`,
    `DUPLICATE_KEY_CROSS_PAGE|1|/pages/1/records|F02|${sha256Hex("id-002")}`,
  ]);
  assert.deepEqual(result.counts, {
    pageRecordCount: 4,
    uniqueKeyCount: 3,
    duplicateKeyCount: 1,
  });
  const dup = result.findings.find((f) => f.code === "DUPLICATE_KEY_CROSS_PAGE");
  assert.equal(dup?.message, "key occurs 2 times across pages [0, 1]");
});

test("F03: duplicate substitutes for a missing record (§12.1)", () => {
  const { trace } = loadCase("F03-duplicate-substitutes-missing");
  const result = analyzeKeyMultiset(trace);
  // 6 rows, id-003 twice, unique keys 5 == expectedTotal 5, but
  // N=6 != 5. The matching unique total must NOT hide the duplicate.
  assert.deepEqual(sigs(result.findings), [
    `COUNT_MISMATCH|null|/expectedTotal/value||`,
    `DUPLICATE_KEY_CROSS_PAGE|1|/pages/1/records|F02|${sha256Hex("id-003")}`,
    `DUPLICATE_SUBSTITUTES_MISSING|null|/expectedTotal/value|F03|`,
  ]);
  assert.deepEqual(result.counts, {
    pageRecordCount: 6,
    uniqueKeyCount: 5,
    duplicateKeyCount: 1,
  });
  // The trap, stated explicitly: the unique count EQUALS the expected
  // total, yet the case is INCOMPLETE evidence (3 findings).
  assert.equal(result.counts.uniqueKeyCount, trace.expectedTotal.value);
  const f03 = result.findings.find((f) => f.code === "DUPLICATE_SUBSTITUTES_MISSING");
  assert.equal(f03?.expected, "page rows == unique keys == 5");
  assert.equal(f03?.actual, "page rows 6, unique keys 5");
  // Only the N-mismatch fires (U == value); there is exactly one
  // COUNT_MISMATCH, for the page row count.
  assert.equal(
    result.findings.filter((f) => f.code === "COUNT_MISMATCH").length,
    1,
  );
  assert.match(
    result.findings.find((f) => f.code === "COUNT_MISMATCH")?.message ?? "",
    /page record count 6 != expected total 5/,
  );
});

// ---------------------------------------------------------------------------
// Clean cases: no findings, counts match the authoritative total.
// ---------------------------------------------------------------------------

test("clean cases: no multiset findings; N == U == expectedTotal", () => {
  for (const caseId of ["clean-3-records", "clean-empty-page", "clean-sha256-keys"]) {
    const { trace } = loadCase(caseId);
    const result = analyzeKeyMultiset(trace);
    assert.deepEqual(result.findings, [], caseId);
    assert.equal(result.keyUsable, true, caseId);
    assert.equal(result.allCaptured, true, caseId);
    assert.equal(result.totalAuthoritative, true, caseId);
    assert.equal(result.countsCompared, true, caseId);
    assert.equal(
      result.counts.pageRecordCount,
      trace.expectedTotal.value,
      caseId,
    );
    assert.equal(
      result.counts.uniqueKeyCount,
      trace.expectedTotal.value,
      caseId,
    );
    assert.equal(result.counts.duplicateKeyCount, 0, caseId);
  }
  // clean-empty-page: the empty last page contributes 0 records.
  const empty = analyzeKeyMultiset(loadCase("clean-empty-page").trace);
  assert.deepEqual(empty.counts, {
    pageRecordCount: 2,
    uniqueKeyCount: 2,
    duplicateKeyCount: 0,
  });
  // clean-sha256-keys: SHA256-encoded UUID keys are distinct strings.
  const sha = analyzeKeyMultiset(loadCase("clean-sha256-keys").trace);
  assert.deepEqual(sha.counts, {
    pageRecordCount: 2,
    uniqueKeyCount: 2,
    duplicateKeyCount: 0,
  });
});

// ---------------------------------------------------------------------------
// Proof-gap cases: no multiset findings; premises suspended, not passed.
// ---------------------------------------------------------------------------

test("proof-gap cases: no multiset findings; suspension flags honest", () => {
  const gaps: Record<string, (r: KeyMultisetResult) => void> = {
    "proof-gap-expected-total-missing": (r) => {
      assert.equal(r.totalAuthoritative, false);
      assert.equal(r.countsCompared, false);
      assert.deepEqual(r.counts, {
        pageRecordCount: 3,
        uniqueKeyCount: 3,
        duplicateKeyCount: 0,
      });
    },
    "proof-gap-snapshot-unknown": (r) => {
      // snapshot.id null / scopeSha256 null: missing sides are premise
      // gaps, never SCOPE_MISMATCH / SNAPSHOT_MISMATCH findings.
      assert.equal(r.countsCompared, true);
    },
    "proof-gap-key-missing": (r) => {
      // No stable unique key: duplicate detection is suspended.
      assert.equal(r.keyUsable, false);
      assert.equal(r.counts.uniqueKeyCount, null);
      assert.equal(r.counts.duplicateKeyCount, null);
      assert.equal(r.counts.pageRecordCount, 3);
      assert.equal(r.countsCompared, false);
    },
    "proof-gap-records-not-captured": (r) => {
      // The uncaptured page is a gap, not counter-evidence: no count
      // comparison runs, and its (empty) list does not enter M_pages.
      assert.equal(r.allCaptured, false);
      assert.equal(r.countsCompared, false);
      assert.deepEqual(r.counts, {
        pageRecordCount: 2,
        uniqueKeyCount: 2,
        duplicateKeyCount: 0,
      });
    },
    "proof-gap-output-not-provided": (r) => {
      assert.equal(r.countsCompared, true);
    },
    "proof-gap-user-asserted-total": (r) => {
      // USER_ASSERTED total is not authoritative: counts are computed
      // (the multiset itself is clean) but never compared.
      assert.equal(r.totalAuthoritative, false);
      assert.equal(r.countsCompared, false);
      assert.deepEqual(r.counts, {
        pageRecordCount: 3,
        uniqueKeyCount: 3,
        duplicateKeyCount: 0,
      });
    },
    "proof-gap-scope-omitted": (r) => {
      // scope.sha256 omitted: no SCOPE_MISMATCH (missing side is a
      // gap), but the count comparison still runs — N == U == value.
      assert.equal(r.countsCompared, true);
      assert.deepEqual(r.counts, {
        pageRecordCount: 3,
        uniqueKeyCount: 3,
        duplicateKeyCount: 0,
      });
    },
  };
  for (const [caseId, check] of Object.entries(gaps)) {
    const { trace } = loadCase(caseId);
    const result = analyzeKeyMultiset(trace);
    assert.deepEqual(result.findings, [], caseId);
    check(result);
  }
});

// ---------------------------------------------------------------------------
// Independent count recomputation (§8.2 formulas, separate code).
// ---------------------------------------------------------------------------

test("counts are independently recomputed for all 22 non-invalid fixed cases", () => {
  for (const caseId of FIXED_CASES) {
    const { trace } = loadCase(caseId);
    const result = analyzeKeyMultiset(trace);
    const recomputed = recomputeCounts(trace);
    assert.deepEqual(
      result.counts,
      {
        pageRecordCount: recomputed.pageRecordCount,
        uniqueKeyCount: recomputed.uniqueKeyCount,
        duplicateKeyCount: recomputed.duplicateKeyCount,
      },
      caseId,
    );
    // The captured-row count the comparisons use is also recomputed.
    if (result.keyUsable) {
      assert.equal(
        recomputed.capturedRecordCount - (recomputed.uniqueKeyCount ?? 0),
        recomputed.duplicateKeyCount,
        caseId,
      );
    }
  }
});

// ---------------------------------------------------------------------------
// COUNT_MISMATCH shapes (synthetic, from the clean-3-records trace).
// ---------------------------------------------------------------------------

function syntheticBase(): TraceV1 {
  const { trace } = loadCase("clean-3-records");
  return clone(trace);
}

test("COUNT_MISMATCH: N != value and U != value fire two findings (D=0)", () => {
  const trace = syntheticBase();
  // Drop id-003: 2 unique records, value stays 3, no duplicates.
  trace.pages[1] = pageWithDigest({ ...trace.pages[1], records: [] });
  const result = analyzeKeyMultiset(trace);
  assert.deepEqual(sigs(result.findings), [
    "COUNT_MISMATCH|null|/expectedTotal/value||",
    "COUNT_MISMATCH|null|/expectedTotal/value||",
  ]);
  assert.deepEqual(result.counts, {
    pageRecordCount: 2,
    uniqueKeyCount: 2,
    duplicateKeyCount: 0,
  });
  const messages = result.findings.map((f) => f.message).sort();
  assert.deepEqual(messages, [
    "page record count 2 != expected total 3",
    "unique key count 2 != expected total 3",
  ]);
});

test("COUNT_MISMATCH: D>0 with U != value and N == value fires only the U finding", () => {
  const trace = syntheticBase();
  // Page 0: id-001 twice (duplicate); page 1: id-002 once.
  // N=3 == value, U=2 != value, D=1. No F03 (U != value).
  trace.pages[0] = pageWithDigest({
    ...trace.pages[0],
    records: [row("id-001"), row("id-001")],
  });
  trace.pages[1] = pageWithDigest({
    ...trace.pages[1],
    records: [row("id-002")],
  });
  const result = analyzeKeyMultiset(trace);
  assert.deepEqual(sigs(result.findings), [
    "COUNT_MISMATCH|null|/expectedTotal/value||",
    `DUPLICATE_KEY_SAME_PAGE|0|/pages/0/records|F01|${sha256Hex("id-001")}`,
  ]);
  assert.deepEqual(result.counts, {
    pageRecordCount: 3,
    uniqueKeyCount: 2,
    duplicateKeyCount: 1,
  });
  assert.equal(
    result.findings.some((f) => f.code === "DUPLICATE_SUBSTITUTES_MISSING"),
    false,
  );
});

test("no COUNT_MISMATCH when the total is not authoritative", () => {
  const trace = syntheticBase();
  trace.pages[1] = pageWithDigest({ ...trace.pages[1], records: [] });
  trace.expectedTotal = { ...trace.expectedTotal, basis: "USER_ASSERTED" };
  const result = analyzeKeyMultiset(trace);
  assert.deepEqual(result.findings, []);
  assert.equal(result.countsCompared, false);
});

// ---------------------------------------------------------------------------
// Scope / snapshot binding (synthetic).
// ---------------------------------------------------------------------------

test("SCOPE_MISMATCH: present-but-unequal fingerprints contradict", () => {
  const trace = syntheticBase();
  const other =
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  trace.snapshot = { ...trace.snapshot, scopeSha256: other };
  const result = analyzeKeyMultiset(trace);
  // Two pairs involve snapshot.scopeSha256: (scope, snapshot) and
  // (snapshot, total). (scope, total) still agree.
  assert.deepEqual(sigs(result.findings), [
    "SCOPE_MISMATCH|null|/expectedTotal/scopeSha256||",
    "SCOPE_MISMATCH|null|/snapshot/scopeSha256||",
  ]);
  const byPath = new Map(result.findings.map((f) => [f.fieldPath, f]));
  assert.match(
    byPath.get("/snapshot/scopeSha256")?.message ?? "",
    /does not equal scope\.sha256/,
  );
  assert.match(
    byPath.get("/expectedTotal/scopeSha256")?.message ?? "",
    /does not equal snapshot\.scopeSha256/,
  );
});

test("SNAPSHOT_MISMATCH: expectedTotal.snapshotId != snapshot.id", () => {
  const trace = syntheticBase();
  trace.expectedTotal = {
    ...trace.expectedTotal,
    snapshotId: "some-other-snapshot",
  };
  const result = analyzeKeyMultiset(trace);
  assert.deepEqual(sigs(result.findings), [
    "SNAPSHOT_MISMATCH|null|/expectedTotal/snapshotId||",
  ]);
  assert.equal(
    result.findings[0].expected,
    `equal to snapshot.id ${trace.snapshot.id}`,
  );
  assert.equal(result.findings[0].actual, "some-other-snapshot");
});

test("missing fingerprint sides are premise gaps, not mismatches", () => {
  const trace = syntheticBase();
  // scope.sha256 omitted (TRACE_CONTRACT §8 decision 10) AND
  // snapshot.scopeSha256 null: every scope pair has a missing side.
  trace.scope = {};
  trace.snapshot = { ...trace.snapshot, scopeSha256: null };
  trace.expectedTotal = { ...trace.expectedTotal, scopeSha256: null };
  const result = analyzeKeyMultiset(trace);
  assert.deepEqual(result.findings, []);
});

// ---------------------------------------------------------------------------
// INTEGER vs STRING keys must never be confused.
// ---------------------------------------------------------------------------

test("INTEGER keys: canonical decimal strings count distinctly", () => {
  const trace = syntheticBase();
  trace.key = {
    ...trace.key,
    type: "INTEGER",
    path: "/id",
  };
  trace.pages[0] = pageWithDigest({
    ...trace.pages[0],
    records: [row("1"), row("2")],
  });
  trace.pages[1] = pageWithDigest({
    ...trace.pages[1],
    records: [row("10")],
  });
  const result = analyzeKeyMultiset(trace);
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.counts, {
    pageRecordCount: 3,
    uniqueKeyCount: 3,
    duplicateKeyCount: 0,
  });
});

test("STRING keys: '1', '01' and '1.0' are three distinct keys", () => {
  const trace = syntheticBase();
  trace.pages[0] = pageWithDigest({
    ...trace.pages[0],
    records: [row("1"), row("01")],
  });
  trace.pages[1] = pageWithDigest({
    ...trace.pages[1],
    records: [row("1.0")],
  });
  const result = analyzeKeyMultiset(trace);
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.counts, {
    pageRecordCount: 3,
    uniqueKeyCount: 3,
    duplicateKeyCount: 0,
  });
});

test("INTEGER key '01' is schema-invalid (canonical form enforced)", () => {
  // The frozen schema (TRACE_CONTRACT §8 decision 4) requires INTEGER
  // keys to match ^(0|-?[1-9][0-9]*)$; "01" can therefore never reach
  // this analyzer as an INTEGER key — the "1" vs "01" confusion the
  // card forbids is structurally impossible in a valid trace.
  const trace = syntheticBase();
  trace.key = { ...trace.key, type: "INTEGER" };
  trace.pages[0] = pageWithDigest({
    ...trace.pages[0],
    records: [row("01"), row("2")],
  });
  const validation = validateTraceText(JSON.stringify(trace));
  assert.equal(validation.valid, false);
  assert.equal(
    validation.errors.some((e) => e.code === "SCHEMA_VIOLATION"),
    true,
  );
});

test("INTEGER duplicate '1' is detected as F01, like any duplicate", () => {
  const trace = syntheticBase();
  trace.key = { ...trace.key, type: "INTEGER" };
  trace.pages[0] = pageWithDigest({
    ...trace.pages[0],
    records: [row("1"), row("1")],
  });
  trace.pages[1] = pageWithDigest({
    ...trace.pages[1],
    records: [row("2")],
  });
  const result = analyzeKeyMultiset(trace);
  assert.deepEqual(sigs(result.findings), [
    "COUNT_MISMATCH|null|/expectedTotal/value||",
    `DUPLICATE_KEY_SAME_PAGE|0|/pages/0/records|F01|${sha256Hex("1")}`,
  ]);
});

// ---------------------------------------------------------------------------
// Determinism, purity, and input validity.
// ---------------------------------------------------------------------------

test("analyzeKeyMultiset is pure and deterministic", () => {
  const { trace } = loadCase("F03-duplicate-substitutes-missing");
  const before = JSON.stringify(trace);
  const first = analyzeKeyMultiset(trace);
  const second = analyzeKeyMultiset(trace);
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(trace), before);
});

test("all 22 non-invalid fixed traces validate (T002)", () => {
  for (const caseId of FIXED_CASES) {
    const { text } = loadCase(caseId);
    const validation = validateTraceText(text);
    assert.equal(validation.valid, true, caseId);
  }
});
