/**
 * Audit orchestration and `pageintegrity.report/v1` builder (P034-T008,
 * PROJECT_BOOK §9.2 `auditBundle`, §9.4).
 *
 * `auditBundle(traceBytes, outputBytes)` runs the layers in order —
 * strict parse, frozen-schema structure, cross-field rules (T002),
 * page-chain analysis (T005), key-multiset analysis (T006), output
 * audit (T007) — then derives the three-state verdict (verdict.ts)
 * and builds a `pageintegrity.report/v1` report. The report shape
 * mirrors the Oracle's `audit_bundle`
 * (oracle/python/pageintegrity_oracle/audit.py) field for field, so
 * TS and Oracle reports agree on verdict, findings, counts and
 * artifact hashes for the same input bytes.
 *
 * INVALID_INPUT is a separate path, never a verdict (§0.2): a trace
 * that fails parsing/structure/cross-field checks, or an output file
 * that cannot be parsed or exceeds a §0.6 limit, yields a report
 * with verdict `INVALID_INPUT`, null counts, no proof conditions, and
 * the validation errors as findings. The CLI exit-code mapping
 * (PROJECT_BOOK §9.3) is COMPLETE 0, INCOMPLETE 1, UNPROVABLE 2,
 * INVALID_INPUT 3, INTERNAL_ERROR 4 (`verdictExitCode`).
 *
 * INPUT_LIMIT_EXCEEDED mapping (PROJECT_BOOK §0.6; T002 review O3 /
 * T004 review O4 / T005–T007 review O4): §0.6 names the literal code
 * `INPUT_LIMIT_EXCEEDED` for over-limit returns, but the analyzers
 * emit specific codes (`OUTPUT_TOO_LARGE` / `RECORD_TOO_LARGE` /
 * `TOTAL_RECORDS_EXCEEDED`). Every report carries
 * `limitCodeMapping`, so a consumer can see both the literal §0.6
 * code and the specific code; an INVALID_INPUT finding caused by a
 * limit also names the literal code in its message. The mapping is
 * part of the report schema
 * (specs/pageintegrity.report.v1.schema.json).
 *
 * Known divergence (T007 review O1, recorded honestly — TS/Oracle
 * parity is NOT claimed for non-ASCII key paths): a `key.path`
 * containing a non-ASCII-digit array index (e.g. Arabic-Indic "١")
 * is resolved by the Oracle (`str.isdigit()` + `int()`) and can yield
 * COMPLETE, while this side treats the key as unresolvable
 * (RFC 6901 allows ASCII digits only) and reports INCOMPLETE; a
 * superscript "²" index crashes the Oracle with an uncaught
 * ValueError. No frozen fixture or generated case uses a non-ASCII
 * key path, so S0 parity is unaffected. Every report carries
 * `knownDivergences` with this entry so the limitation travels with
 * the report instead of living only in a review note.
 *
 * Pure function apart from reading its byte arguments: no I/O, no
 * network, no randomness. `generatedAt` is included only when the
 * caller supplies it (the CLI does; tests and the determinism check
 * do not), so the same input bytes give the same report bytes.
 * Only erasable TypeScript syntax is used.
 */
import { parseJsonStrict } from "../contract/parse.ts";
import {
  TRACE_SCHEMA_ID,
  type TraceV1,
} from "../contract/trace-v1.ts";
import {
  validateTrace,
  type ValidationFinding,
} from "../contract/validator.ts";
import { sha256Hex } from "./hash.ts";
import { analyzePageChain } from "./cursor-chain.ts";
import { analyzeKeyMultiset } from "./key-multiset.ts";
import { auditOutput } from "./output-audit.ts";
import { OutputFileError } from "./output-reader.ts";
import {
  deriveVerdict,
  type AuditOutcome,
  type ReportFinding,
  type VerdictInputs,
  type VerdictProofCondition,
} from "./verdict.ts";

/** The report schema identifier (PROJECT_BOOK §9.4). */
export const REPORT_SCHEMA_ID = "pageintegrity.report/v1" as const;

/**
 * The §0.6 literal-code mapping (see the header). `literal` is the
 * code PROJECT_BOOK §0.6 names for over-limit returns; `specific`
 * maps each analyzer-emitted code to what it means. A consumer
 * seeing any specific code in this table should treat the return as
 * `INPUT_LIMIT_EXCEEDED`.
 */
export const INPUT_LIMIT_EXCEEDED_MAPPING = {
  literal: "INPUT_LIMIT_EXCEEDED",
  specific: {
    OUTPUT_TOO_LARGE:
      "output file exceeds 128 MiB (PROJECT_BOOK §0.6)",
    RECORD_TOO_LARGE:
      "a single canonical record exceeds 1 MiB (PROJECT_BOOK §0.6)",
    TOTAL_RECORDS_EXCEEDED:
      "cross-page record total exceeds 100,000 (PROJECT_BOOK §0.6)",
  },
  note: "PROJECT_BOOK §0.6 names the literal code INPUT_LIMIT_EXCEEDED for over-limit returns; the analyzers emit the specific code above. Any specific code in this table is an INPUT_LIMIT_EXCEEDED return.",
} as const;

