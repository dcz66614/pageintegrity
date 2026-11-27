/**
 * Three-state verdict engine (P034-T008, PROJECT_BOOK §0.5, §8.4, §9.1).
 *
 * Priority, anchored to PROJECT_BOOK §8.4 and the Oracle rule table
 * (oracle/ORACLE_CONTRACT.md §4.10):
 * 1. Any finding is deterministic counter-evidence → INCOMPLETE. A
 *    concrete contradiction beats any premise gap.
 * 2. With no finding, every COMPLETE premise is checked. Any premise
 *    FAIL or UNKNOWN → UNPROVABLE.
 * 3. Only when every premise holds is COMPLETE allowed.
 *
 * Fail-closed iron rule (§0.5): expectedTotal.value null,
 * snapshot.kind UNKNOWN / snapshot.id null, no stable unique key, or
 * any page not fully captured must never yield COMPLETE. This engine
 * never reports COMPLETE when a premise is missing or a BLOCKING
 * finding exists; the S0 fail-closed test
 * (`test_no_integrity_oracle_never_complete`, IMPLEMENTATION_PLAN
 * §4.4) exercises exactly these variants against `auditBundle`.
 *
 * Proof conditions: the Oracle's 11-condition list
 * (ORACLE_CONTRACT §4.10), in the Oracle's order, with the Oracle's
 * messages verbatim. `evidenceRefs` is a TS addition (the Oracle
 * leaves it empty): each condition names the field paths that decide
 * it, so a UI can link a condition to its evidence
 * (PROJECT_BOOK §7.1). Parity with the Oracle is defined on
 * (conditionId, status) — evidenceRefs are not compared.
 *
 * Rendered strings (PROJECT_BOOK §9.1 Finding `expected`/`actual`/
 * `message`, and proof-condition `message`) are NOT required to match
 * the Oracle byte-for-byte: the Oracle renders JSON numbers as floats
 * ("5.0") and digest lists with Python repr, while this side renders
 * integral numbers as JSON integers ("5") and digest lists as JSON
 * arrays, and renders cursors in JCS canonical form. Parity is
 * defined on the semantic fields (code, pageIndex, fieldPath, family,
 * keyFingerprint) + counts + artifact hashes (see the report schema
 * and scripts/check-verdict-parity.mjs).
 *
 * Pure function: no I/O, no clock, no randomness. Only erasable
 * TypeScript syntax is used.
 */
import type { TraceV1 } from "../contract/trace-v1.ts";

/** The three audit verdicts (PROJECT_BOOK §0.5). */
export type Verdict = "COMPLETE" | "INCOMPLETE" | "UNPROVABLE";

/** A report verdict, including the separate INVALID_INPUT path (§0.2). */
export type AuditOutcome = Verdict | "INVALID_INPUT";

/** One report finding, in the PROJECT_BOOK §9.1 Finding shape. */
export interface ReportFinding {
  /** Stable finding code (e.g. `CURSOR_CYCLE`, `COUNT_MISMATCH`). */
  code: string;
  /** Always `BLOCKING` for verdict-relevant findings (§8.4). */
  severity: "BLOCKING";
  /** Earliest page index at which the anomaly is observable; null for non-page findings. */
  pageIndex: number | null;
  /** SHA-256 hex of the normalized key; "" for findings without a key. */
  keyFingerprint: string;
  /** JSON Pointer of the offending field (e.g. `/pages/1/requestCursor`). */
  fieldPath: string;
  /** What the rule requires at that field. */
  expected: string;
  /** What the trace actually carries at that field. */
  actual: string;
  /** Fault family F01–F12, or "" for codes with no T003 family. */
  family: string;
  /** Human-readable description of the anomaly. */
  message: string;
}

/** One COMPLETE premise (PROJECT_BOOK §9.1 ProofCondition). */
export interface VerdictProofCondition {
  conditionId: string;
  status: "PASS" | "FAIL" | "UNKNOWN";
  /** Field paths that decide this condition (TS addition; the Oracle leaves this empty). */
  evidenceRefs: string[];
  message: string;
}

/**
 * Everything the engine needs beyond the trace and the findings
 * (mirrors the Oracle's `VerdictInputs`, ORACLE_CONTRACT §4.10).
 * All flags come from the T006/T007 analyzers; this module never
 * recomputes them from raw records.
 */
export interface VerdictInputs {
  /** A stable unique key exists for duplicate detection (Oracle I2). */
  keyUsable: boolean;
  /** Every page has `recordsCaptured = true`. */
  allCaptured: boolean;
  /** `expectedTotal.value` non-null and `basis = SOURCE_COUNT`. */
  totalAuthoritative: boolean;
  /** The count comparison against the authoritative total actually ran. */
  countsCompared: boolean;
  /** The trace declares an output file (`output.path` non-null). */
  outputProvided: boolean;
  /** Output bytes were supplied for audit. */
  outputBytesPresent: boolean;
  /** The (key,rowSha256) multiset comparison against the pages ran. */
  outputMultisetCompared: boolean;
}

