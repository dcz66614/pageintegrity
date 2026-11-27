/**
 * Key-multiset and expected-total analyzer (P034-T006, PROJECT_BOOK
 * §0.5, §8.2, §12.1, §9.2).
 *
 * Input is a validated `TraceV1` (the T002 validator owns parse, schema
 * and cross-field digest checks; this module never re-parses JSON and
 * never recomputes `pageSha256` — the recorded record lists are the
 * evidence for the multiset).
 *
 * Counts, anchored to PROJECT_BOOK §8.2 and the Oracle rule table
 * (oracle/ORACLE_CONTRACT.md §4.8):
 * - `pageRecordCount` = Σ |Pi.records| over ALL pages (the §9.4 report
 *   count; an uncaptured page's listed records still count here).
 * - `N` (captured record count) = records on pages with
 *   `recordsCaptured = true` only: an uncaptured page's record list is
 *   not authoritative (§0.2), so its rows do not enter the multiset
 *   `M_pages`, the unique/duplicate counts, or any count comparison.
 * - `U` (uniqueKeyCount) = distinct keys in `M_pages`;
 *   `D` (duplicateKeyCount) = N − U.
 *
 * Checks:
 * - F01 — a key occurring twice on one page (`DUPLICATE_KEY_SAME_PAGE`).
 * - F02 — a key occurring on two or more pages
 *   (`DUPLICATE_KEY_CROSS_PAGE`).
 *   One finding per duplicated key, at the SECOND occurrence position
 *   (the earliest page index at which the repetition is observable).
 * - F03 — a duplicate substituting for a missing record (§12.1,
 *   Oracle I10): `D > 0` and the expected total is authoritative
 *   (`value` non-null, `basis = SOURCE_COUNT`) and `U == value` while
 *   `N != value` (`DUPLICATE_SUBSTITUTES_MISSING`). Totals that merely
 *   look equal (U == value) never hide the extra duplicate row.
 * - Count comparison (only when every page is captured AND the total
 *   is authoritative): `N != value` or `U != value` → `COUNT_MISMATCH`.
 * - Scope / snapshot binding (always): fingerprints present on both
 *   sides but unequal contradict each other (`SCOPE_MISMATCH` /
 *   `SNAPSHOT_MISMATCH`); a missing side is a premise gap, never a
 *   contradiction (TRACE_CONTRACT §8 decision 10; the verdict layer
 *   turns it into UNPROVABLE).
 *
 * Premise suspension (Oracle I2/I5, §0.5): duplicate and count
 * findings require a stable unique key (`key.path` and `key.type`
 * non-null and `uniqueWithinSnapshot = true`; `uniquenessBasis` does
 * NOT gate duplicate detection — a key declared unique that repeats
 * is counter-evidence, the basis only gates the COMPLETE premise
 * `STABLE_UNIQUE_KEY`). Count comparisons additionally require every
 * page captured and an authoritative expected total. When a premise is
 * missing the check is SUSPENDED, not passed: `uniqueKeyCount` /
 * `duplicateKeyCount` are null, `countsCompared` is false, and no
 * finding is emitted. The verdict layer (T008) must treat a suspended
 * check as a premise gap (UNPROVABLE at most), never as COMPLETE.
 * This module emits no verdict and no premise conditions — it reports
 * findings, counts, and the suspension flags T008 needs.
 *
 * Key identity (PROJECT_BOOK §0.2; TRACE_CONTRACT §8 decision 4):
 * trace record keys are already normalized strings — the frozen schema
 * enforces the canonical form per (`key.type`, `key.encoding`)
 * (INTEGER: no-leading-zero decimal; UUID: lowercase hyphenated;
 * SHA256: 64-hex digest). Key identity is therefore the pair
 * (`key.type`, key string): INTEGER key "1" and STRING key "1" are
 * different keys and can never be confused, even though both are
 * stored as the string "1". Within one trace `key.type` is fixed, so
 * this scoping is exactly identical to the Oracle's raw-string
 * identity on every single trace (parity is unaffected). The finding
 * `keyFingerprint` is the SHA-256 hex of the key string alone —
 * exactly the Oracle's `key_fingerprint` (PROJECT_BOOK §9.4/§11:
 * reports must not carry raw keys by default) — so fingerprints agree
 * byte-for-byte with the Oracle.
 *
 * Findings follow the §9.1 Finding shape (`code`, `severity`,
 * `pageIndex`, `keyFingerprint`, `fieldPath`, `expected`, `actual`)
 * plus the Oracle's `family` (F01–F03, or "" for `COUNT_MISMATCH` /
 * `SCOPE_MISMATCH` / `SNAPSHOT_MISMATCH`, which have no T003 family)
 * and a human-readable `message`. Severity is always `BLOCKING`: any
 * finding makes the verdict INCOMPLETE (§8.4). Findings are returned
 * sorted deterministically by (pageIndex, code, fieldPath,
 * keyFingerprint, message) — the Oracle's sort order — so repeated
 * runs and TS/Oracle comparisons are stable.
 *
 * Pure function: no I/O, no clock, no randomness.
 */
