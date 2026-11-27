/**
 * Page-chain analyzer (P034-T005, PROJECT_BOOK §0.4 rules 1–7, §8.1, §9.2).
 *
 * Input is a validated `TraceV1` (the T002 validator owns parse, schema and
 * cross-field digest checks; this module never re-parses JSON and never
 * recomputes `pageSha256` — the recorded digest and the recorded record
 * lists are the evidence for the duplicate-page check, rule 5).
 *
 * Checks, anchored to PROJECT_BOOK §0.4 / §8.1 and the Oracle rule table
 * (oracle/ORACLE_CONTRACT.md §4.7):
 * - Rule 2 / F07 — page indices strictly `0..n-1` (`PAGE_INDEX_GAP`).
 * - Rule 3 / F05 — every non-last page's `returnCursor` equals the next
 *   page's `requestCursor`, exactly (`CURSOR_MISMATCH`).
 * - Rule 3 / F08 — a non-last page declaring `hasMore=false` while a
 *   later page exists (`EARLY_TERMINATION`).
 * - Rule 3 / F09 — `hasMore=true` with a null `returnCursor`
 *   (`HASMORE_WITHOUT_CURSOR`).
 * - Rule 4 / no T003 family — the last page must have `hasMore=false`
 *   and `returnCursor=null` (`CHAIN_NOT_CLOSED`).
 * - Rule 5 / F04 — cursors must not form a cycle: a return-cursor value
 *   repeated across pages, a request-cursor value requested by more than
 *   one page, or the cursor walk revisiting a page (`CURSOR_CYCLE`).
 *   A request-cursor fork (two pages requesting the same cursor) is
 *   reported as `CURSOR_CYCLE` per Oracle interpretation I3: §0.4 does
 *   not spell out request-cursor uniqueness, but a linear chain requires
 *   every page's request cursor to come from a unique preceding page, so
 *   a fork means the chain is no longer linear. Adopted verbatim so TS
 *   and the Oracle agree (T004 review O1).
 * - Rule 5 / F06 — the same `pageSha256` on pages whose ordered record
 *   lists are identical (`DUPLICATE_PAGE`). Two empty pages therefore
 *   count as duplicates (same digest, same empty list), exactly as the
 *   Oracle applies rule 5 (ORACLE_CONTRACT §4.7).
 * - Rule 7 — an empty page is NOT treated as termination; only
 *   `hasMore=false` declares the source's end. Empty pages are analysed
 *   like any other page.
 *
 * Deliberately NOT checked here (owned elsewhere, see TRACE_CONTRACT §5):
 * - Rule 1 (`pages[0].index = 0` and `requestCursor = null`) is enforced
 *   by the frozen schema (`prefixItems`); the Oracle's chain analysis
 *   does not check it either, and parity requires the same boundary.
 * - Duplicate keys, expected-total / snapshot / scope binding (§8.2) →
 *   T006. Output-file reconciliation (§8.3) → T007.
 *
 * Findings follow the §9.1 Finding shape (`code`, `severity`,
 * `pageIndex`, `keyFingerprint`, `fieldPath`, `expected`, `actual`)
 * plus the Oracle's `family` (F04–F09, or "" for `CHAIN_NOT_CLOSED`,
 * which has no T003 family) and a human-readable `message`. Severity is
 * always `BLOCKING`: any chain finding makes the verdict INCOMPLETE
 * (§8.4). Every finding reports the EARLIEST page index at which the
 * anomaly is observable, and the field path of the offending field.
 *
 * Cursor identity is the exact `(encoding, value)` pair (§0.2); cursors
 * are rendered in `expected`/`actual`/`message` with JCS canonical form
 * (deterministic, spec-anchored). The Oracle renders the same cursors
 * with Python `repr`; the strings differ cosmetically, the semantic
 * fields (`code`, `pageIndex`, `fieldPath`, `family`) are identical.
 *
 * Pure function: no I/O, no clock, no randomness. Findings are returned
 * sorted deterministically by (pageIndex, code, fieldPath,
 * keyFingerprint, message) — the Oracle's sort order — so repeated runs
 * and TS/Oracle comparisons are stable.
 */
import { canonicalizeJson } from "./canonicalize.ts";
import type {
  CursorRef,
  TracePage,
  TracePageRecord,
  TraceV1,
} from "../contract/trace-v1.ts";

