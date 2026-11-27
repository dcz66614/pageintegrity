/**
 * Strict trace validator (P034-T002, PROJECT_BOOK §0, §8, §9.2).
 *
 * Layers, in order (first failure class stops the run; this keeps the
 * result deterministic and fail-closed):
 * 1. Parse layer — `parseJsonStrict`: malformed JSON, duplicate object
 *    properties, over-deep nesting, over-limit string fields (§0.6).
 * 2. Schema layer — the frozen `pageintegrity.trace/v1` JSON Schema
 *    (Draft 2020-12, Ajv strict mode, ajv-formats), compiled from
 *    specs/pageintegrity.trace.v1.schema.json. The schema file is read,
 *    never modified, by this module.
 * 3. Cross-field layer — the §5 rules the schema cannot express and this
 *    task owns: `run.finishedAt >= run.startedAt`, cross-page record
 *    total ≤ 100,000 (§0.6), per-page `pageSha256` recomputation
 *    (§8.1: the digest must equal the JCS SHA-256 of the page's ordered
 *    `(key,rowSha256)` list), `pageSha256` null/non-null consistency with
 *    `recordsCaptured` (§0.2), and PLAIN-cursor credential/URL scanning
 *    (§0.2, TRACE_CONTRACT §8.3 — including protocol-relative URLs, which
 *    the schema does not catch; see F5 in VALIDATOR_NOTES.md).
 *
 * What this validator does NOT do (other tasks own it):
 * - Page-index continuity, cursor-chain closure, hasMore/returnCursor
 *   consistency, cycles, duplicate pages (§0.4 rules 2–7) → T005.
 * - Duplicate keys across pages, expectedTotal binding, snapshot/scope
 *   binding (§0.5, §8.2) → T006.
 * - Output-file checks (BOM/blank lines, file SHA-256, recordCount,
 *   multiset comparison, rowSha256 recomputation from full records)
 *   → T007. The full record content is not in the trace, so rowSha256
 *   cannot be recomputed here; pageSha256 can, and is.
 * - The three-state verdict → T008. This module only reports validation
 *   errors (input is INVALID_INPUT) and premise conditions (ProofCondition
 *   per §9.1) for the engine to consume.
 *
 * Digest comparison is exact string equality on lowercase hex
 * (TRACE_CONTRACT §8.1). No case normalization, no byte-value comparison.
 * A digest that differs only in case does not match.
 */
import { readFileSync } from "node:fs";
import Ajv2020Import from "ajv/dist/2020.js";
import addFormatsImport from "ajv-formats";
import {
  TRACE_LIMITS,
  type TracePage,
  type TraceV1,
} from "./trace-v1.ts";
import { computePageSha256 } from "../core/hash.ts";
import { canonicalByteSize } from "../core/canonicalize.ts";
import { parseJsonStrict } from "./parse.ts";

/**
 * Minimal structural type for the compiled Ajv validator we use.
 * Ajv's bundled .d.ts files import extensionless subpaths ("./compile")
 * that do not resolve under this tsconfig's `moduleResolution: NodeNext`,
 * so the validator is typed structurally here instead of importing Ajv's
 * own types; the runtime behaviour is unchanged (same Ajv version,
 * same options as the T001 acceptance script).
 */
interface CompiledTraceValidator {
  (data: unknown): boolean;
  errors?:
    | Array<{
        instancePath: string;
        keyword: string;
        message?: string;
        params?: Record<string, unknown>;
      }>
    | null;
}

type Ajv2020Constructor = new (opts?: {
  strict?: boolean;
  strictTuples?: boolean;
  allErrors?: boolean;
}) => { compile(schema: unknown): CompiledTraceValidator };

const Ajv2020 = Ajv2020Import as unknown as Ajv2020Constructor;
const addFormats = addFormatsImport as unknown as (ajv: unknown) => void;