import { sha256Hex } from "./hash.ts";
import type { TraceV1 } from "../contract/trace-v1.ts";

/** One key-multiset finding, in the PROJECT_BOOK §9.1 Finding shape. */
export interface KeyFinding {
  /** Stable finding code (e.g. `DUPLICATE_KEY_SAME_PAGE`). */
  code: string;
  /** Always `BLOCKING` for multiset findings (§8.4: any finding → INCOMPLETE). */
  severity: "BLOCKING";
  /** Earliest page index at which the anomaly is observable; null for total/scope findings. */
  pageIndex: number | null;
  /** SHA-256 hex of the duplicated key string; "" for total/scope findings. */
  keyFingerprint: string;
  /** JSON Pointer of the offending field (e.g. `/pages/1/records`). */
  fieldPath: string;
  /** What the multiset rule requires at that field. */
  expected: string;
  /** What the trace actually carries at that field. */
  actual: string;
  /** Fault family F01–F03, or "" for COUNT/SCOPE/SNAPSHOT_MISMATCH (no T003 family). */
  family: string;
  /** Human-readable description of the anomaly. */
  message: string;
}

/** The §9.4 report counts this analyzer computes. */
export interface KeyMultisetCounts {
  /** Σ |Pi.records| over ALL pages (PROJECT_BOOK §8.2 N_pages is the captured count; see below). */
  pageRecordCount: number;
  /** Distinct keys over captured pages; null when the key is not usable (suspended). */
  uniqueKeyCount: number | null;
  /** Captured records minus unique keys; null when the key is not usable (suspended). */
  duplicateKeyCount: number | null;
}

/** Full result of `analyzeKeyMultiset`: findings, counts, and suspension flags for T008. */
export interface KeyMultisetResult {
  /** Multiset findings, deterministically sorted. Empty means the multiset itself is clean — NOT a COMPLETE verdict. */
  findings: KeyFinding[];
  /** The §9.4 counts. */
  counts: KeyMultisetCounts;
  /** A stable unique key exists for duplicate detection (Oracle I2). */
  keyUsable: boolean;
  /** Every page has `recordsCaptured = true`. */
  allCaptured: boolean;
  /** `expectedTotal.value` non-null and `basis = SOURCE_COUNT`. */
  totalAuthoritative: boolean;
  /** The count comparison against the authoritative total actually ran. */
  countsCompared: boolean;
}

