/**
 * ESM wrapper for the CJS `ajv/dist/2020.js` module (P034-T011).
 *
 * The frozen core (`src/contract/validator.ts`) does
 * `import Ajv2020Import from "ajv/dist/2020.js"`. A browser module
 * worker cannot import that CommonJS file directly, and the
 * document's import map is not inherited by module workers (spike
 * verified on the cached Chromium 1255), so the web build rewrites
 * that specifier to this wrapper (see `scripts/build-web.mjs`).
 * The wrapper re-exports the *actual* installed Ajv 2020 class,
 * loaded through the synchronous CJS loader (`cjs-loader.ts`) from
 * the byte-identical vendor copy in `dist/vendor/`. The worker entry
 * pre-fetches the whole CJS closure before the core is imported, so
 * this top-level call always finds the module already loaded.
 *
 * Only erasable TypeScript syntax is used.
 */
import { getCjsModule, vendorUrl } from "../cjs-loader.ts";

const mod = getCjsModule(vendorUrl("ajv/dist/2020.js")).exports as Record<
  string,
  unknown
>;

/** The real `Ajv2020` class from the installed ajv 8.20.0 package. */
const Ajv2020 = mod["Ajv2020"];
if (typeof Ajv2020 !== "function") {
  throw new Error("ajv-2020 wrapper: Ajv2020 export not found in the CJS module");
}

export default Ajv2020;