/** One chain finding, in the PROJECT_BOOK §9.1 Finding shape. */
export interface ChainFinding {
  /** Stable finding code (e.g. `CURSOR_CYCLE`, `PAGE_INDEX_GAP`). */
  code: string;
  /** Always `BLOCKING` for chain findings (§8.4: any finding → INCOMPLETE). */
  severity: "BLOCKING";
  /** Earliest page index at which the anomaly is observable. */
  pageIndex: number | null;
  /** Chain findings never involve a record key; always "". */
  keyFingerprint: string;
  /** JSON Pointer of the offending field (e.g. `/pages/1/requestCursor`). */
  fieldPath: string;
  /** What the chain rule requires at that field. */
  expected: string;
  /** What the trace actually carries at that field. */
  actual: string;
  /** Fault family F04–F09, or "" for `CHAIN_NOT_CLOSED` (no T003 family). */
  family: string;
  /** Human-readable description of the anomaly. */
  message: string;
}

/** Cursor identity: the exact (encoding, value) pair (PROJECT_BOOK §0.2). */
function cursorKey(cursor: CursorRef): string {
  return `${cursor.encoding}\n${cursor.value}`;
}

/** Two cursors are equal iff encoding and value are both exactly equal. */
function cursorsEqual(a: CursorRef | null, b: CursorRef | null): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  return a.encoding === b.encoding && a.value === b.value;
}

/** Deterministic rendering of a cursor for expected/actual/message text. */
function renderCursor(cursor: CursorRef): string {
  return canonicalizeJson({ encoding: cursor.encoding, value: cursor.value });
}

/** Ordered (key, rowSha256) pairs of a page, for the F06 list comparison. */
function recordPairs(
  page: TracePage,
): ReadonlyArray<{ key: string; rowSha256: string }> {
  return page.records.map((record: TracePageRecord) => ({
    key: record.key,
    rowSha256: record.rowSha256,
  }));
}

/** True iff two pages carry identical ordered record lists (rule 5). */
function sameRecordList(a: TracePage, b: TracePage): boolean {
  const pairsA = recordPairs(a);
  const pairsB = recordPairs(b);
  if (pairsA.length !== pairsB.length) {
    return false;
  }
  for (let i = 0; i < pairsA.length; i += 1) {
    if (
      pairsA[i].key !== pairsB[i].key ||
      pairsA[i].rowSha256 !== pairsB[i].rowSha256
    ) {
      return false;
    }
  }
  return true;
}

/** Deterministic finding order (the Oracle's sort key). */
function compareFindings(a: ChainFinding, b: ChainFinding): number {
  const pageA = a.pageIndex === null ? -1 : a.pageIndex;
  const pageB = b.pageIndex === null ? -1 : b.pageIndex;
  if (pageA !== pageB) {
    return pageA - pageB;
  }
  if (a.code !== b.code) {
    return a.code < b.code ? -1 : 1;
  }
  if (a.fieldPath !== b.fieldPath) {
    return a.fieldPath < b.fieldPath ? -1 : 1;
  }
  if (a.keyFingerprint !== b.keyFingerprint) {
    return a.keyFingerprint < b.keyFingerprint ? -1 : 1;
  }
  if (a.message !== b.message) {
    return a.message < b.message ? -1 : 1;
  }
  return 0;
}

function finding(partial: Omit<ChainFinding, "severity" | "keyFingerprint">): ChainFinding {
  return {
    ...partial,
    severity: "BLOCKING",
    keyFingerprint: "",
  };
}

/**
 * Analyse the page chain of a validated trace (PROJECT_BOOK §9.2
 * `analyzePageChain`). Returns the chain findings, deterministically
 * sorted. An empty array means the chain itself is clean — it is NOT a
 * COMPLETE verdict (premises and the other analyzers still decide that).
 */
