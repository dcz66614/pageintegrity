/**
 * Browser shim for `node:fs` (P034-T011).
 *
 * The frozen core imports `readFileSync` from `node:fs` in exactly
 * two places:
 * - `src/contract/validator.ts`: reads the frozen trace schema JSON
 *   (lazily, on first validation) from a URL derived from
 *   `import.meta.url`. In the worker that URL is
 *   `<origin>/specs/pageintegrity.trace.v1.schema.json`; this shim
 *   returns the text the worker entry pre-fetched from that same
 *   served file (see `schema-store.ts`). The served file is the
 *   byte-identical frozen schema — verified by SHA-256 at build time
 *   in `scripts/build-web.mjs` — so the validator compiles the real
 *   frozen schema.
 * - `src/core/output-reader.ts`: file-path helpers used only by the
 *   CLI (`resolveOutputPath` / `readOutputFile`). The audit path the
 *   worker uses (`parseOutputBytes`) never calls them; this shim
 *   throws if they are ever reached, instead of silently pretending
 *   a filesystem exists.
 *
 * Any other path is a programming error: fail closed, never invent
 * file contents. Only erasable TypeScript syntax is used.
 */
import { getSchemaText } from "../schema-store.ts";

/** The schema file name the validator reads (frozen, T001). */
export const SCHEMA_FILE_NAME = "pageintegrity.trace.v1.schema.json";

/**
 * Synchronous read used by the core. Returns the pre-fetched frozen
 * schema text for the schema URL; throws for every other path.
 * Accepts the same argument shapes the core passes (string or URL).
 */
export function readFileSync(
  path: string | URL,
  encoding?: string,
): string {
  const href = typeof path === "string" ? path : path.href;
  if (href.endsWith(`/${SCHEMA_FILE_NAME}`)) {
    const text = getSchemaText();
    if (text === null) {
      throw new Error(
        "browser fs shim: schema text was not pre-fetched by the worker entry",
      );
    }
    if (encoding !== undefined && encoding !== "utf8" && encoding !== "utf-8") {
      throw new Error(
        `browser fs shim: unsupported encoding "${encoding}" for the schema file`,
      );
    }
    return text;
  }
  throw new Error(
    "browser fs shim: no filesystem in the worker (read attempted: " +
      `${href})`,
  );
}

/** Never available in the worker: fail closed if called. */
export function realpathSync(_path: string): string {
  void _path;
  throw new Error("browser fs shim: realpathSync is not available in the worker");
}

/** Never available in the worker: fail closed if called. */
export function statSync(_path: string): { isFile(): boolean } {
  void _path;
  throw new Error("browser fs shim: statSync is not available in the worker");
}
