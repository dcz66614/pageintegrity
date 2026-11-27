/**
 * Key/cursor redaction for the Web UI (P034-T011, PROJECT_BOOK §7.3).
 *
 * Rules from the spec:
 * - Reports default to redacted keys; expanding a raw key/cursor
 *   requires an explicit click.
 * - The user may preview full key values locally and choose, for
 *   export, retain / mask / hash.
 *
 * The report itself never carries raw keys (findings carry
 * `keyFingerprint`, the SHA-256 hex of the key string — see
 * `src/core/key-multiset.ts`), so redaction here only governs what
 * the UI shows and what the HTML export embeds. The fingerprint ->
 * raw-key lookup is built from the user's own trace bytes on the
 * main thread (WebCrypto) and never leaves the page.
 *
 * Pure functions, no I/O, no persistence. Only erasable TypeScript
 * syntax is used.
 */

/** Export redaction mode (§7.3: retain / mask / hash). */
export type RedactionMode = "hash" | "mask" | "retain";

/** Short fingerprint label shown when a key is redacted by hash. */
export function fingerprintLabel(fingerprint: string): string {
  if (fingerprint === "") return "";
  return `sha256:${fingerprint.slice(0, 12)}…`;
}

/**
 * Mask a key value: keep the first 3 and last 3 characters, replace
 * the middle with `•••`. Short values collapse to `•••` so nothing
 * identifying leaks through a short key.
 */
export function maskKey(key: string): string {
  if (key.length <= 6) return "•••";
  return `${key.slice(0, 3)}•••${key.slice(-3)}`;
}

/**
 * Mask a PLAIN cursor value the same way. SHA256 cursors are already
 * digests and are shown as-is (they carry no raw value).
 */
export function maskCursor(value: string, encoding: string): string {
  if (encoding === "SHA256") return value;
  return maskKey(value);
}

/**
 * Display text for one key in a finding, given the redaction mode
 * and the fingerprint -> raw-key map built from the trace. `rawKey`
 * is null when the key is not in the trace (e.g. an output-only
 * extra key) — then only the fingerprint can be shown.
 */
export function displayKey(
  rawKey: string | null,
  fingerprint: string,
  mode: RedactionMode,
): string {
  if (fingerprint === "" && rawKey === null) return "";
  if (mode === "retain" && rawKey !== null) return rawKey;
  if (mode === "mask" && rawKey !== null) return maskKey(rawKey);
  return fingerprintLabel(fingerprint);
}

/**
 * SHA-256 hex of a UTF-8 string via WebCrypto (main thread only;
 * the worker uses the synchronous shim instead). Used to build the
 * fingerprint -> raw-key map from the trace records.
 */
export async function sha256HexText(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Build fingerprint -> raw-key for every record key in the trace.
 * `recordKeys` are the raw `record.key` strings in page order.
 * The map is used only to resolve a finding's fingerprint back to
 * the key for the explicit-expand / retain views.
 */
export async function buildFingerprintMap(
  recordKeys: Array<string>,
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  for (const key of recordKeys) {
    const fp = await sha256HexText(key);
    if (!map.has(fp)) map.set(fp, key);
  }
  return map;
}
