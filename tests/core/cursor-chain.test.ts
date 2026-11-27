/**
 * Tests for src/core/cursor-chain.ts (P034-T005, PROJECT_BOOK §0.4, §8.1).
 *
 * Ground truth: the T003 fixed fixtures in fixtures/s0/fixed/ (each fault
 * family F04–F09 has one fixed case; the clean and proof-gap cases have
 * clean chains) and the Oracle's own chain findings for those cases
 * (oracle/python/pageintegrity_oracle/chain.py; the live cross-check is
 * scripts/check-cursor-chain-parity.mjs, which re-runs the Oracle and
 * compares finding multisets case by case).
 *
 * Run with: pnpm test:core -- cursor-chain
 * (also via `node --test tests/core/cursor-chain.test.ts`).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  analyzePageChain,
  type ChainFinding,
} from "../../src/core/cursor-chain.ts";
import { computePageSha256 } from "../../src/core/hash.ts";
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

function loadCase(caseId: string): { text: string; trace: TraceV1 } {
  const text = readFileSync(join(FIXED_DIR, caseId, "trace.json"), "utf8");
  return { text, trace: JSON.parse(text) as TraceV1 };
}

/** Semantic signature of a finding (parity granularity vs the Oracle). */
function sig(f: ChainFinding): string {
  return `${f.code}|${f.pageIndex}|${f.fieldPath}|${f.family}`;
}