/** One validation finding (PROJECT_BOOK §9.1 Finding). */
export interface ValidationFinding {
  /** Stable machine-readable code (see VALIDATOR_NOTES.md). */
  code: string;
  severity: "error";
  /** JSON Pointer (RFC 6901) of the offending value, "" for the root. */
  fieldPath: string;
  /** Human-readable message (English, stable wording). */
  message: string;
  /** Zero-based page index when the finding is page-scoped. */
  pageIndex?: number;
  /** Expected value (when the check compares against one). */
  expected?: string;
  /** Actual value found. */
  actual?: string;
}

/** One proof-premise condition for the three-state engine (§9.1). */
export interface ProofCondition {
  conditionId: string;
  status: "PASS" | "FAIL" | "UNKNOWN";
  evidenceRefs: string[];
}

/** Record/page counts computed from a schema-valid trace. */
export interface TraceCounts {
  pageCount: number;
  pageRecordCount: number;
}

/** Result of `validateTrace` / `validateTraceText` / `validateTraceBytes`. */
export interface TraceValidation {
  /** True iff no validation error was found (INVALID_INPUT iff false). */
  valid: boolean;
  /** Validation errors; empty when valid. */
  errors: ValidationFinding[];
  /**
   * COMPLETE-premise conditions (§0.5) evaluated from the trace. Only
   * populated for schema-valid traces; a FAIL here is a missing premise
   * (the engine maps it to UNPROVABLE), not an input error.
   */
  premises: ProofCondition[];
  counts: TraceCounts;
}

/** Result of `validateOutputSize`. */
export interface OutputSizeCheck {
  /** Output file size in bytes. */
  bytes: number;
  /** True iff bytes ≤ 128 MiB (§0.6). */
  withinLimit: boolean;
  /** Present when the file exceeds the limit. */
  error?: ValidationFinding;
}

/** Result of `checkCanonicalRecordSize`. */
export interface RecordSizeCheck {
  /** JCS canonical byte length of the record. */
  bytes: number;
  /** True iff bytes ≤ 1 MiB (§0.6). */
  withinLimit: boolean;
}

/** PLAIN-cursor value patterns that mark credential/URL material. */
const CURSOR_REJECTIONS: Array<{ pattern: RegExp; reason: string }> = [
  {
    // Any scheme:// URL (the schema rejects these too; re-checked here
    // so the validator is self-contained for the credential class).
    pattern: /[A-Za-z][A-Za-z0-9+.-]*:\/\//,
    reason: "value contains a URL with a scheme",
  },
  {
    // Protocol-relative URL (F5: the schema does NOT catch this).
    pattern: /^\/\//,
    reason: "value is a protocol-relative URL",
  },
  {
    pattern: /authorization/i,
    reason: "value contains an Authorization header name",
  },
  {
    pattern: /cookie/i,
    reason: "value contains a Cookie header name",
  },
  {
    pattern: /secret/i,
    reason: "value contains a secret marker",
  },
  {
    pattern: /password/i,
    reason: "value contains a password marker",
  },
  {
    // Credential query-string parameters, e.g. ?api_key=…&access_token=….
    pattern: /(^|[?&;])(api[-_]?key|access[-_]?token|passwd)(=|:)/i,
    reason: "value contains a credential query parameter",
  },
  {
    pattern: /^bearer\s/i,
    reason: "value starts with a Bearer token prefix",
  },
];

let cachedValidate: CompiledTraceValidator | null = null;

/**
 * Compile the frozen trace schema once (Ajv 2020 strict mode, ajv-formats;
 * same settings as the T001 acceptance script). Throws if the schema file
 * cannot be read or compiled.
 */
function getSchemaValidator(): CompiledTraceValidator {
  if (cachedValidate !== null) {
    return cachedValidate;
  }
  const schemaUrl = new URL(
    "../../specs/pageintegrity.trace.v1.schema.json",
    import.meta.url,
  );
  const schema = JSON.parse(readFileSync(schemaUrl, "utf8")) as unknown;
  const ajv = new Ajv2020({ strict: true, strictTuples: false, allErrors: true });
  addFormats(ajv);
  cachedValidate = ajv.compile(schema);
  return cachedValidate;
}

