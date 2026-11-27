/**
 * Final-output-file reader (P034-T007, PROJECT_BOOK §0.6, §8.3).
 *
 * Two responsibilities, both fail-closed:
 * 1. Path safety — an output file lives inside the audit bundle root.
 *    The frozen schema already rejects absolute paths and `..` segments
 *    (TRACE_CONTRACT §8 decision 7), but the reader re-checks
 *    defensively and also resolves symlinks: a path that escapes the
 *    bundle root (including via a symlink) is rejected, never followed.
 * 2. Strict parsing — JSONL (one JSON object per line; no BOM, no blank
 *    lines, no non-object records) and JSON_ARRAY (top-level array of
 *    objects), per PROJECT_BOOK §0.6 and Oracle I7: a malformed output
 *    file cannot be audited at all, so it is INVALID_INPUT
 *    (`OUTPUT_PARSE_ERROR`), never silently skipped or guessed.
 *
 * Parsing reuses the T002 strict parser (`src/contract/parse.ts`):
 * duplicate object properties, over-deep nesting, over-limit strings
 * and lone surrogates are rejected exactly as for trace input
 * (VALIDATOR_NOTES D1/D7/D8). A single record whose JCS canonical
 * form exceeds 1 MiB is `RECORD_TOO_LARGE`; a file over 128 MiB is
 * `OUTPUT_TOO_LARGE` (checked from the file size before reading, so an
 * over-limit file is never loaded into memory).
 *
 * Output serialization rule (from T003): JSONL is
 * canonicalizeJson(record) + "\n" per line; JSON_ARRAY is exactly
 * canonicalizeJson(records) with no trailing newline. A JSONL file
 * whose last line ends with "\n" is therefore well-formed; a file
 * with no trailing newline is equally well-formed. An empty JSONL
 * file parses to zero records (the Oracle does the same: no lines,
 * no records, no parse error) — the empty file is not itself a blank
 * record line.
 *
 * This module is pure except for `readOutputFile`, which reads one
 * file from the local bundle directory. No network, no clock, no
 * randomness. Only erasable TypeScript syntax is used (no enums,
 * no parameter properties) so Node's type stripping can load it.
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";import { parseJsonStrict } from "../contract/parse.ts";
import { TRACE_LIMITS } from "../contract/trace-v1.ts";
import type { OutputFormat } from "../contract/trace-v1.ts";
import { canonicalByteSize } from "./canonicalize.ts";

/** Stable error codes for output-file input failures (§0.6). */
export type OutputFileErrorCode =
  | "OUTPUT_PATH_TRAVERSAL"
  | "OUTPUT_MISSING"
  | "OUTPUT_TOO_LARGE"
  | "OUTPUT_PARSE_ERROR"
  | "RECORD_TOO_LARGE";

/**
 * An output-file input failure. Callers (T008/T010) map this to
 * INVALID_INPUT: the bundle cannot be audited, so no verdict may be
 * derived from it. `fieldPath` is "/output" (or "/output/path" for
 * path failures).
 */
export class OutputFileError extends Error {
  readonly code: OutputFileErrorCode;
  readonly fieldPath: string;

  constructor(code: OutputFileErrorCode, message: string, fieldPath = "/output") {
    super(message);
    this.name = "OutputFileError";
    this.code = code;
    this.fieldPath = fieldPath;
  }
}

/** UTF-8 byte-order mark; forbidden at the start of a JSONL file (§0.6). */
const UTF8_BOM = new Uint8Array([0xef, 0xbb, 0xbf]);

function isAbsoluteDeclaredPath(path: string): boolean {
  // POSIX absolute, Windows drive-absolute (C:...), UNC/backslash root.
  return (
    path.startsWith("/") ||
    path.startsWith("\\") ||
    /^[A-Za-z]:/.test(path)
  );
}

/**
 * Resolve a declared `output.path` inside a bundle directory.
 *
 * Rejects (fail-closed, `OUTPUT_PATH_TRAVERSAL`):
 * - absolute paths (`/x`, `\x`, `C:\x`);
 * - any `..` path segment (a `..` inside an ordinary file name such as
 *   `a..b` is not a segment and is allowed, matching TRACE_CONTRACT
 *   §8 decision 7);
 * - backslash anywhere (a Windows separator smuggled into a POSIX
 *   path must not silently become a separator);
 * - a resolved path that escapes the bundle root, including via a
 *   symlink inside the bundle pointing outside it.
 *
 * Returns the absolute resolved path of the file inside the bundle.
 * The file itself is not read here; use `readOutputFile` for that.
 */