function sigs(findings: ChainFinding[]): string[] {
  return findings.map(sig).sort();
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** A page with a recomputed digest, for synthetic traces. */
function pageWithDigest(page: TracePage): TracePage {
  return { ...page, pageSha256: computePageSha256(page) };
}

// ---------------------------------------------------------------------------
// F04–F09: one fixed case per family, each fault actually detected.
// ---------------------------------------------------------------------------

test("F04: return-cursor cycle is detected (3 findings, Oracle-identical)", () => {
  const { trace } = loadCase("F04-return-cursor-cycle");
  const findings = analyzePageChain(trace);
  assert.deepEqual(sigs(findings), [
    "CURSOR_CYCLE|1|/pages/1/returnCursor|F04",
    "CURSOR_CYCLE|1|/pages/1/returnCursor|F04",
    "CURSOR_CYCLE|2|/pages/2/requestCursor|F04",
  ]);
  // The two page-1 findings are distinct checks, not a duplicated bug:
  // a repeated return cursor, and the cursor walk revisiting page 1.
  const page1 = findings.filter((f) => f.pageIndex === 1);
  assert.equal(page1.length, 2);
  assert.match(page1[0].message, /is returned by both page 0 and page 1/);
  assert.match(page1[1].message, /revisits page 1/);
  for (const f of findings) {
    assert.equal(f.severity, "BLOCKING");
    assert.equal(f.keyFingerprint, "");
  }
});

test("F05: cursor mismatch is detected at the requesting page", () => {
  const { trace } = loadCase("F05-cursor-mismatch");
  const findings = analyzePageChain(trace);
  assert.deepEqual(sigs(findings), [
    "CURSOR_MISMATCH|1|/pages/1/requestCursor|F05",
  ]);
  assert.match(findings[0].expected, /offset:2/);
  assert.match(findings[0].actual, /offset:3/);
});

test("F06: duplicate page digest with an identical record list", () => {
  const { trace } = loadCase("F06-duplicate-page-digest");
  const findings = analyzePageChain(trace);
  assert.deepEqual(sigs(findings), [
    "DUPLICATE_PAGE|1|/pages/1/pageSha256|F06",
  ]);
  assert.equal(
    findings[0].actual,
    "6a30cd1f420f0b5dbd8a471ce3462494f9eb666f08bb2f0a311b51e2305a09b0",
  );
});

test("F07: page-index gap is reported at the earliest broken position", () => {
  const { trace } = loadCase("F07-page-index-gap");
  const findings = analyzePageChain(trace);
  assert.deepEqual(sigs(findings), ["PAGE_INDEX_GAP|1|/pages/1/index|F07"]);
  assert.equal(findings[0].expected, "1");
  assert.equal(findings[0].actual, "2");
});

test("F08: early termination is reported at the page that declares it", () => {
  const { trace } = loadCase("F08-early-termination");
  const findings = analyzePageChain(trace);
  assert.deepEqual(sigs(findings), [
    "EARLY_TERMINATION|0|/pages/0/hasMore|F08",
  ]);
});

test("F09: hasMore=true with no return cursor (single page)", () => {
  const { trace } = loadCase("F09-hasmore-without-cursor");
  const findings = analyzePageChain(trace);
  assert.deepEqual(sigs(findings), [
    "HASMORE_WITHOUT_CURSOR|0|/pages/0/returnCursor|F09",
  ]);
});

// ---------------------------------------------------------------------------
// Clean and proof-gap cases: the chain itself is clean.
// ---------------------------------------------------------------------------

test("clean cases have no chain findings", () => {
  for (const id of [
    "clean-3-records",
    "clean-empty-page",
    "clean-sha256-keys",
  ]) {
    assert.deepEqual(analyzePageChain(loadCase(id).trace), [], id);
  }
});

test("proof-gap cases have no chain findings (gaps are premises, not chain faults)", () => {
  for (const id of [
    "proof-gap-expected-total-missing",
    "proof-gap-snapshot-unknown",
    "proof-gap-key-missing",
    "proof-gap-records-not-captured",
    "proof-gap-output-not-provided",
    "proof-gap-user-asserted-total",
    "proof-gap-scope-omitted",
  ]) {
    assert.deepEqual(analyzePageChain(loadCase(id).trace), [], id);
  }
});

test("key/output faults (F01–F03, F10–F12) have no chain findings", () => {
  for (const id of [
    "F01-duplicate-key-same-page",
    "F02-duplicate-key-cross-page",
    "F03-duplicate-substitutes-missing",
    "F10-output-missing-record",
    "F11-output-extra-record",
    "F12-output-row-content-changed",
  ]) {
    assert.deepEqual(analyzePageChain(loadCase(id).trace), [], id);
  }
});

test("every non-invalid fixed case is a valid trace input first", () => {
  for (const id of [
    "F04-return-cursor-cycle",
    "F05-cursor-mismatch",
    "F06-duplicate-page-digest",
    "F07-page-index-gap",
    "F08-early-termination",
    "F09-hasmore-without-cursor",
    "clean-3-records",
    "clean-empty-page",
    "clean-sha256-keys",
    "proof-gap-records-not-captured",
  ]) {
    const { text } = loadCase(id);
    assert.equal(validateTraceText(text).valid, true, id);
  }
});

// ---------------------------------------------------------------------------
// Rule 7: an empty page is not termination.
// ---------------------------------------------------------------------------

test("an empty middle page is not treated as termination", () => {
  const base = loadCase("clean-empty-page").trace;
  const emptyPage = clone(base.pages[2]);
  const middle: TracePage = pageWithDigest({
    ...emptyPage,
    index: 1,
    requestCursor: { encoding: "PLAIN", value: "offset:1" },
    returnCursor: { encoding: "PLAIN", value: "offset:2" },
    hasMore: true,
  });
  const last = clone(base.pages[1]);
  last.index = 2;
  last.requestCursor = { encoding: "PLAIN", value: "offset:2" };
  last.returnCursor = null;
  last.hasMore = false;
  // pageSha256 is unchanged: it depends only on the record list,
  // which this page keeps (one record), not on cursors or hasMore.
  const trace: TraceV1 = {
    ...clone(base),
    pages: [clone(base.pages[0]), middle, last],
  };
  assert.deepEqual(analyzePageChain(trace), []);
});

test("two identical empty pages are duplicates (rule 5, Oracle reading)", () => {
  const base = loadCase("clean-empty-page").trace;
  const emptyLast = clone(base.pages[2]);
  const firstEmpty: TracePage = pageWithDigest({
    ...emptyLast,
    index: 1,
    requestCursor: { encoding: "PLAIN", value: "offset:1" },
    returnCursor: { encoding: "PLAIN", value: "offset:2" },
    hasMore: true,
  });
  const secondEmpty: TracePage = pageWithDigest({
    ...emptyLast,
    index: 2,
    requestCursor: { encoding: "PLAIN", value: "offset:2" },
    returnCursor: null,
    hasMore: false,
  });
  const trace: TraceV1 = {
    ...clone(base),
    pages: [clone(base.pages[0]), firstEmpty, secondEmpty],
  };
  assert.deepEqual(sigs(analyzePageChain(trace)), [
    "DUPLICATE_PAGE|2|/pages/2/pageSha256|F06",
  ]);
});

// ---------------------------------------------------------------------------
// Rule 4: first/last page constraints.
// ---------------------------------------------------------------------------

test("last page with hasMore=true and a return cursor is not closed", () => {
  const { trace } = loadCase("clean-3-records");
  const copy = clone(trace);
  copy.pages[1].hasMore = true;
  copy.pages[1].returnCursor = { encoding: "PLAIN", value: "offset:3" };
  assert.deepEqual(sigs(analyzePageChain(copy)), [
    "CHAIN_NOT_CLOSED|1|/pages/1/hasMore|",
  ]);
});

test("last page with hasMore=false but a return cursor is not closed", () => {
  const { trace } = loadCase("clean-3-records");
  const copy = clone(trace);
  copy.pages[1].returnCursor = { encoding: "PLAIN", value: "offset:3" };
  assert.deepEqual(sigs(analyzePageChain(copy)), [
    "CHAIN_NOT_CLOSED|1|/pages/1/returnCursor|",
  ]);
});

// ---------------------------------------------------------------------------
// Earliest page index and deterministic ordering.
// ---------------------------------------------------------------------------

test("findings are sorted by earliest page index first", () => {
  const { trace } = loadCase("F05-cursor-mismatch");
  const copy = clone(trace);
  copy.pages[0].hasMore = false; // adds EARLY_TERMINATION at page 0
  const findings = analyzePageChain(copy);
  assert.deepEqual(sigs(findings), [
    "CURSOR_MISMATCH|1|/pages/1/requestCursor|F05",
    "EARLY_TERMINATION|0|/pages/0/hasMore|F08",
  ]);
  assert.equal(findings[0].pageIndex, 0);
  assert.equal(findings[1].pageIndex, 1);
});

test("cursor fork (I3): two pages requesting the same cursor is a cycle", () => {
  const { trace } = loadCase("clean-3-records");
  const copy = clone(trace);
  // Page 1 already requests offset:2; add a page 2 that requests the
  // same cursor again instead of page 1's return (null here, so the
  // fork is the only chain fault besides the resulting mismatch).
  const forkPage: TracePage = pageWithDigest({
    index: 2,
    requestCursor: { encoding: "PLAIN", value: "offset:2" },
    returnCursor: null,
    hasMore: false,
    recordsCaptured: true,
    // A different record from page 1's, so this page is not also a
    // duplicate page (F06 needs an identical record list, not just a
    // repeated digest): reuse page 0's first row.
    records: [{ key: "id-001", rowSha256: copy.pages[0].records[0].rowSha256 }],
  });
  copy.pages.push(forkPage);
  // Page 1 is no longer last: it must now declare hasMore=true and a
  // return cursor, else the test would also see EARLY_TERMINATION.
  copy.pages[1].hasMore = true;
  copy.pages[1].returnCursor = { encoding: "PLAIN", value: "offset:3" };
  const findings = analyzePageChain(copy);
  assert.deepEqual(sigs(findings), [
    "CURSOR_CYCLE|2|/pages/2/requestCursor|F04",
    "CURSOR_MISMATCH|2|/pages/2/requestCursor|F05",
  ]);
});

// ---------------------------------------------------------------------------
// Cursor identity is the exact (encoding, value) pair.
// ---------------------------------------------------------------------------

test("same cursor value under a different encoding does not link", () => {
  const { trace } = loadCase("clean-3-records");
  const copy = clone(trace);
  copy.pages[1].requestCursor = { encoding: "SHA256", value: "offset:2" };
  assert.deepEqual(sigs(analyzePageChain(copy)), [
    "CURSOR_MISMATCH|1|/pages/1/requestCursor|F05",
  ]);
});

test("analyzer is pure and deterministic", () => {
  const { trace } = loadCase("F04-return-cursor-cycle");
  const before = JSON.stringify(trace);
  const first = analyzePageChain(trace);
  const second = analyzePageChain(trace);
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(trace), before);
});

