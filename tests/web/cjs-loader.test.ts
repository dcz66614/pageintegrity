/**
 * CJS-loader + vendor-wrapper tests (P034-T011).
 *
 * Runs the loader in Node against the real built `dist-web/` served on
 * loopback: pre-fetches the Ajv closure, loads the ESM wrappers, and
 * proves the *real* installed Ajv compiles the frozen schema and
 * validates a clean trace (valid) while rejecting a malformed one.
 * Requires `pnpm build:web` first (the `test:web` script does that).
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serveWeb } from "../../scripts/serve-web.mjs";
import {
  getCjsDefault,
  preloadCjs,
  preloadedCount,
  setVendorRoot,
  vendorUrl,
} from "../../dist-web/worker/cjs-loader.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const DIST = path.join(ROOT, "dist-web");

describe("cjs loader", () => {
  let server: { server: { close(): void }; port: number; url: string };

  before(async () => {
    server = await serveWeb(DIST, 0);
    setVendorRoot(`${server.url}/vendor/`);
    await preloadCjs([
      vendorUrl("ajv/dist/2020.js"),
      vendorUrl("ajv-formats/dist/index.js"),
    ]);
  });

  after(() => {
    server.server.close();
  });

  it("pre-fetches the whole Ajv closure", () => {
    // 95 files found by the T011 closure probe (ajv + formats +
    // fast-deep-equal + fast-uri + json-schema-traverse).
    assert.ok(preloadedCount() >= 90, `expected >= 90 preloaded modules, got ${preloadedCount()}`);
  });

  it("loads the real Ajv2020 class and compiles the frozen schema", async () => {
    const Ajv2020 = (await import("../../dist-web/worker/vendor/ajv-2020.js")).default as new (
      opts?: Record<string, unknown>,
    ) => { compile(schema: unknown): (data: unknown) => boolean };
    const addFormats = (await import("../../dist-web/worker/vendor/ajv-formats.js")).default as (
      ajv: unknown,
    ) => void;
    assert.equal(typeof Ajv2020, "function");
    assert.equal(typeof addFormats, "function");
    const schema = JSON.parse(
      readFileSync(path.join(ROOT, "specs", "pageintegrity.trace.v1.schema.json"), "utf8"),
    ) as unknown;
    const ajv = new Ajv2020({ strict: true, strictTuples: false, allErrors: true });
    addFormats(ajv);
    const validate = ajv.compile(schema);
    const clean = JSON.parse(
      readFileSync(path.join(ROOT, "fixtures", "s0", "fixed", "clean-3-records", "trace.json"), "utf8"),
    ) as unknown;
    assert.equal(validate(clean), true);
    // A schema-invalid object (wrong schema id) must fail.
    const wrongSchema = { ...(clean as Record<string, unknown>), schema: "not-a-trace" };
    assert.equal(validate(wrongSchema), false);
    assert.ok(Array.isArray((validate as unknown as { errors?: unknown[] }).errors));
  });

  it("exposes the ajv-formats plugin as a function", () => {
    const addFormats = getCjsDefault(vendorUrl("ajv-formats/dist/index.js")) as unknown;
    assert.equal(typeof addFormats, "function");
  });

  it("throws (fail-closed) for modules that were never pre-fetched", async () => {
    const { getCjsModule } = await import("../../dist-web/worker/cjs-loader.js");
    assert.throws(
      () => getCjsModule(`${server.url}/vendor/ajv/dist/does-not-exist.js`),
      /not pre-fetched/,
    );
  });
});