export function resolveOutputPath(
  bundleDir: string,
  declaredPath: string,
): string {
  if (declaredPath.length === 0) {
    throw new OutputFileError(
      "OUTPUT_PATH_TRAVERSAL",
      "output.path is empty",
      "/output/path",
    );
  }
  if (isAbsoluteDeclaredPath(declaredPath)) {
    throw new OutputFileError(
      "OUTPUT_PATH_TRAVERSAL",
      `output.path ${JSON.stringify(declaredPath)} must be a relative path inside the bundle`,
      "/output/path",
    );
  }
  if (declaredPath.includes("\\")) {
    throw new OutputFileError(
      "OUTPUT_PATH_TRAVERSAL",
      `output.path ${JSON.stringify(declaredPath)} must not contain a backslash`,
      "/output/path",
    );
  }
  const segments = declaredPath.split("/");
  if (segments.some((segment) => segment === "..")) {
    throw new OutputFileError(
      "OUTPUT_PATH_TRAVERSAL",
      `output.path ${JSON.stringify(declaredPath)} must not contain a ".." segment`,
      "/output/path",
    );
  }
  const bundleRoot = realpathSync(resolve(bundleDir));
  const candidate = resolve(bundleRoot, declaredPath);
  // realpathSync throws ENOENT for a missing file; that is a missing
  // output, not a traversal — report it as such (the trace declares a
  // file the bundle does not hold).
  let realCandidate: string;
  try {
    realCandidate = realpathSync(candidate);
  } catch {
    throw new OutputFileError(
      "OUTPUT_MISSING",
      `output file ${JSON.stringify(declaredPath)} is not present in the bundle`,
      "/output/path",
    );
  }
  if (realCandidate !== bundleRoot && !realCandidate.startsWith(bundleRoot + sep)) {
    throw new OutputFileError(
      "OUTPUT_PATH_TRAVERSAL",
      `output.path ${JSON.stringify(declaredPath)} escapes the bundle root`,
      "/output/path",
    );
  }
  return realCandidate;
}

/**
 * Read an output file from a bundle directory: resolve the declared
 * path safely, check the file exists and is a regular file, enforce
 * the §0.6 128 MiB limit from the file size (before reading), then
 * read the bytes. Throws `OutputFileError` with `OUTPUT_MISSING`,
 * `OUTPUT_TOO_LARGE` or `OUTPUT_PATH_TRAVERSAL`.
 */
export function readOutputFile(
  bundleDir: string,
  declaredPath: string,
): Uint8Array {
  const resolved = resolveOutputPath(bundleDir, declaredPath);
  let stat;
  try {
    stat = statSync(resolved);
  } catch {
    throw new OutputFileError(
      "OUTPUT_MISSING",
      `output file ${JSON.stringify(declaredPath)} is not present in the bundle`,
      "/output/path",
    );
  }
  if (!stat.isFile()) {
    throw new OutputFileError(
      "OUTPUT_MISSING",
      `output.path ${JSON.stringify(declaredPath)} is not a regular file`,
      "/output/path",
    );
  }
  if (stat.size > TRACE_LIMITS.maxOutputBytes) {
    throw new OutputFileError(
      "OUTPUT_TOO_LARGE",
      `output file exceeds the §0.6 limit of ${TRACE_LIMITS.maxOutputBytes} bytes (${stat.size} bytes)`,
    );
  }
  return readFileSync(resolved);
}

/** True iff `bytes` starts with the UTF-8 BOM. */
function hasBom(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 3 &&
    bytes[0] === UTF8_BOM[0] &&
    bytes[1] === UTF8_BOM[1] &&
    bytes[2] === UTF8_BOM[2]
  );
}

/** Decode output bytes as strict UTF-8 (fatal on invalid sequences). */
function decodeUtf8(bytes: Uint8Array, format: OutputFormat): string {
  try {
    // ignoreBOM: true — a leading BOM must SURVIVE decoding so the
    // strict parser can reject it (the Oracle's bytes.decode("utf-8")
    // keeps the BOM as U+FEFF; the default TextDecoder would silently
    // strip it and a BOM'd JSON_ARRAY would wrongly parse).
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new OutputFileError(
      "OUTPUT_PARSE_ERROR",
      `${format} output is not valid UTF-8`,
    );
  }
}