function errorFinding(
  code: string,
  fieldPath: string,
  message: string,
  extra?: Partial<ValidationFinding>,
): ValidationFinding {
  return { code, severity: "error", fieldPath, message, ...extra };
}

function emptyCounts(): TraceCounts {
  return { pageCount: 0, pageRecordCount: 0 };
}

function invalidResult(
  errors: ValidationFinding[],
): TraceValidation {
  return { valid: false, errors, premises: [], counts: emptyCounts() };
}

/**
 * Scan one PLAIN cursor value for URL/credential material. Returns the
 * finding, or null when the value is clean. SHA256-encoded cursors are
 * opaque digests and are never scanned.
 */
export function scanPlainCursor(
  value: string,
  fieldPath: string,
  pageIndex: number,
): ValidationFinding | null {
  for (const { pattern, reason } of CURSOR_REJECTIONS) {
    if (pattern.test(value)) {
      return errorFinding(
        "CURSOR_CREDENTIAL",
        fieldPath,
        `PLAIN cursor value rejected: ${reason}`,
        { pageIndex, actual: value },
      );
    }
  }
  return null;
}

function checkTimestamps(trace: TraceV1): ValidationFinding[] {
  const started = Date.parse(trace.run.startedAt);
  const finished = Date.parse(trace.run.finishedAt);
  if (Number.isNaN(started) || Number.isNaN(finished)) {
    return [
      errorFinding(
        "TIMESTAMP_UNPARSEABLE",
        "/run",
        "run.startedAt or run.finishedAt is not a parseable UTC timestamp",
        {
          expected: "ISO-8601 UTC",
          actual: `${trace.run.startedAt} / ${trace.run.finishedAt}`,
        },
      ),
    ];
  }
  if (finished < started) {
    return [
      errorFinding(
        "FINISHED_BEFORE_STARTED",
        "/run/finishedAt",
        "run.finishedAt is earlier than run.startedAt (§0.2)",
        { expected: `>= ${trace.run.startedAt}`, actual: trace.run.finishedAt },
      ),
    ];
  }
  return [];
}

function checkPageDigests(trace: TraceV1): ValidationFinding[] {
  const errors: ValidationFinding[] = [];
  for (const page of trace.pages) {
    const base = `/pages/${page.index}`;
    if (page.recordsCaptured === false && page.pageSha256 !== null) {
      errors.push(
        errorFinding(
          "PAGE_SHA256_UNEXPECTED",
          `${base}/pageSha256`,
          "pageSha256 must be null when the page records were not captured (§0.2)",
          { pageIndex: page.index, actual: page.pageSha256 },
        ),
      );
      continue;
    }
    if (page.recordsCaptured === true && page.pageSha256 === null) {
      errors.push(
        errorFinding(
          "PAGE_SHA256_MISSING",
          `${base}/pageSha256`,
          "pageSha256 must be present when the page records were captured (§0.2)",
          { pageIndex: page.index, actual: "null" },
        ),
      );
      continue;
    }
    if (page.recordsCaptured === true && page.pageSha256 !== null) {
      const recomputed = computePageSha256(page);
      if (recomputed !== page.pageSha256) {
        errors.push(
          errorFinding(
            "PAGE_SHA256_MISMATCH",
            `${base}/pageSha256`,
            "pageSha256 does not equal the JCS SHA-256 of the page's ordered (key,rowSha256) list (§8.1)",
            {
              pageIndex: page.index,
              expected: page.pageSha256,
              actual: recomputed,
            },
          ),
        );
      }
    }
  }
  return errors;
}

