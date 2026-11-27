/**
 * Minimal synchronous CommonJS loader for the browser worker
 * (P034-T011).
 *
 * The frozen core (`src/contract/validator.ts`) imports Ajv 8, whose
 * `dist/` files are CommonJS (`require(...)`, extensionless relative
 * paths, `.json` requires). A browser module worker cannot load CJS
 * directly, and no bundler may be added (the task allows no new
 * dependencies). This loader therefore:
 *
 * 1. `preloadCjs(entryUrls)` — asynchronously fetches the entry
 *    files from the loopback server, statically extracts their
 *    `require("...")` specifiers (all Ajv/ajv-formats requires are
 *    static string literals — verified by the T011 closure probe:
 *    95 files, zero dynamic requires, zero Node builtins), resolves
 *    each specifier (relative / `ajv/...` / `ajv-formats/...` / bare
 *    package names from `BARE_MODULES`), and repeats until the
 *    transitive closure is fetched. `.json` files are kept as text
 *    and parsed at evaluation time.
 * 2. `getCjsModule(url)` / `getCjsDefault(url)` — synchronously
 *    evaluates a pre-fetched file with a `require` that can only
 *    resolve specifiers recorded during prefetch. Anything not
 *    pre-fetched (or a specifier never seen) throws instead of
 *    inventing a module — fail closed.
 *
 * The loader runs the *actual* installed Ajv/ajv-formats/fast-deep-
 * equal/json-schema-traverse/fast-uri files (copied byte-identical
 * into `dist/vendor/` by `scripts/build-web.mjs`); it re-implements
 * no validation, no schema compilation and no verdict logic. The
 * generated Ajv validator needs no `require` at runtime (verified:
 * the compiled validate function for the frozen schema contains no
 * `require(` call), so the only `require` calls the loader serves
 * are the modules' own top-level imports.
 *
 * Only erasable TypeScript syntax is used.
 */

/** Bare package names the loader can resolve, relative to the vendor root. */
export const BARE_MODULES: Readonly<Record<string, string>> = {
  "fast-deep-equal": "fast-deep-equal/index.js",
  "json-schema-traverse": "json-schema-traverse/index.js",
  "fast-uri": "fast-uri/index.js",
  "require-from-string": "require-from-string/index.js",
  ajv: "ajv/dist/ajv.js",
  "ajv-formats": "ajv-formats/dist/index.js",
};

/** Vendor root (absolute URL, set by the worker entry before preload). */
let vendorRoot = "";

export function setVendorRoot(root: string): void {
  vendorRoot = root.endsWith("/") ? root : `${root}/`;
}

/** Absolute URL of a file under the vendor root. */
export function vendorUrl(relativePath: string): string {
  if (vendorRoot === "") {
    throw new Error("cjs-loader: vendor root was not set by the worker entry");
  }
  return new URL(relativePath, vendorRoot).href;
}

const sources = new Map<string, string>();
const jsonSources = new Set<string>();
const modules = new Map<string, { exports: unknown }>();
/** `fromUrl + "\n" + specifier` -> resolved absolute URL. */
const resolved = new Map<string, string>();

const REQUIRE_PATTERN = /require\(\s*["']([^"']+)["']\s*\)/g;

function isJsonUrl(url: string): boolean {
  return new URL(url).pathname.endsWith(".json");
}

async function fetchText(url: string): Promise<string | null> {
  let res: Response;
  try {
    res = await fetch(url);
  } catch {
    return null;
  }
  if (!res.ok) return null;
  return res.text();
}

/**
 * Resolve one specifier seen in `fromUrl` to an absolute URL, probing
 * the server for the file that exists. Relative specifiers try the
 * exact path, then `.js`, then `.json`, then `/index.js` (the order
 * Node's CJS resolution uses for these packages). Bare `ajv/...` and
 * `ajv-formats/...` specifiers map under the vendor root; other bare
 * names must be in `BARE_MODULES`. Returns null when nothing exists.
 */
