/**
 * Final-output-file audit (P034-T007, PROJECT_BOOK §0.6, §8.3, §12).
 *
 * Reconciles the parsed output file against the trace's page records:
 * - file SHA-256 vs `output.sha256` (`OUTPUT_SHA256_MISMATCH`);
 * - parsed record count vs `output.recordCount`
 *   (`OUTPUT_RECORD_COUNT_MISMATCH`);
 * - per-record key extraction via `key.path` + normalization per
 *   `key.type`/`key.encoding` (a record without a usable key is
 *   `OUTPUT_RECORD_KEY_MISSING` and does not enter the output
 *   multiset);
 * - multiset comparison of `M_output(key,rowSha256)` vs
 *   `M_pages(key,rowSha256)` — order changes are not failures;
 *   a missing row is F10 (`OUTPUT_MISSING_RECORD`), an extra row
 *   F11 (`OUTPUT_EXTRA_RECORD`), the same key with changed content
 *   F12 (`OUTPUT_ROW_CHANGED`); any multiset inequality additionally
 *   records `PAGE_OUTPUT_MULTIPLICITY_MISMATCH` (§12.1).
 *
 * The comparison is the Oracle's algorithm verbatim
 * (oracle/python/pageintegrity_oracle/output_audit.py): per key, the
 * page and output digest counters are differenced — a side whose
 * digests are a subset of the other's means missing/extra instances
 * of known rows; digests on both sides that match neither mean the
 * row content changed (one F12 finding per key, not per digest).
 *
 * Suspension (Oracle I5, §0.5): the multiset comparison runs only
 * when a stable unique key exists (`key.path` + `key.type` non-null
 * and `uniqueWithinSnapshot = true`, Oracle I2) AND every page is
 * captured. Otherwise the comparison is SUSPENDED, not passed: the
 * output may legitimately hold records the pages never captured, so
 * no multiset finding is emitted and `multisetCompared` is false.
 * File SHA-256 and record-count checks do not depend on the key and
 * still run. The verdict layer (T008) must treat a suspended check
 * as a premise gap (UNPROVABLE at most), never as COMPLETE.
 *
 * Key normalization (Oracle I9, §0.2): an output record's INTEGER key
 * must be a JSON number. A string holding a decimal integer (e.g.
 * `"1"`) is NOT an INTEGER key — the decimal string is the
 * normalized form of a trace record key, not the raw record value
 * form. Such a record has no usable key (`OUTPUT_RECORD_KEY_MISSING`,
 * fail-closed). UUID keys are lowercased before validation; STRING
 * keys keep their original Unicode sequence. `SHA256` encoding hashes
 * the normalized key string (trace keys already hold that digest).
 *
 * Malformed output (BOM, blank line, non-object record, invalid
 * JSON, over-limit record/file) is INVALID_INPUT, not a finding:
 * `parseOutputBytes` throws `OutputFileError` with `OUTPUT_PARSE_ERROR`
 * / `RECORD_TOO_LARGE` / `OUTPUT_TOO_LARGE` (Oracle I7). Callers
 * (T008/T010) map a thrown `OutputFileError` to INVALID_INPUT.
 * Likewise, a declared output file with no bytes supplied is
 * `OUTPUT_MISSING` (INCOMPLETE), while `output.path = null` (no
 * output file declared at all) is a premise gap — no finding, the
 * verdict layer reports UNPROVABLE (Oracle I6).
 *
 * Findings follow the §9.1 Finding shape (`code`, `severity`,
 * `pageIndex`, `keyFingerprint`, `fieldPath`, `expected`, `actual`)
 * plus the Oracle's `family` (F10–F12, or "" for the other codes)
 * and a human-readable `message`. Severity is always `BLOCKING`: any
 * finding makes the verdict INCOMPLETE (§8.4). Output findings have
 * `pageIndex` null (they are about the output file, not a page) and
 * are sorted deterministically by (pageIndex, code, fieldPath,
 * keyFingerprint, message) — the Oracle's sort order.
 *
 * `OUTPUT_RECORD_KEY_MISSING` carries no row number in the Oracle
 * (T004 review O3); this implementation adds the 1-based JSONL line
 * / JSON_ARRAY member number to the message and expected text, while
 * keeping `fieldPath` "/output" so parity granularity is unchanged.
 *
 * Pure function (apart from the throw contract above): no I/O, no
 * clock, no randomness. Only erasable TypeScript syntax is used.
 */
