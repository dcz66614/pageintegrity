/**
 * Worker-local store for the frozen trace schema text (P034-T011).
 *
 * The frozen core (`src/contract/validator.ts`) reads
 * `specs/pageintegrity.trace.v1.schema.json` with Node's
 * `readFileSync` at first validation. A browser worker has no
 * filesystem, so the worker entry fetches the schema file from the
 * loopback server (the file served there is the byte-identical frozen
 * file — `scripts/build-web.mjs` copies it into `dist/specs/` and
 * verifies its SHA-256 against `specs/CONTRACT_SHA256.txt`) and
 * stashes the text here before the core is imported. The `node:fs`
 * shim (`fs-shim.ts`) serves exactly that text for the schema URL
 * and throws for anything else, so the validator compiles the real
 * frozen schema and no validation logic is re-implemented.
 *
 * Worker-local mutable state, never persisted.
 */

let schemaText: string | null = null;

/** Store the schema text fetched by the worker entry. */
export function setSchemaText(text: string): void {
  schemaText = text;
}

/** The stored schema text, or null when nothing was fetched yet. */
export function getSchemaText(): string | null {
  return schemaText;
}