async function resolveAndFetch(
  fromUrl: string,
  spec: string,
): Promise<string | null> {
  const key = `${fromUrl}\n${spec}`;
  const known = resolved.get(key);
  if (known !== undefined) return known;

  const candidates: Array<string> = [];
  if (spec.startsWith(".")) {
    const base = new URL(spec, fromUrl);
    candidates.push(base.href, `${base.href}.js`, `${base.href}.json`, new URL("index.js", `${base.href}/`).href);
  } else if (spec.startsWith("ajv/")) {
    // A directory require such as "ajv/dist/compile/codegen" must
    // probe codegen/index.js, like the relative branch does.
    const p = `ajv/${spec.slice(4)}`;
    candidates.push(
      vendorUrl(p),
      vendorUrl(`${p}.js`),
      vendorUrl(`${p}.json`),
      vendorUrl(`${p}/index.js`),
    );
  } else if (spec.startsWith("ajv-formats/")) {
    const p = `ajv-formats/${spec.slice("ajv-formats/".length)}`;
    candidates.push(
      vendorUrl(p),
      vendorUrl(`${p}.js`),
      vendorUrl(`${p}.json`),
      vendorUrl(`${p}/index.js`),
    );
  } else if (BARE_MODULES[spec] !== undefined) {
    candidates.push(vendorUrl(BARE_MODULES[spec] as string));
  } else {
    return null;
  }

  for (const url of candidates) {
    const text = await fetchText(url);
    if (text !== null) {
      sources.set(url, text);
      if (isJsonUrl(url)) jsonSources.add(url);
      resolved.set(key, url);
      return url;
    }
  }
  return null;
}

/**
 * Fetch the transitive CJS closure of `entryUrls` (absolute URLs).
 * Throws on the first specifier that cannot be resolved — a missing
 * module is a build error, never something to paper over at runtime.
 */
export async function preloadCjs(entryUrls: ReadonlyArray<string>): Promise<void> {
  const queue: Array<string> = [...entryUrls];
  // NOTE: `resolveAndFetch` already puts a fetched file into
  // `sources` when it probes a candidate URL. `sources` therefore
  // cannot double as the "already scanned" set — a file fetched
  // during resolution still needs its own `require(...)`s scanned.
  // Track scanned files separately.
  const scanned = new Set<string>();
  while (queue.length > 0) {
    const url = queue.shift() as string;
    if (scanned.has(url)) continue;
    scanned.add(url);
    let text = sources.get(url);
    if (text === undefined) {
      const fetched = await fetchText(url);
      if (fetched === null) {
        throw new Error(`cjs-loader: cannot fetch vendor module ${url}`);
      }
      text = fetched;
      sources.set(url, text);
    }
    if (isJsonUrl(url)) {
      jsonSources.add(url);
      continue;
    }
    REQUIRE_PATTERN.lastIndex = 0;
    const specs = [...text.matchAll(REQUIRE_PATTERN)].map((m) => m[1] as string);
    for (const spec of specs) {
      const target = await resolveAndFetch(url, spec);
      if (target === null) {
        throw new Error(
          `cjs-loader: cannot resolve require("${spec}") from ${url}`,
        );
      }
      if (!scanned.has(target)) queue.push(target);
    }
  }
}

/** Number of pre-fetched source files (for diagnostics / tests). */
export function preloadedCount(): number {
  return sources.size;
}

/**
 * Synchronously evaluate a pre-fetched CJS file and return its module
 * record. Circular requires see the partially-filled `exports`
 * object, as in Node. Throws when the file was not pre-fetched.
 */
export function getCjsModule(url: string): { exports: unknown } {
  const cached = modules.get(url);
  if (cached !== undefined) return cached;
  const src = sources.get(url);
  if (src === undefined) {
    throw new Error(`cjs-loader: module was not pre-fetched: ${url}`);
  }
  const mod: { exports: unknown } = { exports: {} };
  modules.set(url, mod);
  if (jsonSources.has(url)) {
    mod.exports = JSON.parse(src) as unknown;
    return mod;
  }
  const dirname = url.slice(0, url.lastIndexOf("/"));
  const localRequire = (spec: string): unknown => {
    const target = resolved.get(`${url}\n${spec}`);
    if (target === undefined) {
      throw new Error(
        `cjs-loader: unresolved require("${spec}") from ${url}`,
      );
    }
    return getCjsModule(target).exports;
  };
  const fn = new Function(
    "require",
    "module",
    "exports",
    "__filename",
    "__dirname",
    src,
  ) as (
    require: (spec: string) => unknown,
    module: { exports: unknown },
    exports: unknown,
    filename: string,
    dirname: string,
  ) => void;
  fn(localRequire, mod, mod.exports, url, dirname);
  return mod;
}

/**
 * The `default` export of a pre-fetched CJS module (what an ESM
 * `import x from "..."` would bind to), falling back to the whole
 * `module.exports` when no `default` property exists.
 */
export function getCjsDefault(url: string): unknown {
  const exportsValue = getCjsModule(url).exports as Record<string, unknown>;
  if (exportsValue !== null && typeof exportsValue === "object" && "default" in exportsValue) {
    return exportsValue["default"];
  }
  return exportsValue;
}
