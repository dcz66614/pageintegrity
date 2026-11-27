/**
 * T012 build-isolation regression test (T011 review F1).
 *
 * The bug: `pnpm build` (plain tsc, which `test:cli` runs) used to
 * overwrite the web-ready dist/ with output containing bare specifiers
 * (`canonicalize`, `node:crypto`, `node:fs`, `ajv/dist/2020.js`), so
 * running E2E without `build:web` first timed out at 30 s in the
 * before hook (worker never ready). The fix separates the trees:
 * `pnpm build` -> dist/ (CLI, plain tsc) and `pnpm build:web` ->
 * dist-web/ (web-ready). This test is the regression check that catches
 * the ordering bug:
 *   1. dist-web/ contains no bare specifier (same pattern as
 *      scripts/build-web.mjs step 6) while dist/ still does (the trees
 *      genuinely differ — the CLI tree is NOT web-ready by design);
 *   2. running plain `pnpm build` leaves every dist-web/ file
 *      byte-identical;
 *   3. after that plain build, the web UI served from dist-web/ still
 *      reaches worker-ready in a real browser — no build:web in between.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Browser } from "../e2e/cdp-driver.mjs";
import { serveWeb } from "../../scripts/serve-web.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const DIST = path.join(ROOT, "dist");
const DIST_WEB = path.join(ROOT, "dist-web");

// Same bare-specifier pattern as scripts/build-web.mjs step 6.
const BARE_PATTERN = /from\s+["'](node:[^"']+|ajv[^"']*|ajv-formats[^"']*|canonicalize[^"']*|fast-[^"']*|json-schema-traverse[^"']*|require-from-string[^"']*)["']/g;

function jsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...jsFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".js")) out.push(full);
  }
  return out;
}

function hashTree(dir) {
  const hashes = new Map();
  for (const file of jsFiles(dir)) {
    hashes.set(
      path.relative(dir, file),
      createHash("sha256").update(readFileSync(file)).digest("hex"),
    );
  }
  return hashes;
}

describe("build isolation (T011 review F1)", () => {
  it("dist-web/ has no bare specifiers; dist/ (CLI) still has node: imports", () => {
    const leftovers = [];
    for (const file of jsFiles(DIST_WEB)) {
      // Same as scripts/build-web.mjs step 6: imports cannot live in
      // comments, so strip them — the vendor wrappers document the
      // specifier they replace in their header comments.
      const text = readFileSync(file, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/(^|\s)\/\/[^\n]*/g, "$1");
      const hits = [...text.matchAll(BARE_PATTERN)].map((m) => m[0]);
      if (hits.length > 0) leftovers.push(`${path.relative(ROOT, file)}: ${hits.join(", ")}`);
    }
    assert.deepEqual(leftovers, [], "bare specifiers remain in dist-web/");
    // The CLI tree must still contain plain node: imports — otherwise the
    // two trees would not be genuinely separate builds.
    const cliMain = readFileSync(path.join(DIST, "cli", "main.js"), "utf8");
    assert.match(cliMain, /node:crypto|node:fs/);
  });

  it("plain `pnpm build` leaves dist-web/ byte-identical, and the worker still becomes ready", async () => {
    const before = hashTree(DIST_WEB);
    assert.ok(before.size > 0, "dist-web/ has no .js files — run `pnpm build:web` first");
    const res = spawnSync("pnpm", ["build"], { cwd: ROOT, encoding: "utf8" });
    assert.equal(res.status, 0, `pnpm build failed: ${res.stderr}`);
    const after = hashTree(DIST_WEB);
    assert.deepEqual(
      [...after.entries()],
      [...before.entries()],
      "plain `pnpm build` changed dist-web/ files",
    );

    // Live check: serve the untouched dist-web/ and confirm the worker
    // becomes ready without any build:web in between (the F1 symptom was
    // a 30 s timeout here).
    const server = await serveWeb(DIST_WEB, 0);
    const browser = new Browser();
    try {
      await browser.launch(server.url);
      await browser.waitFor(`window.__pi.state().workerReady === true`, 30_000, "worker ready after plain pnpm build");
    } finally {
      await browser?.close();
      server?.server.close();
    }
  });
});
