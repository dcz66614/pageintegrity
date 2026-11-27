/**
 * Minimal CDP driver for the P034-T011 E2E suite (no new dependencies).
 *
 * Launches the cached Chromium binary (or `$CHROME_PATH`) headless,
 * connects over its DevTools WebSocket with Node's built-in
 * `WebSocket`, and exposes the small surface the tests need:
 * navigate, evaluate, click, set file inputs, screenshots, console
 * errors, network requests and download behaviour.
 */
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export function findChromium() {
  if (process.env.CHROME_PATH !== undefined && process.env.CHROME_PATH !== "") {
    return process.env.CHROME_PATH;
  }
  const cacheRoot = path.join(process.env.HOME ?? "", ".cache", "ms-playwright");
  if (existsSync(cacheRoot)) {
    const candidates = [];
    for (const entry of readdirSync(cacheRoot)) {
      if (!entry.startsWith("chromium-")) continue;
      const exe = path.join(cacheRoot, entry, "chrome-linux64", "chrome");
      if (existsSync(exe)) candidates.push(exe);
    }
    candidates.sort();
    if (candidates.length > 0) return candidates[candidates.length - 1];
  }
  for (const name of ["chromium", "chromium-browser", "google-chrome"]) {
    try {
      const found = execFileSync("which", [name], { encoding: "utf8" }).trim();
      if (found !== "") return found;
    } catch {
      // Not on PATH.
    }
  }
  throw new Error(
    "cdp-driver: no Chromium found (set CHROME_PATH, or install the Playwright chromium cache)",
  );
}

export class Browser {
  proc = null;
  ws = null;
  sessionId = null;
  nextId = 1;
  pending = new Map();

  consoleErrors = [];
  networkUrls = [];
  userDataDir;

  constructor() {
    this.userDataDir = path.join(
      tmpdir(),
      `pi-e2e-${process.pid}-${Date.now()}`,
    );
    mkdirSync(this.userDataDir, { recursive: true });
  }

  async launch(url) {
    const chrome = findChromium();
    const debugPort = 19000 + (process.pid % 1000);
    this.proc = spawn(
      chrome,
      [
        "--headless=new",
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${this.userDataDir}`,
        "--no-sandbox",
        "--disable-gpu",
        "--window-size=1280,900",
        "--no-first-run",
        "--no-default-browser-check",
        url,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    // The DevTools URL is printed on stderr.
    const wsUrl = await new Promise((resolve, reject) => {
      let out = "";
      const onData = (chunk) => {
        out += chunk.toString();
        const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(out);
        if (m !== null) {
          cleanup();
          resolve(m[1]);
        }
      };
      const onExit = () => {
        cleanup();
        reject(new Error(`cdp-driver: chromium exited early: ${out.slice(-2000)}`));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`cdp-driver: timed out waiting for DevTools URL: ${out.slice(-2000)}`));
      }, 30_000);
      const cleanup = () => {
        clearTimeout(timer);
        this.proc?.stderr?.off("data", onData);
        this.proc?.off("exit", onExit);
      };
      this.proc?.stderr?.on("data", onData);
      this.proc?.on("exit", onExit);
    });
    this.ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      this.ws?.addEventListener("open", () => resolve(), { once: true });
      this.ws?.addEventListener("error", (e) => reject(new Error(`cdp-driver: websocket error: ${String(e)}`)), {
        once: true,
      });
    });
    this.ws.addEventListener("message", (event) => this.onMessage(String(event.data)));
    const targets = await this.send("Target.getTargets", {});
    const page = targets.targetInfos.find(
      (t) => t.type === "page" && t.url.startsWith("http://127.0.0.1"),
    );
    if (page === undefined) throw new Error("cdp-driver: no page target found");
    const attached = await this.send("Target.attachToTarget", {
      targetId: page.targetId,
      flatten: true,
    });
    this.sessionId = attached.sessionId;
    await this.session("Runtime.enable", {});
    await this.session("Network.enable", {});
    await this.session("Page.enable", {});
  }

  onMessage(data) {
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (msg.id !== undefined) {
      const pending = this.pending.get(msg.id);
      if (pending !== undefined) {
        this.pending.delete(msg.id);
        if (msg.error !== undefined) pending.reject(new Error(`cdp: ${msg.error.message}`));
        else pending.resolve(msg.result);
      }
      return;
    }
    // Events.
    if (msg.method === "Runtime.exceptionThrown") {
      const params = msg.params;
      this.consoleErrors.push(
        params.exceptionDetails?.exception?.description ?? params.exceptionDetails?.text ?? "unknown exception",
      );
    } else if (msg.method === "Runtime.consoleAPICalled") {
      const params = msg.params;
      if (params.type === "error") {
        this.consoleErrors.push(
          (params.args ?? []).map((a) => String(a.value ?? a.description ?? "")).join(" "),
        );
      }
    } else if (msg.method === "Network.requestWillBeSent") {
      const params = msg.params;
      if (params.request?.url !== undefined) this.networkUrls.push(params.request.url);
    }
  }

  send(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws?.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`cdp-driver: timeout waiting for ${method}`));
        }
      }, 60_000);
    });
  }

  session(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws?.send(JSON.stringify({ id, sessionId: this.sessionId, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`cdp-driver: timeout waiting for ${method}`));
        }
      }, 60_000);
    });
  }

  /** Evaluate a JS expression in the page; returns the JSON-able value. */
  async evaluate(expression) {
    const result = await this.session("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails !== undefined) {
      throw new Error(
        `cdp-driver: page evaluation failed: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`,
      );
    }
    return result.result?.value;
  }

  async click(selector) {
    await this.evaluate(
      `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error("missing " + ${JSON.stringify(selector)}); el.click(); return true; })()`,
    );
  }

  /** Set the files of a <input type="file"> by absolute path. */
  async setFileInputFiles(selector, files) {
    const doc = await this.session("DOM.getDocument", { depth: -1 });
    const found = await this.session("DOM.querySelector", {
      nodeId: doc.root.nodeId,
      selector,
    });
    if (found.nodeId === 0) throw new Error(`cdp-driver: no element matches ${selector}`);
    await this.session("DOM.setFileInputFiles", { files, nodeId: found.nodeId });
  }

  async setDownloadPath(dir) {
    await this.send("Browser.setDownloadBehavior", {
      behavior: "allow",
      downloadPath: dir,
    });
  }

  async screenshot(filePath) {
    const shot = await this.session("Page.captureScreenshot", {
      format: "png",
    });
    const { writeFileSync } = await import("node:fs");
    writeFileSync(filePath, Buffer.from(shot.data, "base64"));
  }

  /** Poll `expression` until it returns truthy (or the timeout elapses). */
  async waitFor(expression, timeoutMs = 30_000, label = expression) {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        const value = await this.evaluate(expression);
        if (value === true) return;
      } catch (e) {
        lastError = e;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(
      `cdp-driver: waitFor timed out after ${timeoutMs}ms: ${label}${lastError !== null ? ` (last error: ${String(lastError)})` : ""}`,
    );
  }

  async close() {
    try {
      this.ws?.close();
    } catch {
      // Already closed.
    }
    if (this.proc !== null && !this.proc.killed) {
      this.proc.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 500));
      if (!this.proc.killed) this.proc.kill("SIGKILL");
    }
    const { rmSync } = await import("node:fs");
    rmSync(this.userDataDir, { recursive: true, force: true });
  }
}