function checkCursors(trace: TraceV1): ValidationFinding[] {
  const errors: ValidationFinding[] = [];
  for (const page of trace.pages) {
    for (const [field, cursor] of [
      ["requestCursor", page.requestCursor],
      ["returnCursor", page.returnCursor],
    ] as const) {
      if (cursor !== null && cursor.encoding === "PLAIN") {
        const finding = scanPlainCursor(
          cursor.value,
          `/pages/${page.index}/${field}/value`,
          page.index,
        );
        if (finding !== null) {
          errors.push(finding);
        }
      }
    }
  }
  return errors;
}

function checkTotals(trace: TraceV1): {
  errors: ValidationFinding[];
  counts: TraceCounts;
} {
  let total = 0;
  for (const page of trace.pages) {
    total += page.records.length;
  }
  const counts: TraceCounts = {
    pageCount: trace.pages.length,
    pageRecordCount: total,
  };
  if (total > TRACE_LIMITS.maxRecords) {
    return {
      errors: [
        errorFinding(
          "TOTAL_RECORDS_EXCEEDED",
          "/pages",
          `cross-page record total exceeds the §0.6 limit of ${TRACE_LIMITS.maxRecords}`,
          {
            expected: `<= ${TRACE_LIMITS.maxRecords}`,
            actual: String(total),
          },
        ),
      ],
      counts,
    };
  }
  return { errors: [], counts };
}

/**
 * COMPLETE-premise conditions (§0.5) visible in the trace itself.
 * A FAIL here means a proof premise is missing — the three-state engine
 * (T008) maps it to UNPROVABLE, never to COMPLETE. It is not an input
 * error: a schema-valid trace with missing premises is still valid input.
 */
function evaluatePremises(trace: TraceV1): ProofCondition[] {
  const condition = (
    conditionId: string,
    ok: boolean,
    evidenceRefs: string[],
  ): ProofCondition => ({
    conditionId,
    status: ok ? "PASS" : "FAIL",
    evidenceRefs,
  });
  const key = trace.key;
  return [
    // TRACE_CONTRACT §8 decision 10: an omitted scope.sha256 means the
    // three fingerprints cannot be shown identical, so COMPLETE is
    // unattainable; the verdict caps at UNPROVABLE.
    condition(
      "scope.sha256-present",
      trace.scope.sha256 !== undefined,
      trace.scope.sha256 !== undefined ? ["/scope/sha256"] : [],
    ),
    condition(
      "expectedTotal.value-present",
      trace.expectedTotal.value !== null,
      ["/expectedTotal/value"],
    ),
    condition(
      "expectedTotal.basis-source-count",
      trace.expectedTotal.basis === "SOURCE_COUNT",
      ["/expectedTotal/basis"],
    ),
    condition(
      "snapshot.id-present",
      trace.snapshot.id !== null,
      ["/snapshot/id"],
    ),
    condition(
      "snapshot.kind-known",
      trace.snapshot.kind !== "UNKNOWN",
      ["/snapshot/kind"],
    ),
    condition(
      "key.present",
      key.path !== null && key.type !== null && key.encoding !== null,
      ["/key/path", "/key/type", "/key/encoding"],
    ),
    condition(
      "key.uniqueWithinSnapshot",
      key.uniqueWithinSnapshot === true,
      ["/key/uniqueWithinSnapshot"],
    ),
    condition(
      "key.uniquenessBasis-trusted",
      key.uniquenessBasis === "SOURCE_CONSTRAINT" ||
        key.uniquenessBasis === "SOURCE_CONTRACT",
      ["/key/uniquenessBasis"],
    ),
    condition(
      "capture.mode-instrumented",
      trace.capture.mode === "INSTRUMENTED",
      ["/capture/mode"],
    ),
    condition(
      "pages.recordsCaptured-all",
      trace.pages.every((page: TracePage) => page.recordsCaptured === true),
      trace.pages.map((page: TracePage) => `/pages/${page.index}/recordsCaptured`),
    ),
  ];
}

