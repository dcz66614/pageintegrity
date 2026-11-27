/**
 * ESM wrapper for the CJS `ajv-formats` module (P034-T011).
 *
 * The frozen core (`src/contract/validator.ts`) does
 * `import addFormatsImport from "ajv-formats"`. Same situation as
 * `ajv-2020.ts`: the web build rewrites that specifier to this
 * wrapper, which re-exports the *actual* installed ajv-formats
 * plugin (its `default` export, falling back to `module.exports`)
 * loaded through the synchronous CJS loader from the byte-identical
 * vendor copy in `dist/vendor/`. The worker entry pre-fetches the
 * whole CJS closure before the core is imported.
 *
 * Only erasable TypeScript syntax is used.
 */
import { getCjsDefault, vendorUrl } from "../cjs-loader.ts";

/** The real `addFormats` plugin from the installed ajv-formats 3.0.1 package. */
const addFormats = getCjsDefault(vendorUrl("ajv-formats/dist/index.js"));
if (typeof addFormats !== "function") {
  throw new Error("ajv-formats wrapper: plugin export is not a function");
}

export default addFormats;