import { sha256Hex, rowSha256 } from "./hash.ts";
import { parseOutputBytes } from "./output-reader.ts";
import type { TraceV1, TraceKey } from "../contract/trace-v1.ts";

/** One output-audit finding, in the PROJECT_BOOK §9.1 Finding shape. */
export interface OutputFinding {
  /** Stable finding code (e.g. `OUTPUT_MISSING_RECORD`). */
  code: string;
  /** Always `BLOCKING` for output findings (§8.4: any finding → INCOMPLETE). */
  severity: "BLOCKING";
  /** Output findings are about the file, not a page; always null. */
  pageIndex: number | null;
  /** SHA-256 hex of the normalized key; "" for file-level findings. */
  keyFingerprint: string;
  /** JSON Pointer of the offending field (e.g. `/output/sha256`). */
  fieldPath: string;
  /** What the output rule requires at that field. */
  expected: string;
  /** What the output file actually carries. */
  actual: string;
  /** Fault family F10–F12, or "" for the other codes (no T003 family). */
  family: string;
  /** Human-readable description of the anomaly. */
  message: string;
}

/** Full result of `auditOutput`: findings plus the facts T008 needs. */
export interface OutputAuditResult {
  /** Output findings, deterministically sorted. Empty means the output itself is clean — NOT a COMPLETE verdict. */
  findings: OutputFinding[];
  /** The trace declares an output file (`output.path` non-null). */
  provided: boolean;
  /** Output bytes were supplied for audit. */
  bytesPresent: boolean;
  /** Parsed object-record count; null when no bytes were audited. */
  recordCount: number | null;
  /** SHA-256 hex of the raw output bytes; null when no bytes were audited. */
  fileSha256: string | null;
  /** The (key,rowSha256) multiset comparison against the pages ran. */
  multisetCompared: boolean;
}