/**
 * Validate a parsed trace value (PROJECT_BOOK §9.2 `validateTrace`).
 * Runs the schema layer, then the cross-field layer, then evaluates
 * COMPLETE premises. Returns `valid: false` (INVALID_INPUT) on any
 * validation error. Never throws for invalid input; throws only when
 * the frozen schema file cannot be read or compiled.
 */
export function validateTrace(input: unknown): TraceValidation {
  const validate = getSchemaValidator();
  const schemaOk = validate(input);
  if (!schemaOk) {
    const errors = (validate.errors ?? []).map((e) =>
      errorFinding(
        "SCHEMA_VIOLATION",
        e.instancePath,
        `schema violation (${e.keyword}): ${e.message ?? ""}`.trim(),
        {
          expected: e.params !== undefined ? JSON.stringify(e.params) : undefined,
        },
      ),
    );
    return invalidResult(
      errors.length > 0
        ? errors
        : [
            errorFinding(
              "SCHEMA_VIOLATION",
              "",
              "input does not match the pageintegrity.trace/v1 schema",
            ),
          ],
    );
  }
  const trace = input as TraceV1;
  const errors: ValidationFinding[] = [
    ...checkTimestamps(trace),
    ...checkPageDigests(trace),
    ...checkCursors(trace),
  ];
  const totals = checkTotals(trace);
  errors.push(...totals.errors);
  return {
    valid: errors.length === 0,
    errors,
    premises: evaluatePremises(trace),
    counts: totals.counts,
  };
}

/**
 * Validate trace JSON text: parse layer first, then `validateTrace`.
 * Malformed JSON, duplicate properties, over-deep nesting, and over-limit
 * strings are INVALID_INPUT with a parse-layer code.
 */
export function validateTraceText(text: string): TraceValidation {
  const parsed = parseJsonStrict(text);
  if (!parsed.ok) {
    return invalidResult([
      errorFinding(parsed.error.code, parsed.error.path, parsed.error.message, {
        actual: `offset ${parsed.error.offset}`,
      }),
    ]);
  }
  return validateTrace(parsed.value);
}

/**
 * Validate trace JSON bytes: the bytes must be valid UTF-8 (§0.6: trace
 * file is UTF-8 JSON), then `validateTraceText` applies.
 */
export function validateTraceBytes(bytes: Uint8Array): TraceValidation {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return invalidResult([
      errorFinding("PARSE_ERROR", "", "input is not valid UTF-8"),
    ]);
  }
  return validateTraceText(text);
}

/**
 * Check an output file's byte size against the §0.6 limit of 128 MiB.
 * This is a size check only; content checks (BOM, blank lines, file
 * SHA-256, recordCount, multiset comparison) belong to T007.
 */
export function validateOutputSize(outputBytes: Uint8Array): OutputSizeCheck {
  const bytes = outputBytes.length;
  if (bytes > TRACE_LIMITS.maxOutputBytes) {
    return {
      bytes,
      withinLimit: false,
      error: errorFinding(
        "OUTPUT_TOO_LARGE",
        "/output",
        `output file exceeds the §0.6 limit of ${TRACE_LIMITS.maxOutputBytes} bytes`,
        {
          expected: `<= ${TRACE_LIMITS.maxOutputBytes}`,
          actual: String(bytes),
        },
      ),
    };
  }
  return { bytes, withinLimit: true };
}

/**
 * Check one full record's JCS canonical byte size against the §0.6 limit
 * of 1 MiB. Used by the output audit (T007); the trace itself carries
 * only (key,rowSha256) pairs, so this cannot be evaluated from the trace.
 * Throws TypeError for non-JSON input.
 */
export function checkCanonicalRecordSize(record: unknown): RecordSizeCheck {
  const bytes = canonicalByteSize(record);
  return { bytes, withinLimit: bytes <= TRACE_LIMITS.maxRecordBytes };
}
