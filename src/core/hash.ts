/**
 * SHA-256 consistency tools (P034-T002, PROJECT_BOOK §0.2, §8.1, §8.3).
 *
 * Rules frozen by T001 (specs/TRACE_CONTRACT.md §8.1, decision 1):
 * - All digests are lowercase-only 64-hex (`^[0-9a-f]{64}$`); uppercase is
 *   rejected at the schema layer and re-checked here.
 * - Digest comparison is exact string equality. No case normalization, no
 *   byte-value comparison: two digests that differ in case are different
 *   strings and do not match.
 *
 * Encodings (frozen by the T001 fixture generator, which the independent
 * reviewer verified in Python):
 * - rowSha256(record) = SHA-256 hex of the JCS canonical form of the full
 *   record object (PROJECT_BOOK §0.2).
 * - pageSha256 = SHA-256 hex of the JCS canonical form of the ordered list
 *   of `{key, rowSha256}` objects for that page (PROJECT_BOOK §8.1). The
 *   list is an array of two-field objects, NOT an array of two-tuples;
 *   this exact encoding is what the T001 fixtures contain, and the
 *   validator recomputes it the same way.
 */
import { createHash } from "node:crypto";
import { canonicalizeJson } from "./canonicalize.ts";
import type { TracePage } from "../contract/trace-v1.ts";

/** Lowercase-only 64-hex SHA-256 (TRACE_CONTRACT §8.1). */
export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

/** True iff `value` is a string matching the lowercase SHA-256 pattern. */
export function isLowercaseSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX_PATTERN.test(value);
}

/** SHA-256 hex digest of a UTF-8 string or raw bytes. */
export function sha256Hex(data: string | Uint8Array): string {
  const bytes =
    typeof data === "string" ? new TextEncoder().encode(data) : data;
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * rowSha256 of a full record object: SHA-256 of its JCS canonical form
 * (PROJECT_BOOK §0.2). Throws TypeError for non-JSON input.
 */
export function rowSha256(record: unknown): string {
  return sha256Hex(canonicalizeJson(record));
}

/** One entry of a page's ordered (key, rowSha256) list. */
export interface PageRecordDigest {
  key: string;
  rowSha256: string;
}

/**
 * pageSha256 of an ordered (key, rowSha256) list: SHA-256 of the JCS
 * canonical form of `[{key, rowSha256}, ...]` in page order.
 */
export function pageSha256(
  pairs: ReadonlyArray<PageRecordDigest>,
): string {
  return sha256Hex(
    canonicalizeJson(
      pairs.map((pair) => ({ key: pair.key, rowSha256: pair.rowSha256 })),
    ),
  );
}

/** Recompute a trace page's pageSha256 from its own records (in order). */
export function computePageSha256(page: TracePage): string {
  return pageSha256(page.records);
}
