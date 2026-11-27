/**
 * No-persistence tests (P034-T011, PROJECT_BOOK §0.2 / §7.3 / §11).
 *
 * The Web UI must not write inputs to localStorage, IndexedDB,
 * cookies or any server, and must not fetch anything off-origin.
 * These are source-level guards: the E2E suite additionally verifies
 * the behaviour in a real browser (empty storage, zero non-loopback
 * requests).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const WEB_SRC = path.join(ROOT, "src", "web");
const WORKER_SRC = path.join(ROOT, "src", "worker");

async function readAllTs(dir: string): Promise<Array<{ file: string; text: string }>> {
  const out: Array<{ file: string; text: string }> = [];
  async function walk(d: string): Promise<void> {
    for (const entry of await readdir(d, { withFileTypes: true })) {
      const p = path.join(d, entry.name);
      if (entry.isDirectory()) await walk(p);
      else if (entry.isFile() && p.endsWith(".ts")) {
        out.push({ file: path.relative(ROOT, p), text: await readFile(p, "utf8") });
      }
    }
  }
  await walk(dir);
  return out;
}

describe("no persistence", () => {
  it("web + worker sources never touch storage, cookies or off-origin fetch", async () => {
    const files = [...(await readAllTs(WEB_SRC)), ...(await readAllTs(WORKER_SRC))];
    assert.ok(files.length >= 8, `expected >= 8 web/worker sources, got ${files.length}`);
    const forbidden: Array<[RegExp, string]> = [
      [/localStorage/, "localStorage"],
      [/sessionStorage/, "sessionStorage"],
      [/indexedDB/, "indexedDB"],
      [/document\.cookie/, "document.cookie"],
      [/XMLHttpRequest/, "XMLHttpRequest"],
      [/navigator\.sendBeacon/, "sendBeacon"],
      [/https?:\/\/(?!127\.0\.0\.1|localhost)/, "absolute http(s) URL"],
    ];
    for (const { file, text } of files) {
      // Comments mention these names in documentation; only real
      // usage counts. Strip block and line comments first.
      const code = text
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/(^|\s)\/\/[^\n]*/g, "$1");
      for (const [pattern, label] of forbidden) {
        assert.doesNotMatch(
          code,
          pattern,
          `${file} must not use ${label} (PROJECT_BOOK §0.2/§7.3)`,
        );
      }
    }
  });

  it("the only fetch targets are same-origin vendor/schema files", async () => {
    const files = [...(await readAllTs(WEB_SRC)), ...(await readAllTs(WORKER_SRC))];
    for (const { file, text } of files) {
      for (const match of text.matchAll(/fetch\(([^)]*)\)/g)) {
        const arg = match[1] ?? "";
        // Allowed: fetch(url) where url is a variable holding a
        // same-origin URL built from import.meta.url / the vendor
        // root — never a string literal with an external origin.
        assert.doesNotMatch(arg, /["']https?:\/\//, `${file}: fetch must not target an absolute URL`);
      }
    }
  });
});