/** Specific input codes that are over-limit returns (§0.6). */
const LIMIT_CODES = new Set(Object.keys(INPUT_LIMIT_EXCEEDED_MAPPING.specific));

/**
 * Known TS/Oracle divergences, carried in every report (see the
 * header). T007 review O1: the Oracle's `resolve_pointer` accepts
 * non-ASCII-digit array indices; this side (RFC 6901) does not.
 */
export const KNOWN_DIVERGENCES = [
  {
    id: "ORACLE-NON-ASCII-KEY-PATH",
    summary:
      "Oracle resolve_pointer accepts non-ASCII-digit array indices; TS (RFC 6901) does not.",
    detail:
      "A key.path containing a non-ASCII-digit array index (e.g. Arabic-Indic '١') is resolved by the Oracle (str.isdigit() + int()) and can yield COMPLETE, while the TS implementation treats the key as unresolvable (fail-closed) and reports INCOMPLETE. A superscript '²' index crashes the Oracle with an uncaught ValueError. No frozen fixture or generated case uses a non-ASCII key path, so S0 parity is unaffected; TS/Oracle parity is NOT claimed for non-ASCII key paths. Oracle hardening required before real-world use (T007 review O1).",
  },
] as const;

/** The §9.4 report counts. */
export interface ReportCounts {
  pageCount: number | null;
  pageRecordCount: number | null;
  uniqueKeyCount: number | null;
  duplicateKeyCount: number | null;
  outputRecordCount: number | null;
  expectedTotal: number | null;
}

/** Artifact hashes (PROJECT_BOOK §9.4). */
export interface ReportArtifactHashes {
  traceSha256: string | null;
  /** "bytes" when the hash is over the raw input bytes (always, here). */
  traceSha256Kind?: "bytes" | "canonical";
  outputSha256?: string | null;
  outputSha256Claimed?: string | null;
}

/** A `pageintegrity.report/v1` report (PROJECT_BOOK §9.4). */
export interface AuditReport {
  schema: typeof REPORT_SCHEMA_ID;
  verdict: AuditOutcome;
  runId: string | null;
  schemaVersion: typeof TRACE_SCHEMA_ID;
  scopeSha256: string | null;
  snapshot: TraceV1["snapshot"] | null;
  expectedTotal: TraceV1["expectedTotal"] | null;
  counts: ReportCounts;
  proofConditions: VerdictProofCondition[];
  findings: ReportFinding[];
  artifactHashes: ReportArtifactHashes;
  assumptions: string[];
  limitations: string[];
  limitCodeMapping: typeof INPUT_LIMIT_EXCEEDED_MAPPING;
  knownDivergences: typeof KNOWN_DIVERGENCES;
  generatedAt?: string;
}

/** CLI exit codes (PROJECT_BOOK §9.3). */
export const VERDICT_EXIT_CODES: Record<
  AuditOutcome | "INTERNAL_ERROR",
  number
> = {
  COMPLETE: 0,
  INCOMPLETE: 1,
  UNPROVABLE: 2,
  INVALID_INPUT: 3,
  INTERNAL_ERROR: 4,
};

/** Map a report verdict to its CLI exit code (PROJECT_BOOK §9.3). */
export function verdictExitCode(
  outcome: AuditOutcome | "INTERNAL_ERROR",
): number {
  return VERDICT_EXIT_CODES[outcome];
}