/** Deterministic finding order (the Oracle's sort key). */
function compareFindings(a: OutputFinding, b: OutputFinding): number {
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

function finding(partial: Omit<OutputFinding, "severity">): OutputFinding {
  return { ...partial, severity: "BLOCKING" };
}

/** Lowercase standard-hyphenated UUID (PROJECT_BOOK §0.2). */
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Resolve a JSON Pointer (RFC 6901) into a record. Returns
 * `{found: true, value}` or `{found: false}`. "" points at the whole
 * document; array indices are decimal; "-" (append) never resolves.
 * Non-ASCII-digit index segments never resolve (fail-closed: such a
 * record simply has no usable key).
 */
export function resolveJsonPointer(
  record: unknown,
  pointer: string,
): { found: true; value: unknown } | { found: false } {
  if (pointer === "") {
    return { found: true, value: record };
  }
  if (!pointer.startsWith("/")) {
    return { found: false };
  }
  let current: unknown = record;
  for (const rawToken of pointer.slice(1).split("/")) {
    const token = rawToken.replace(/~1/g, "/").replace(/~0/g, "~");
    if (
      typeof current === "object" &&
      current !== null &&
      !Array.isArray(current)
    ) {
      const obj = current as Record<string, unknown>;
      if (!(token in obj)) {
        return { found: false };
      }
      current = obj[token];
    } else if (Array.isArray(current)) {
      if (!/^[0-9]+$/.test(token)) {
        return { found: false };
      }
      const index = Number(token);
      if (index >= current.length) {
        return { found: false };
      }
      current = current[index];
    } else {
      return { found: false };
    }
  }
  return { found: true, value: current };
}

/**
 * Normalize one raw key value to its canonical string form
 * (PROJECT_BOOK §0.2; Oracle keys.py `normalize_key_value`).
 * Returns null when the value cannot be a key of the declared type:
 * a non-string for STRING, a non-number / non-integral / out-of-range
 * number for INTEGER (a string holding a decimal integer is NOT an
 * INTEGER key — Oracle I9), a non-string or malformed UUID for UUID.
 * INTEGER numbers are bounded by |value| < 2^53, so `String(value)`
 * never uses exponent form (no divergence from the Oracle's
 * `str(int(value))` inside the accepted range).
 */
export function normalizeKeyValue(
  raw: unknown,
  keyType: TraceKey["type"],
): string | null {
  if (keyType === "STRING") {
    return typeof raw === "string" ? raw : null;
  }
  if (keyType === "INTEGER") {
    if (typeof raw !== "number" || !Number.isInteger(raw)) {
      return null;
    }
    if (Math.abs(raw) >= 2 ** 53) {
      return null;
    }
    return String(raw);
  }
  if (keyType === "UUID") {
    if (typeof raw !== "string") {
      return null;
    }
    const lowered = raw.toLowerCase();
    return UUID_PATTERN.test(lowered) ? lowered : null;
  }
  return null;
}

/**
 * Extract and normalize the key of one output record (Oracle keys.py
 * `normalize_output_key`): `key.path`, then `key.type`
 * normalization, then `key.encoding` (`PLAIN` returns the normalized
 * key; `SHA256` returns the SHA-256 hex of the normalized key
 * string). Returns null when the key cannot be extracted or
 * normalized — the caller reports `OUTPUT_RECORD_KEY_MISSING`.
 */
export function normalizeOutputKey(
  record: Record<string, unknown>,
  keySpec: TraceKey,
): string | null {
  const { path, type, encoding } = keySpec;
  if (path === null || type === null || encoding === null) {
    return null;
  }
  const resolved = resolveJsonPointer(record, path);
  if (!resolved.found) {
    return null;
  }
  const normalized = normalizeKeyValue(resolved.value, type);
  if (normalized === null) {
    return null;
  }
  if (encoding === "PLAIN") {
    return normalized;
  }
  if (encoding === "SHA256") {
    return sha256Hex(normalized);
  }
  return null;
}

/** A multiset of (key, rowSha256) pairs: key → digest → count. */
type PairMultiset = Map<string, Map<string, number>>;

function addPair(
  multiset: PairMultiset,
  key: string,
  digest: string,
): void {
  let digests = multiset.get(key);
  if (digests === undefined) {
    digests = new Map<string, number>();
    multiset.set(key, digests);
  }
  digests.set(digest, (digests.get(digest) ?? 0) + 1);
}

function totalPairs(multiset: PairMultiset): number {
  let total = 0;
  for (const digests of multiset.values()) {
    for (const count of digests.values()) {
      total += count;
    }
  }
  return total;
}

/** True iff two (key,rowSha256) multisets hold exactly the same pairs. */
function multisetsEqual(a: PairMultiset, b: PairMultiset): boolean {
  if (a.size !== b.size) {
    return false;
  }
  for (const [key, digestsA] of a) {
    const digestsB = b.get(key);
    if (digestsB === undefined || digestsA.size !== digestsB.size) {
      return false;
    }
    for (const [digest, countA] of digestsA) {
      if (digestsB.get(digest) !== countA) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Counter difference `a - b`: entries of `a` whose count exceeds the
 * count in `b` (the Oracle's `Counter` subtraction semantics).
 */
function counterDifference(
  a: Map<string, number>,
  b: Map<string, number>,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const [digest, countA] of a) {
    const rest = countA - (b.get(digest) ?? 0);
    if (rest > 0) {
      out.set(digest, rest);
    }
  }
  return out;
}

/**
 * Audit one output file against a validated trace (PROJECT_BOOK §9.2
 * `auditOutput`). `outputBytes` is null when no output file was
 * supplied. Throws `OutputFileError` for malformed output
 * (INVALID_INPUT); returns findings otherwise.
 */
export function auditOutput(
  trace: TraceV1,
  outputBytes: Uint8Array | null,
): OutputAuditResult {
  const findings: OutputFinding[] = [];
  const output = trace.output;
  const empty: OutputAuditResult = {
    findings,
    provided: false,
    bytesPresent: false,
    recordCount: null,
    fileSha256: null,
    multisetCompared: false,
  };
  if (output.path === null) {
    // No output file declared: a premise gap (UNPROVABLE), not a
    // finding (Oracle I6).
    return empty;
  }
  const result: OutputAuditResult = {
    ...empty,
    provided: true,
  };
  if (outputBytes === null) {
    // The trace declares an output file but none was supplied: the
    // audited artifact is missing (INCOMPLETE, Oracle I6).
    findings.push(
      finding({
        code: "OUTPUT_MISSING",
        pageIndex: null,
        keyFingerprint: "",
        fieldPath: "/output/path",
        expected: `output file ${JSON.stringify(output.path)} supplied for audit`,
        actual: "no output bytes supplied",
        family: "",
        message: "the trace declares an output file but none was supplied",
      }),
    );
    findings.sort(compareFindings);
    return result;
  }
  result.bytesPresent = true;
  const fileSha256 = sha256Hex(outputBytes);
  result.fileSha256 = fileSha256;
  // Throws OutputFileError (INVALID_INPUT) for malformed output or
  // over-limit file/record — the file cannot be audited at all.
  const records = parseOutputBytes(outputBytes, output.format);
  result.recordCount = records.length;

  if (output.sha256 !== null && output.sha256 !== fileSha256) {
    findings.push(
      finding({
        code: "OUTPUT_SHA256_MISMATCH",
        pageIndex: null,
        keyFingerprint: "",
        fieldPath: "/output/sha256",
        expected: output.sha256,
        actual: fileSha256,
        family: "",
        message: "output file bytes do not match the claimed SHA-256",
      }),
    );
  }
  if (output.recordCount !== null && output.recordCount !== records.length) {
    findings.push(
      finding({
        code: "OUTPUT_RECORD_COUNT_MISMATCH",
        pageIndex: null,
        keyFingerprint: "",
        fieldPath: "/output/recordCount",
        expected: String(output.recordCount),
        actual: String(records.length),
        family: "",
        message:
          `output file holds ${records.length} records, ` +
          `trace claims ${output.recordCount}`,
      }),
    );
  }

  // Suspension (Oracle I2/I5): without a usable stable key, or with
  // any uncaptured page, the page side is incomplete — the output may
  // legitimately hold records the pages never captured.
  const keySpec = trace.key;
  const keyUsable =
    keySpec.path !== null &&
    keySpec.type !== null &&
    keySpec.uniqueWithinSnapshot === true;
  const allCaptured = trace.pages.every(
    (page) => page.recordsCaptured === true,
  );
  if (!keyUsable || !allCaptured) {
    findings.sort(compareFindings);
    return result;
  }

  // M_pages: (key,rowSha256) over captured pages only.
  const mPages: PairMultiset = new Map();
  for (const page of trace.pages) {
    if (page.recordsCaptured !== true) {
      continue;
    }
    for (const record of page.records) {
      addPair(mPages, record.key, record.rowSha256);
    }
  }

  // M_output: (normalized key, recomputed rowSha256) over the output
  // records; records without a usable key are reported and excluded.
  const mOutput: PairMultiset = new Map();
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    const normalized = normalizeOutputKey(record, keySpec);
    if (normalized === null) {
      const where =
        output.format === "JSONL" ? `line ${i + 1}` : `member ${i + 1}`;
      findings.push(
        finding({
          code: "OUTPUT_RECORD_KEY_MISSING",
          pageIndex: null,
          keyFingerprint: "",
          fieldPath: "/output",
          expected:
            `every output record to carry a key at ${JSON.stringify(keySpec.path)} (output ${where})`,
          actual: `output ${where} has no usable key`,
          family: "",
          message: `an output record at ${where} has no usable key at key.path`,
        }),
      );
      continue;
    }
    addPair(mOutput, normalized, rowSha256(record));
  }
  result.multisetCompared = true;

  // Per-key comparison (§8.3): missing instance (F10), extra instance
  // (F11), or same key with changed content (F12).
  const pageKeys = new Set(mPages.keys());
  const outputKeys = new Set(mOutput.keys());
  const allKeys = [...new Set([...pageKeys, ...outputKeys])].sort();
  for (const key of allKeys) {
    const pageDigests = mPages.get(key) ?? new Map<string, number>();
    const outputDigests = mOutput.get(key) ?? new Map<string, number>();
    let equal = pageDigests.size === outputDigests.size;
    if (equal) {
      for (const [digest, count] of pageDigests) {
        if (outputDigests.get(digest) !== count) {
          equal = false;
          break;
        }
      }
    }
    if (equal) {
      continue;
    }
    const fingerprint = sha256Hex(key);
    const pageOnly = counterDifference(pageDigests, outputDigests);
    const outputOnly = counterDifference(outputDigests, pageDigests);
    if (outputOnly.size === 0) {
      // Every output digest is accounted for on the page side; the
      // page side holds extra instances -> missing rows (F10).
      const digests = [...pageOnly.entries()].sort((a, b) =>
        a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
      );
      for (const [digest, count] of digests) {
        findings.push(
          finding({
            code: "OUTPUT_MISSING_RECORD",
            pageIndex: null,
            keyFingerprint: fingerprint,
            fieldPath: "/output",
            expected: `${count} output row(s) with key digest ${digest.slice(0, 12)}...`,
            actual: "0",
            family: "F10",
            message: `output is missing ${count} row(s) present in the page records`,
          }),
        );
      }
    } else if (pageOnly.size === 0) {
      const digests = [...outputOnly.entries()].sort((a, b) =>
        a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
      );
      // The digest itself is not rendered (the Oracle's F11 finding
      // carries no digest either); only the extra-instance count is.
      for (const [, count] of digests) {
        findings.push(
          finding({
            code: "OUTPUT_EXTRA_RECORD",
            pageIndex: null,
            keyFingerprint: fingerprint,
            fieldPath: "/output",
            expected: "0 output rows beyond the page records",
            actual: `${count} row(s)`,
            family: "F11",
            message: `output holds ${count} extra row(s) absent from the page records`,
          }),
        );
      }
    } else {
      // Digests on both sides match neither: the row content changed
      // for a key present in the page records (F12, one per key).
      const pageList = [...pageDigests.entries()]
        .flatMap(([digest, count]) => Array(count).fill(digest))
        .sort();
      const outputList = [...outputDigests.entries()]
        .flatMap(([digest, count]) => Array(count).fill(digest))
        .sort();
      findings.push(
        finding({
          code: "OUTPUT_ROW_CHANGED",
          pageIndex: null,
          keyFingerprint: fingerprint,
          fieldPath: "/output",
          expected: `row digests ${JSON.stringify(pageList)}`,
          actual: `row digests ${JSON.stringify(outputList)}`,
          family: "F12",
          message: "output row content changed for a key present in the page records",
        }),
      );
    }
  }
  if (!multisetsEqual(mOutput, mPages)) {
    findings.push(
      finding({
        code: "PAGE_OUTPUT_MULTIPLICITY_MISMATCH",
        pageIndex: null,
        keyFingerprint: "",
        fieldPath: "/output",
        expected: `output multiset == page multiset (${totalPairs(mPages)} rows)`,
        actual: `output multiset has ${totalPairs(mOutput)} rows`,
        family: "",
        message:
          "output (key,rowSha256) multiset differs from the page multiset",
      }),
    );
  }

  findings.sort(compareFindings);
  return result;
}
