/**
 * Web-build output tests (P034-T011).
 *
 * Verifies what `pnpm build:web` produced in `dist-web/` — requires the
 * build to have run first (the `test:web` script runs it). The
 * browser E2E suite additionally proves the bundle actually runs.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const DIST = path.join(ROOT, "dist-web");

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

describe("build:web output", () => {
  it("ships the page shell, styles and the worker entry", async () => {
    for (const f of [
      "index.html",
      "styles.css",
      "web/app.js",
      "worker/audit-worker.js",
      "worker/cjs-loader.js",
      "worker/vendor/ajv-2020.js",
      "worker/vendor/ajv-formats.js",
      "worker/shims/crypto-shim.js",
      "worker/shims/fs-shim.js",
      "worker/shims/path-shim.js",
      "specs/pageintegrity.trace.v1.schema.json",
      "specs/pageintegrity.report.v1.schema.json",
      "vendor/ajv/dist/2020.js",
      "vendor/ajv-formats/dist/index.js",
      "vendor/canonicalize/lib/canonicalize.js",
    ]) {
      assert.ok(await exists(path.join(DIST, f)), `dist/${f} must exist`);
    }
  });

  it("copies the frozen trace schema byte-identical (hash matches CONTRACT_SHA256.txt)", async () => {
    const contractSha = await readFile(path.join(ROOT, "specs", "CONTRACT_SHA256.txt"), "utf8");
    const expected = contractSha
      .split("\n")
      .find((l) => l.trim().endsWith("specs/pageintegrity.trace.v1.schema.json"))
      ?.split(/\s+/)[0];
    assert.ok(expected, "frozen schema hash must be listed in CONTRACT_SHA256.txt");
    const copied = await readFile(path.join(DIST, "specs", "pageintegrity.trace.v1.schema.json"));
    assert.equal(createHash("sha256").update(copied).digest("hex"), expected);
  });

  it("leaves no bare specifier in the worker graph", async () => {
    const barePattern =
      /from\s+["'](node:[^"']+|ajv[^"']*|ajv-formats[^"']*|canonicalize[^"']*|fast-[^"']*|json-schema-traverse[^"']*|require-from-string[^"']*)["']/g;
    const leftovers: Array<string> = [];
    async function scan(dir: string): Promise<void> {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) await scan(p);
        else if (entry.isFile() && p.endsWith(".js")) {
          const raw = await readFile(p, "utf8");
          const text = raw
            .replace(/\/\*[\s\S]*?\*\//g, "")
            .replace(/(^|\s)\/\/[^\n]*/g, "$1");
          const hits = [...text.matchAll(barePattern)].map((m) => m[0]);
          if (hits.length > 0) leftovers.push(`${path.relative(DIST, p)}: ${hits.join(", ")}`);
        }
      }
    }
    for (const d of ["core", "contract", "web", "worker"]) {
      await scan(path.join(DIST, d));
    }
    assert.deepEqual(leftovers, []);
  });

  it("does not ship the spec ZIP or evidence into dist-web/", async () => {
    assert.equal(await exists(path.join(DIST, "P034-pageintegrity-spec-v1.0.0.zip")), false);
    assert.equal(await exists(path.join(DIST, "evidence")), false);
  });
});