/** Result of `deriveVerdict`: the verdict plus its evidence. */
export interface VerdictResult {
  verdict: Verdict;
  /** The 11 COMPLETE premises, in the Oracle's order. */
  proofConditions: VerdictProofCondition[];
  /** Conditional-conclusion statements (non-empty only for COMPLETE). */
  assumptions: string[];
  /** One line per non-PASS condition: `${conditionId}: ${message}`. */
  limitations: string[];
}

/** Chain finding codes (§0.4 rules 2–7; ORACLE_CONTRACT §4.7). */
const CHAIN_CODES = new Set([
  "PAGE_INDEX_GAP",
  "CURSOR_MISMATCH",
  "CURSOR_CYCLE",
  "DUPLICATE_PAGE",
  "EARLY_TERMINATION",
  "HASMORE_WITHOUT_CURSOR",
  "CHAIN_NOT_CLOSED",
]);

/** Multiset finding codes that falsify OUTPUT_EQUALS_PAGE_MULTISET. */
const OUTPUT_MULTISET_CODES = new Set([
  "OUTPUT_MISSING_RECORD",
  "OUTPUT_EXTRA_RECORD",
  "OUTPUT_ROW_CHANGED",
  "PAGE_OUTPUT_MULTIPLICITY_MISMATCH",
]);

/** File-claim finding codes that falsify OUTPUT_FILE_VERIFIED. */
const OUTPUT_FILE_MISMATCH_CODES = new Set([
  "OUTPUT_SHA256_MISMATCH",
  "OUTPUT_RECORD_COUNT_MISMATCH",
]);

function condition(
  conditionId: string,
  ok: boolean | null,
  message: string,
  evidenceRefs: string[],
): VerdictProofCondition {
  return {
    conditionId,
    status: ok === true ? "PASS" : ok === false ? "FAIL" : "UNKNOWN",
    evidenceRefs,
    message,
  };
}

/**
 * Derive the three-state verdict from a validated trace, the combined
 * findings of T005 (cursor chain), T006 (key multiset) and T007
 * (output audit), and the suspension flags (PROJECT_BOOK §9.2
 * `deriveVerdict`). The input trace must already be validated
 * (T002); this module never re-parses JSON and never reports
 * INVALID_INPUT — that is a separate path in `auditBundle`
 * (report.ts), never a verdict value (§0.2).
 */