// ---------------------------------------------------------------------------
// Fixed-sample parity table (same granularity as the live Oracle check).
// ---------------------------------------------------------------------------

const EXPECTED_CHAIN: Record<string, string[]> = {
  "F01-duplicate-key-same-page": [],
  "F02-duplicate-key-cross-page": [],
  "F03-duplicate-substitutes-missing": [],
  "F04-return-cursor-cycle": [
    "CURSOR_CYCLE|1|/pages/1/returnCursor|F04",
    "CURSOR_CYCLE|1|/pages/1/returnCursor|F04",
    "CURSOR_CYCLE|2|/pages/2/requestCursor|F04",
  ],
  "F05-cursor-mismatch": ["CURSOR_MISMATCH|1|/pages/1/requestCursor|F05"],
  "F06-duplicate-page-digest": ["DUPLICATE_PAGE|1|/pages/1/pageSha256|F06"],
  "F07-page-index-gap": ["PAGE_INDEX_GAP|1|/pages/1/index|F07"],
  "F08-early-termination": ["EARLY_TERMINATION|0|/pages/0/hasMore|F08"],
  "F09-hasmore-without-cursor": [
    "HASMORE_WITHOUT_CURSOR|0|/pages/0/returnCursor|F09",
  ],
  "F10-output-missing-record": [],
  "F11-output-extra-record": [],
  "F12-output-row-content-changed": [],
  "clean-3-records": [],
  "clean-empty-page": [],
  "clean-sha256-keys": [],
  "proof-gap-expected-total-missing": [],
  "proof-gap-snapshot-unknown": [],
  "proof-gap-key-missing": [],
  "proof-gap-records-not-captured": [],
  "proof-gap-output-not-provided": [],
  "proof-gap-user-asserted-total": [],
  "proof-gap-scope-omitted": [],
};

test("fixed-sample parity table: 22 non-invalid cases match the Oracle", () => {
  for (const [caseId, expected] of Object.entries(EXPECTED_CHAIN)) {
    assert.deepEqual(
      sigs(analyzePageChain(loadCase(caseId).trace)),
      [...expected].sort(),
      caseId,
    );
  }
});