export function analyzePageChain(trace: TraceV1): ChainFinding[] {
  const findings: ChainFinding[] = [];
  const pages = trace.pages;
  const n = pages.length;
  if (n === 0) {
    // The schema layer (minItems 1) already rejects an empty page list;
    // the analyzer stays total and reports nothing for it.
    return findings;
  }

  // Rule 2 / F07: indices strictly 0..n-1, reported at the position
  // where the sequence breaks (the earliest observable index).
  for (let position = 0; position < n; position += 1) {
    const page = pages[position];
    if (page.index !== position) {
      findings.push(
        finding({
          code: "PAGE_INDEX_GAP",
          pageIndex: position,
          fieldPath: `/pages/${position}/index`,
          expected: String(position),
          actual: String(page.index),
          family: "F07",
          message:
            `page at position ${position} has index ${page.index}, ` +
            `expected ${position}`,
        }),
      );
    }
  }

  // Rules 3–4: hasMore / returnCursor / linkage, position by position.
  for (let position = 0; position < n; position += 1) {
    const page = pages[position];
    const isLast = position === n - 1;
    if (!isLast) {
      if (page.hasMore === false) {
        findings.push(
          finding({
            code: "EARLY_TERMINATION",
            pageIndex: position,
            fieldPath: `/pages/${position}/hasMore`,
            expected: "true (a later page exists)",
            actual: "false",
            family: "F08",
            message:
              `page ${position} declares hasMore=false but ` +
              `page ${position + 1} follows`,
          }),
        );
      }
      if (page.hasMore === true && page.returnCursor === null) {
        findings.push(
          finding({
            code: "HASMORE_WITHOUT_CURSOR",
            pageIndex: position,
            fieldPath: `/pages/${position}/returnCursor`,
            expected: "a return cursor",
            actual: "null",
            family: "F09",
            message:
              `page ${position} declares hasMore=true but returns no cursor`,
          }),
        );
      }
      const nextPage = pages[position + 1];
      if (
        page.returnCursor !== null &&
        nextPage.requestCursor !== null &&
        !cursorsEqual(page.returnCursor, nextPage.requestCursor)
      ) {
        findings.push(
          finding({
            code: "CURSOR_MISMATCH",
            pageIndex: position + 1,
            fieldPath: `/pages/${position + 1}/requestCursor`,
            expected: renderCursor(page.returnCursor),
            actual: renderCursor(nextPage.requestCursor),
            family: "F05",
            message:
              `page ${position + 1} requestCursor does not equal ` +
              `page ${position} returnCursor`,
          }),
        );
      } else if (
        page.returnCursor !== null &&
        nextPage.requestCursor === null
      ) {
        findings.push(
          finding({
            code: "CURSOR_MISMATCH",
            pageIndex: position + 1,
            fieldPath: `/pages/${position + 1}/requestCursor`,
            expected: renderCursor(page.returnCursor),
            actual: "null",
            family: "F05",
            message:
              `page ${position + 1} requestCursor is null but ` +
              `page ${position} returned a cursor`,
          }),
        );
      }
    } else {
      if (page.hasMore === true && page.returnCursor === null) {
        findings.push(
          finding({
            code: "HASMORE_WITHOUT_CURSOR",
            pageIndex: position,
            fieldPath: `/pages/${position}/returnCursor`,
            expected: "a return cursor",
            actual: "null",
            family: "F09",
            message:
              `last page ${position} declares hasMore=true but ` +
              `returns no cursor`,
          }),
        );
      } else if (page.hasMore === true) {
        findings.push(
          finding({
            code: "CHAIN_NOT_CLOSED",
            pageIndex: position,
            fieldPath: `/pages/${position}/hasMore`,
            expected: "false (no further page follows)",
            actual: "true",
            family: "",
            message:
              `last page ${position} declares hasMore=true and returns ` +
              `a cursor, but no further page follows`,
          }),
        );
      } else if (page.returnCursor !== null) {
        findings.push(
          finding({
            code: "CHAIN_NOT_CLOSED",
            pageIndex: position,
            fieldPath: `/pages/${position}/returnCursor`,
            expected: "null (last page)",
            actual: renderCursor(page.returnCursor),
            family: "",
            message:
              `last page ${position} declares hasMore=false but ` +
              `returns a cursor`,
          }),
        );
      }
    }
  }

  // Rule 5 / F04: cursor cycles — three sub-checks, in Oracle order.
  // (a) A return-cursor value returned by more than one page.
  const seenReturn = new Map<string, number>();
  for (let position = 0; position < n; position += 1) {
    const cursor = pages[position].returnCursor;
    if (cursor === null) {
      continue;
    }
    const key = cursorKey(cursor);
    const first = seenReturn.get(key);
    if (first === undefined) {
      seenReturn.set(key, position);
    } else {
      findings.push(
        finding({
          code: "CURSOR_CYCLE",
          pageIndex: position,
          fieldPath: `/pages/${position}/returnCursor`,
          expected: `a fresh cursor (first returned by page ${first})`,
          actual: renderCursor(cursor),
          family: "F04",
          message:
            `cursor ${renderCursor(cursor)} is returned by both ` +
            `page ${first} and page ${position}`,
        }),
      );
    }
  }
  // (b) A request-cursor value requested by more than one page (fork,
  // Oracle interpretation I3 — reported as CURSOR_CYCLE).
  const seenRequest = new Map<string, number>();
  for (let position = 0; position < n; position += 1) {
    const cursor = pages[position].requestCursor;
    if (cursor === null) {
      continue;
    }
    const key = cursorKey(cursor);
    const first = seenRequest.get(key);
    if (first === undefined) {
      seenRequest.set(key, position);
    } else {
      findings.push(
        finding({
          code: "CURSOR_CYCLE",
          pageIndex: position,
          fieldPath: `/pages/${position}/requestCursor`,
          expected: `a fresh cursor (first requested by page ${first})`,
          actual: renderCursor(cursor),
          family: "F04",
          message:
            `cursor ${renderCursor(cursor)} is requested by both ` +
            `page ${first} and page ${position}`,
        }),
      );
    }
  }
  // (c) Walk the cursor graph from page 0; revisiting a page is a cycle.
  const requestToPosition = new Map<string, number>();
  for (let position = 0; position < n; position += 1) {
    const cursor = pages[position].requestCursor;
    if (cursor === null) {
      continue;
    }
    const key = cursorKey(cursor);
    if (!requestToPosition.has(key)) {
      requestToPosition.set(key, position);
    }
  }
  const visited = new Set<number>([0]);
  let position = 0;
  for (;;) {
    const cursor = pages[position].returnCursor;
    if (cursor === null) {
      break;
    }
    const next = requestToPosition.get(cursorKey(cursor));
    if (next === undefined) {
      break;
    }
    if (visited.has(next)) {
      findings.push(
        finding({
          code: "CURSOR_CYCLE",
          pageIndex: next,
          fieldPath: `/pages/${position}/returnCursor`,
          expected: "a cursor leading to an unvisited page",
          actual: renderCursor(cursor),
          family: "F04",
          message:
            `following the return cursor of page ${position} ` +
            `revisits page ${next}`,
        }),
      );
      break;
    }
    visited.add(next);
    position = next;
  }

  // Rule 5 / F06: the same pageSha256 on pages whose ordered record
  // lists are identical. A null digest never groups (an uncaptured page
  // carries no digest claim); two empty pages share both digest and
  // list, so they are duplicates.
  const byDigest = new Map<string, number[]>();
  for (let pos = 0; pos < n; pos += 1) {
    const digest = pages[pos].pageSha256;
    if (digest === null) {
      continue;
    }
    const positions = byDigest.get(digest);
    if (positions === undefined) {
      byDigest.set(digest, [pos]);
    } else {
      positions.push(pos);
    }
  }
  const digests = [...byDigest.keys()].sort();
  for (const digest of digests) {
    const positions = byDigest.get(digest) as number[];
    if (positions.length < 2) {
      continue;
    }
    const firstPage = pages[positions[0]];
    for (let k = 1; k < positions.length; k += 1) {
      const other = positions[k];
      if (sameRecordList(firstPage, pages[other])) {
        findings.push(
          finding({
            code: "DUPLICATE_PAGE",
            pageIndex: other,
            fieldPath: `/pages/${other}/pageSha256`,
            expected: `a digest distinct from page ${positions[0]}`,
            actual: digest,
            family: "F06",
            message:
              `page ${other} repeats the pageSha256 and the identical ` +
              `record list of page ${positions[0]}`,
          }),
        );
      }
    }
  }

  findings.sort(compareFindings);
  return findings;
}

/** Alias: the file is `cursor-chain.ts`; the spec (§9.2) names it `analyzePageChain`. */
export const analyzeCursorChain = analyzePageChain;