/** Deterministic finding order (the Oracle's sort key). */
function compareFindings(a: KeyFinding, b: KeyFinding): number {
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

function finding(partial: Omit<KeyFinding, "severity">): KeyFinding {
  return { ...partial, severity: "BLOCKING" };
}

/**
 * Analyse the key multiset and expected-total binding of a validated
 * trace (PROJECT_BOOK §9.2 `analyzeKeyMultiset`). Returns findings,
 * counts, and suspension flags, deterministically sorted. An empty
 * findings array means the multiset itself is clean — it is NOT a
 * COMPLETE verdict (premises and the other analyzers still decide that).
 */
export function analyzeKeyMultiset(trace: TraceV1): KeyMultisetResult {
  const findings: KeyFinding[] = [];
  const pages = trace.pages;
  const keySpec = trace.key;
  const expectedTotal = trace.expectedTotal;
  const snapshot = trace.snapshot;
  const scope = trace.scope;

  const allCaptured = pages.every((page) => page.recordsCaptured === true);
  const totalAuthoritative =
    expectedTotal.value !== null && expectedTotal.basis === "SOURCE_COUNT";
  // Oracle I2: duplicate detection requires a declared-unique key
  // (path + type present, uniqueWithinSnapshot true). The basis does
  // NOT gate it — it only gates the COMPLETE premise STABLE_UNIQUE_KEY.
  const keyUsable =
    keySpec.path !== null &&
    keySpec.type !== null &&
    keySpec.uniqueWithinSnapshot === true;

  // pageRecordCount counts every listed record, captured or not (§9.4).
  let pageRecordCount = 0;
  for (const page of pages) {
    pageRecordCount += page.records.length;
  }

  // M_pages is built from captured pages only: an uncaptured page's
  // record list is not authoritative (§0.2 recordsCaptured).
  // Identity is scoped by the declared key type (see header): within
  // one trace the type is fixed, so this matches the Oracle's
  // raw-string identity exactly.
  const keyType = keySpec.type ?? "";
  const occurrences = new Map<string, { key: string; positions: number[] }>();
  let capturedRecordCount = 0;
  for (let position = 0; position < pages.length; position += 1) {
    const page = pages[position];
    if (page.recordsCaptured !== true) {
      continue;
    }
    for (const record of page.records) {
      capturedRecordCount += 1;
      if (!keyUsable) {
        continue;
      }
      const identity = `${keyType}\n${record.key}`;
      const entry = occurrences.get(identity);
      if (entry === undefined) {
        occurrences.set(identity, { key: record.key, positions: [position] });
      } else {
        entry.positions.push(position);
      }
    }
  }

  let uniqueKeyCount: number | null = null;
  let duplicateKeyCount: number | null = null;
  let countsCompared = false;

  if (keyUsable) {
    const n = capturedRecordCount;
    const u = occurrences.size;
    const d = n - u;
    uniqueKeyCount = u;
    duplicateKeyCount = d;

    // Duplicate keys (F01 same-page / F02 cross-page): one finding per
    // duplicated key, at the second occurrence position. Keys are
    // visited in sorted order so findings are deterministic before
    // the final sort.
    const identities = [...occurrences.keys()].sort();
    for (const identity of identities) {
      const { key, positions } = occurrences.get(identity) as {
        key: string;
        positions: number[];
      };
      if (positions.length < 2) {
        continue;
      }
      const sortedPositions = [...positions].sort((a, b) => a - b);
      const secondPosition = sortedPositions[1];
      const pagesSeen = [...new Set(sortedPositions)].sort((a, b) => a - b);
      const fingerprint = sha256Hex(key);
      if (pagesSeen.length === 1) {
        findings.push(
          finding({
            code: "DUPLICATE_KEY_SAME_PAGE",
            pageIndex: secondPosition,
            keyFingerprint: fingerprint,
            fieldPath: `/pages/${secondPosition}/records`,
            expected: "each key at most once per page",
            actual: `key occurs ${positions.length} times on page ${secondPosition}`,
            family: "F01",
            message: `key occurs ${positions.length} times on page ${secondPosition}`,
          }),
        );
      } else {
        findings.push(
          finding({
            code: "DUPLICATE_KEY_CROSS_PAGE",
            pageIndex: secondPosition,
            keyFingerprint: fingerprint,
            fieldPath: `/pages/${secondPosition}/records`,
            expected: "each key at most once across all pages",
            actual:
              `key occurs ${positions.length} times across pages ` +
              `[${pagesSeen.join(", ")}]`,
            family: "F02",
            message:
              `key occurs ${positions.length} times across pages ` +
              `[${pagesSeen.join(", ")}]`,
          }),
        );
      }
    }

    // F03 (Oracle I10, §12.1): a duplicate substituting for a missing
    // record — unique keys equal the authoritative total while the
    // captured row count does not.
    const value = expectedTotal.value;
    if (
      d > 0 &&
      totalAuthoritative &&
      value !== null &&
      u === value &&
      n !== value
    ) {
      findings.push(
        finding({
          code: "DUPLICATE_SUBSTITUTES_MISSING",
          pageIndex: null,
          keyFingerprint: "",
          fieldPath: "/expectedTotal/value",
          expected: `page rows == unique keys == ${value}`,
          actual: `page rows ${n}, unique keys ${u}`,
          family: "F03",
          message:
            "unique keys equal the expected total but a duplicate row " +
            "substitutes for a real record",
        }),
      );
    }

    // Count comparisons (Oracle I5): only when every page is captured
    // and the total is authoritative; otherwise the gap is a premise,
    // not a contradiction.
    if (allCaptured && totalAuthoritative && value !== null) {
      countsCompared = true;
      if (n !== value) {
        findings.push(
          finding({
            code: "COUNT_MISMATCH",
            pageIndex: null,
            keyFingerprint: "",
            fieldPath: "/expectedTotal/value",
            expected: `page record count == ${value}`,
            actual: `page record count ${n}`,
            family: "",
            message: `page record count ${n} != expected total ${value}`,
          }),
        );
      }
      if (u !== value) {
        findings.push(
          finding({
            code: "COUNT_MISMATCH",
            pageIndex: null,
            keyFingerprint: "",
            fieldPath: "/expectedTotal/value",
            expected: `unique key count == ${value}`,
            actual: `unique key count ${u}`,
            family: "",
            message: `unique key count ${u} != expected total ${value}`,
          }),
        );
      }
    }
  }

  // Scope / snapshot binding: present-but-unequal is a contradiction
  // (INCOMPLETE); a missing side is a premise gap, not a finding
  // (TRACE_CONTRACT §8 decision 10).
  const scopeSha = scope.sha256 ?? null;
  const snapshotScopeSha = snapshot.scopeSha256;
  const totalScopeSha = expectedTotal.scopeSha256;
  const scopePairs: Array<{
    left: string | null;
    right: string | null;
    fieldPath: string;
    leftName: string;
  }> = [
    {
      left: scopeSha,
      right: snapshotScopeSha,
      fieldPath: "/snapshot/scopeSha256",
      leftName: "scope.sha256",
    },
    {
      left: scopeSha,
      right: totalScopeSha,
      fieldPath: "/expectedTotal/scopeSha256",
      leftName: "scope.sha256",
    },
    {
      left: snapshotScopeSha,
      right: totalScopeSha,
      fieldPath: "/expectedTotal/scopeSha256",
      leftName: "snapshot.scopeSha256",
    },
  ];
  for (const pair of scopePairs) {
    if (
      pair.left !== null &&
      pair.right !== null &&
      pair.left !== pair.right
    ) {
      findings.push(
        finding({
          code: "SCOPE_MISMATCH",
          pageIndex: null,
          keyFingerprint: "",
          fieldPath: pair.fieldPath,
          expected: `equal to ${pair.leftName} ${pair.left}`,
          actual: pair.right,
          family: "",
          message:
            `scope fingerprint ${pair.right} at ${pair.fieldPath} ` +
            `does not equal ${pair.leftName} ${pair.left}`,
        }),
      );
    }
  }
  const snapshotId = snapshot.id;
  const totalSnapshotId = expectedTotal.snapshotId;
  if (
    snapshotId !== null &&
    totalSnapshotId !== null &&
    snapshotId !== totalSnapshotId
  ) {
    findings.push(
      finding({
        code: "SNAPSHOT_MISMATCH",
        pageIndex: null,
        keyFingerprint: "",
        fieldPath: "/expectedTotal/snapshotId",
        expected: `equal to snapshot.id ${snapshotId}`,
        actual: totalSnapshotId,
        family: "",
        message: "expectedTotal.snapshotId does not equal snapshot.id",
      }),
    );
  }

  findings.sort(compareFindings);
  return {
    findings,
    counts: { pageRecordCount, uniqueKeyCount, duplicateKeyCount },
    keyUsable,
    allCaptured,
    totalAuthoritative,
    countsCompared,
  };
}