export function deriveVerdict(
  trace: TraceV1,
  findings: ReadonlyArray<ReportFinding>,
  inputs: VerdictInputs,
): VerdictResult {
  const scope = trace.scope;
  const snapshot = trace.snapshot;
  const key = trace.key;
  const expectedTotal = trace.expectedTotal;
  const output = trace.output;

  const conditions: VerdictProofCondition[] = [];
  conditions.push(
    condition(
      "TRACE_STRUCTURE_VALID",
      true,
      "trace passed strict parsing, frozen-schema and cross-field checks",
      [],
    ),
  );
  conditions.push(
    condition(
      "CAPTURE_INSTRUMENTED",
      trace.capture.mode === "INSTRUMENTED",
      "capture.mode must be INSTRUMENTED for a COMPLETE verdict",
      ["/capture/mode"],
    ),
  );

  const scopeSha = scope.sha256 ?? null;
  const snapshotScope = snapshot.scopeSha256;
  const totalScope = expectedTotal.scopeSha256;
  const scopeBound =
    scopeSha !== null &&
    snapshotScope !== null &&
    totalScope !== null &&
    scopeSha === snapshotScope &&
    scopeSha === totalScope;
  conditions.push(
    condition(
      "SCOPE_BOUND",
      scopeBound,
      "scope.sha256, snapshot.scopeSha256 and expectedTotal.scopeSha256 " +
        "must be present and identical (a missing scope.sha256 caps the " +
        "verdict at UNPROVABLE)",
      ["/scope/sha256", "/snapshot/scopeSha256", "/expectedTotal/scopeSha256"],
    ),
  );

  const snapshotBound =
    (snapshot.kind === "SOURCE_SNAPSHOT" ||
      snapshot.kind === "IMMUTABLE_EXPORT") &&
    snapshot.id !== null &&
    snapshot.id !== "";
  conditions.push(
    condition(
      "SNAPSHOT_BOUND",
      snapshotBound,
      "snapshot.kind must be SOURCE_SNAPSHOT or IMMUTABLE_EXPORT with a non-null id",
      ["/snapshot/kind", "/snapshot/id"],
    ),
  );

  const totalBound =
    expectedTotal.value !== null &&
    expectedTotal.basis === "SOURCE_COUNT" &&
    expectedTotal.snapshotId !== null &&
    expectedTotal.snapshotId === snapshot.id &&
    expectedTotal.scopeSha256 !== null &&
    expectedTotal.scopeSha256 === scopeSha;
  conditions.push(
    condition(
      "EXPECTED_TOTAL_BOUND_TO_SNAPSHOT",
      totalBound,
      "expectedTotal must be a SOURCE_COUNT value bound to the same " +
        "snapshot id and scope fingerprint",
      [
        "/expectedTotal/value",
        "/expectedTotal/basis",
        "/expectedTotal/snapshotId",
        "/expectedTotal/scopeSha256",
      ],
    ),
  );

  const stableKey =
    key.path !== null &&
    key.type !== null &&
    key.encoding !== null &&
    key.uniqueWithinSnapshot === true &&
    (key.uniquenessBasis === "SOURCE_CONSTRAINT" ||
      key.uniquenessBasis === "SOURCE_CONTRACT");
  conditions.push(
    condition(
      "STABLE_UNIQUE_KEY",
      stableKey,
      "a stable unique key must exist, declared unique within the " +
        "snapshot on a SOURCE_CONSTRAINT or SOURCE_CONTRACT basis",
      [
        "/key/path",
        "/key/type",
        "/key/encoding",
        "/key/uniqueWithinSnapshot",
        "/key/uniquenessBasis",
      ],
    ),
  );

  conditions.push(
    condition(
      "RECORDS_FULLY_CAPTURED",
      inputs.allCaptured,
      "every page must have recordsCaptured=true",
      trace.pages.map((page) => `/pages/${page.index}/recordsCaptured`),
    ),
  );

  const chainFindings = findings.filter((f) => CHAIN_CODES.has(f.code));
  const chainOk = chainFindings.length === 0;
  conditions.push(
    condition(
      "PAGE_CHAIN_CLOSED",
      chainOk,
      "page indices continuous, cursor chain linked and closed, " +
        "no cycles, no duplicate pages, no early termination",
      chainOk
        ? []
        : [...new Set(chainFindings.map((f) => f.fieldPath))].sort(),
    ),
  );

  let countsOk: boolean | null;
  if (inputs.countsCompared) {
    countsOk = !findings.some((f) => f.code === "COUNT_MISMATCH");
  } else {
    countsOk = null; // suspended: the evidence was not available
  }
  conditions.push(
    condition(
      "COUNTS_MATCH_EXPECTED_TOTAL",
      countsOk,
      "page record count and unique key count must both equal the " +
        "authoritative expected total",
      inputs.countsCompared ? ["/expectedTotal/value"] : [],
    ),
  );

  let multisetOk: boolean | null;
  if (inputs.outputMultisetCompared) {
    multisetOk = !findings.some((f) => OUTPUT_MULTISET_CODES.has(f.code));
  } else {
    multisetOk = null;
  }
  conditions.push(
    condition(
      "OUTPUT_EQUALS_PAGE_MULTISET",
      multisetOk,
      "the output (key,rowSha256) multiset must equal the page multiset",
      inputs.outputMultisetCompared ? ["/output"] : [],
    ),
  );

  let fileOk: boolean | null;
  if (!inputs.outputProvided) {
    fileOk = null; // no output file was declared: premise gap
  } else if (!inputs.outputBytesPresent) {
    fileOk = false; // declared but absent: already an INCOMPLETE finding
  } else {
    const mismatch = findings.some((f) =>
      OUTPUT_FILE_MISMATCH_CODES.has(f.code),
    );
    // The file was audited, but a missing digest/count claim means its
    // identity cannot be fully verified: a premise gap (Oracle I8).
    const claimMissing =
      output.sha256 === null || output.recordCount === null;
    fileOk = !mismatch && !claimMissing;
  }
  conditions.push(
    condition(
      "OUTPUT_FILE_VERIFIED",
      fileOk,
      "the output file must exist, its SHA-256 must match the claim, " +
        "and its record count must match the claim",
      inputs.outputProvided
        ? ["/output/path", "/output/sha256", "/output/recordCount"]
        : [],
    ),
  );

  const assumptions: string[] = [];
  const limitations: string[] = [];
  for (const c of conditions) {
    if (c.status !== "PASS") {
      limitations.push(`${c.conditionId}: ${c.message}`);
    }
  }
  let verdict: Verdict;
  if (findings.length > 0) {
    verdict = "INCOMPLETE";
  } else if (
    conditions.some((c) => c.status === "FAIL" || c.status === "UNKNOWN")
  ) {
    verdict = "UNPROVABLE";
  } else {
    verdict = "COMPLETE";
    assumptions.push(
      "条件性结论：依赖来源快照、总量和唯一键声明。" +
        "The verdict proves coverage under the contract's assumptions; " +
        "it does not prove the source data itself is correct, nor that " +
        "the trace author did not forge the input.",
    );
  }
  return { verdict, proofConditions: conditions, assumptions, limitations };
}