/**
 * Check one parsed record's JCS canonical byte size against the §0.6
 * 1 MiB single-record limit. Throws `RECORD_TOO_LARGE` (the Oracle
 * raises the same code; §0.6's literal `INPUT_LIMIT_EXCEEDED` mapping
 * is a T008/T010 item, as in T002 review O3).
 */
function checkRecordSize(record: unknown, where: string): void {
  const bytes = canonicalByteSize(record);
  if (bytes > TRACE_LIMITS.maxRecordBytes) {
    throw new OutputFileError(
      "RECORD_TOO_LARGE",
      `a single canonical record exceeds 1 MiB (${where})`,
    );
  }
}

/** Parse one strict JSON value; any failure becomes OUTPUT_PARSE_ERROR. */
function parseStrictOrThrow(
  text: string,
  format: OutputFormat,
  where: string,
): unknown {
  const result = parseJsonStrict(text);
  if (!result.ok) {
    throw new OutputFileError(
      "OUTPUT_PARSE_ERROR",
      `${format} ${where} is not valid JSON: ${result.error.code} ${result.error.message}`,
    );
  }
  return result.value;
}

/**
 * Parse JSONL output bytes (PROJECT_BOOK §0.6): one JSON object per
 * line; no BOM, no blank record lines, no non-object records. The
 * final newline terminates the last record (a file with no trailing
 * newline is equally well-formed). Throws `OutputFileError`
 * (`OUTPUT_PARSE_ERROR` / `RECORD_TOO_LARGE`).
 */
function parseJsonl(bytes: Uint8Array): Record<string, unknown>[] {
  if (hasBom(bytes)) {
    throw new OutputFileError(
      "OUTPUT_PARSE_ERROR",
      "JSONL output must not start with a BOM",
    );
  }
  const text = decodeUtf8(bytes, "JSONL");
  const lines = text.split("\n");
  // Exactly one trailing empty string is the terminator of the last
  // record, not a blank record line (the Oracle pops the same way).
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  const records: Record<string, unknown>[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const line = lines[i];
    if (line.trim() === "") {
      throw new OutputFileError(
        "OUTPUT_PARSE_ERROR",
        `JSONL blank record line ${lineNo}`,
      );
    }
    const value = parseStrictOrThrow(line, "JSONL", `line ${lineNo}`);
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new OutputFileError(
        "OUTPUT_PARSE_ERROR",
        `JSONL line ${lineNo} is not a JSON object`,
      );
    }
    checkRecordSize(value, `JSONL line ${lineNo}`);
    records.push(value as Record<string, unknown>);
  }
  return records;
}

/**
 * Parse JSON_ARRAY output bytes (PROJECT_BOOK §0.6): the top level
 * must be an array and every member a JSON object. Throws
 * `OutputFileError` (`OUTPUT_PARSE_ERROR` / `RECORD_TOO_LARGE`).
 */
function parseJsonArray(bytes: Uint8Array): Record<string, unknown>[] {
  const text = decodeUtf8(bytes, "JSON_ARRAY");
  const value = parseStrictOrThrow(text, "JSON_ARRAY", "document");
  if (!Array.isArray(value)) {
    throw new OutputFileError(
      "OUTPUT_PARSE_ERROR",
      "JSON_ARRAY output top level must be an array",
    );
  }
  const records: Record<string, unknown>[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const member = value[i];
    if (typeof member !== "object" || member === null || Array.isArray(member)) {
      throw new OutputFileError(
        "OUTPUT_PARSE_ERROR",
        `JSON_ARRAY member ${i + 1} is not a JSON object`,
      );
    }
    checkRecordSize(member, `JSON_ARRAY member ${i + 1}`);
    records.push(member as Record<string, unknown>);
  }
  return records;
}

/**
 * Parse output-file bytes in the trace's declared format. Returns the
 * parsed object records in file order. Throws `OutputFileError` for
 * any malformed input (BOM, blank line, non-object record, invalid
 * JSON, invalid UTF-8, over-limit record or file).
 */
export function parseOutputBytes(
  bytes: Uint8Array,
  format: OutputFormat,
): Record<string, unknown>[] {
  if (bytes.length > TRACE_LIMITS.maxOutputBytes) {
    throw new OutputFileError(
      "OUTPUT_TOO_LARGE",
      `output file exceeds the §0.6 limit of ${TRACE_LIMITS.maxOutputBytes} bytes (${bytes.length} bytes)`,
    );
  }
  return format === "JSONL" ? parseJsonl(bytes) : parseJsonArray(bytes);
}