/** Deterministic finding order (the Oracle's sort key). */
function compareFindings(a: ReportFinding, b: ReportFinding): number {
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

function nullCounts(): ReportCounts {
  return {
    pageCount: null,
    pageRecordCount: null,
    uniqueKeyCount: null,
    duplicateKeyCount: null,
    outputRecordCount: null,
    expectedTotal: null,
  };
}

/** Append the literal §0.6 code to a limit finding's message. */
function limitMessage(code: string, message: string): string {
  return LIMIT_CODES.has(code)
    ? `${message} [${INPUT_LIMIT_EXCEEDED_MAPPING.literal}]`
    : message;
}

function invalidInputReport(
  findings: ReportFinding[],
  traceBytes: Uint8Array | null,
  generatedAt?: string,
): AuditReport {
  const sorted = [...findings].sort(compareFindings);
  const report: AuditReport = {
    schema: REPORT_SCHEMA_ID,
    verdict: "INVALID_INPUT",
    runId: null,
    schemaVersion: TRACE_SCHEMA_ID,
    scopeSha256: null,
    snapshot: null,
    expectedTotal: null,
    counts: nullCounts(),
    proofConditions: [],
    findings: sorted,
    artifactHashes: {
      traceSha256: traceBytes === null ? null : sha256Hex(traceBytes),
    },
    assumptions: [],
    limitations: ["the trace failed validation; no verdict can be derived"],
    limitCodeMapping: INPUT_LIMIT_EXCEEDED_MAPPING,
    knownDivergences: KNOWN_DIVERGENCES,
  };
  if (generatedAt !== undefined) {
    report.generatedAt = generatedAt;
  }
  return report;
}

function validationFindingToReport(
  error: ValidationFinding,
): ReportFinding {
  return {
    code: error.code,
    severity: "BLOCKING",
    pageIndex: error.pageIndex ?? null,
    keyFingerprint: "",
    fieldPath: error.fieldPath,
    expected: error.expected ?? "",
    actual: error.actual ?? "",
    family: "",
    message: limitMessage(error.code, error.message),
  };
}

/**
 * Audit one (trace.json bytes, output file bytes) bundle
 * (PROJECT_BOOK §9.2 `auditBundle`). `outputBytes` is null when no
 * output file was supplied: a trace that declares an output file then
 * reports OUTPUT_MISSING (INCOMPLETE); a trace that declares none
 * reports the premise gap (UNPROVABLE). `options.generatedAt` is
 * included verbatim when supplied and omitted otherwise, so the same
 * input bytes give the same report bytes.
 */
export function auditBundle(
  traceBytes: Uint8Array,
  outputBytes: Uint8Array | null = null,
  options: { generatedAt?: string } = {},
): AuditReport {
  const generatedAt = options.generatedAt;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(traceBytes);
  } catch {
    return invalidInputReport(
      [
        {
          code: "PARSE_ERROR",
          severity: "BLOCKING",
          pageIndex: null,
          keyFingerprint: "",
          fieldPath: "",
          expected: "",
          actual: "",
          family: "",
          message: "input is not valid UTF-8",
        },
      ],
      traceBytes,
      generatedAt,
    );
  }
  const parsed = parseJsonStrict(text);
  if (!parsed.ok) {
    return invalidInputReport(
      [
        {
          code: parsed.error.code,
          severity: "BLOCKING",
          pageIndex: null,
          keyFingerprint: "",
          fieldPath: parsed.error.path,
          expected: "",
          actual: `offset ${parsed.error.offset}`,
          family: "",
          message: limitMessage(parsed.error.code, parsed.error.message),
        },
      ],
      traceBytes,
      generatedAt,
    );
  }
  const validation = validateTrace(parsed.value);
  if (!validation.valid) {
    return invalidInputReport(
      validation.errors.map(validationFindingToReport),
      traceBytes,
      generatedAt,
    );
  }
  const trace = parsed.value as TraceV1;

  const chainFindings = analyzePageChain(trace);
  const multiset = analyzeKeyMultiset(trace);
  let outputResult;
  try {
    outputResult = auditOutput(trace, outputBytes);
  } catch (error) {
    if (error instanceof OutputFileError) {
      // A malformed or over-limit output file cannot be audited at
      // all (Oracle I7): INVALID_INPUT, fail-closed, no verdict.
      return invalidInputReport(
        [
          {
            code: error.code,
            severity: "BLOCKING",
            pageIndex: null,
            keyFingerprint: "",
            fieldPath: error.fieldPath,
            expected: "",
            actual: "",
            family: "",
            message: limitMessage(error.code, error.message),
          },
        ],
        traceBytes,
        generatedAt,
      );
    }
    throw error;
  }

  const findings: ReportFinding[] = [
    ...chainFindings,
    ...multiset.findings,
    ...outputResult.findings,
  ].sort(compareFindings);
  const inputs: VerdictInputs = {
    keyUsable: multiset.keyUsable,
    allCaptured: multiset.allCaptured,
    totalAuthoritative: multiset.totalAuthoritative,
    countsCompared: multiset.countsCompared,
    outputProvided: outputResult.provided,
    outputBytesPresent: outputResult.bytesPresent,
    outputMultisetCompared: outputResult.multisetCompared,
  };
  const verdict = deriveVerdict(trace, findings, inputs);

  const report: AuditReport = {
    schema: REPORT_SCHEMA_ID,
    verdict: verdict.verdict,
    runId: trace.run.id,
    schemaVersion: TRACE_SCHEMA_ID,
    scopeSha256: trace.scope.sha256 ?? null,
    snapshot: trace.snapshot,
    expectedTotal: trace.expectedTotal,
    counts: {
      pageCount: trace.pages.length,
      pageRecordCount: multiset.counts.pageRecordCount,
      uniqueKeyCount: multiset.counts.uniqueKeyCount,
      duplicateKeyCount: multiset.counts.duplicateKeyCount,
      outputRecordCount: outputResult.recordCount,
      expectedTotal: trace.expectedTotal.value,
    },
    proofConditions: verdict.proofConditions,
    findings,
    artifactHashes: {
      traceSha256: sha256Hex(traceBytes),
      traceSha256Kind: "bytes",
      outputSha256: outputResult.fileSha256,
      outputSha256Claimed: trace.output.sha256,
    },
    assumptions: verdict.assumptions,
    limitations: verdict.limitations,
    limitCodeMapping: INPUT_LIMIT_EXCEEDED_MAPPING,
    knownDivergences: KNOWN_DIVERGENCES,
  };
  if (generatedAt !== undefined) {
    report.generatedAt = generatedAt;
  }
  return report;
}
