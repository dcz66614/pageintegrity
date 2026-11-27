/**
 * Browser shim for `node:path` (P034-T011).
 *
 * The frozen core imports `resolve` and `sep` from `node:path` only
 * in `src/core/output-reader.ts`, for the CLI's file-path helpers
 * (`resolveOutputPath` / `readOutputFile`). The audit path the worker
 * uses (`parseOutputBytes`) never calls them, so this shim only has
 * to exist at import time and fail closed if anything ever calls it.
 * Only erasable TypeScript syntax is used.
 */

/** Path separator for display purposes; the worker never joins paths. */
export const sep = "/";

/** Never available in the worker: fail closed if called. */
export function resolve(..._parts: Array<string>): string {
  void _parts;
  throw new Error("browser path shim: resolve is not available in the worker");
}
