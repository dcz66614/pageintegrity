/**
 * T012 network-zero evidence test (IMPLEMENTATION_PLAN §5 T012: 0 network
 * requests).
 *
 * Runs a FULL audit flow (not just page load) in a real browser against
 * dist-web/ served on loopback, captures every request URL the page made
 * from load through the COMPLETE verdict, persists the log to
 * evidence/integration/network-requests.json, and asserts every URL is
 * loopback (or data:/blob:/about:blank). The E2E suite's loads-offline
 * test covers page load only; this test covers the whole audit flow.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Browser } from "../e2e/cdp-driver.mjs";
import { serveWeb } from "../../scripts/serve-web.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const DIST_WEB = path.join(ROOT, "dist-web");
const EVIDENCE = path.join(ROOT, "evidence", "integration");
const LOG_PATH = path.join(EVIDENCE, "network-requests.json");
const FIXED = path.join(ROOT, "fixtures", "s0", "fixed");

function isLoopbackOrLocal(u) {
  return (
    u.startsWith("http://127.0.0.1") ||
    u.startsWith("http://localhost") ||
    u.startsWith("data:") ||
    u.startsWith("blob:") ||
    u === "about:blank"
  );
}

describe("network zero over a full audit flow", () => {
  let server;
  let browser;

  before(async () => {
    mkdirSync(EVIDENCE, { recursive: true });
    server = await serveWeb(DIST_WEB, 0);
    browser = new Browser();
    await browser.launch(server.url);
    await browser.waitFor(`window.__pi.state().workerReady === true`, 30_000, "worker ready");
  });

  after(async () => {
    await browser?.close();
    server?.server.close();
  });

  it("clean fixture audit makes zero non-loopback requests", async () => {
    await browser.setFileInputFiles("#trace-input", [path.join(FIXED, "clean-3-records", "trace.json")]);
    await browser.setFileInputFiles("#output-input", [path.join(FIXED, "clean-3-records", "output.jsonl")]);
    await browser.waitFor(`window.__pi.state().hasTrace === true`, 10_000, "trace input accepted");
    await browser.click("#audit-btn");
    await browser.waitFor(
      `document.querySelector(".banner") !== null && document.querySelector(".banner").dataset.verdict === "COMPLETE"`,
      30_000,
      "verdict COMPLETE",
    );
    assert.deepEqual(browser.consoleErrors, []);
    const urls = [...browser.networkUrls];
    const offOrigin = urls.filter((u) => !isLoopbackOrLocal(u));
    writeFileSync(
      LOG_PATH,
      JSON.stringify({ flow: "load + clean-3-records audit to COMPLETE", requests: urls, nonLoopback: offOrigin }, null, 2) + "\n",
    );
    assert.deepEqual(offOrigin, [], `non-loopback requests: ${offOrigin.join(", ")}`);
    assert.ok(urls.length > 0, "expected at least the page + worker requests to be logged");
  });
});
