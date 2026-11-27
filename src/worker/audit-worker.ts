/**
 * Audit Web Worker (P034-T011, PROJECT_BOOK §7.3 / §10.2).
 *
 * Runs the *real* frozen core (`auditBundle` from `src/core/report.ts`,
 * T008) off the UI thread. The core is imported dynamically only
 * after this entry has:
 * 1. pre-fetched the CommonJS closure Ajv needs (`cjs-loader.ts`),
 *    so the ESM wrappers (`vendor/ajv-2020.ts`, `vendor/ajv-formats.ts`)
 *    can re-export the real installed packages, and
 * 2. fetched the frozen trace schema from the loopback server and
 *    stashed it for the `node:fs` shim (`schema-store.ts`), so the
 *    validator compiles the real frozen schema.
 *
 * The worker never re-implements verdict logic: every verdict,
 * finding and proof condition comes from `auditBundle`. It never
 * touches the network beyond the loopback origin that served it, and
 * it persists nothing.
 *
 * Protocol (main thread <-> worker, all messages plain JSON data):
 * - in:  `{ type: "audit", runId, trace: ArrayBuffer, output: ArrayBuffer | null, generatedAt? }`
 * - out: `{ type: "ready", preloadedModules }` once, after init
 * - out: `{ type: "result", runId, report }` (report is a
 *   `pageintegrity.report/v1`; `INVALID_INPUT` is a result, not an error)
 * - out: `{ type: "error", runId, message }` only for internal failures
 *
 * Cancellation: `auditBundle` is synchronous, so a running audit
 * cannot be pre-empted from inside the worker. Real cancellation is
 * done by the main thread, which terminates this worker (killing it
 * even mid-computation) and spawns a fresh one; results are also
 * tagged with `runId` so the client ignores any result that is not
 * for the current run. Audits queue in arrival order and run one at
 * a time.
 *
 * Only erasable TypeScript syntax is used.
 */
import { preloadCjs, preloadedCount, setVendorRoot, vendorUrl } from "./cjs-loader.ts";
import { setSchemaText } from "./schema-store.ts";
import type { AuditReport } from "../core/report.ts";

export interface AuditRequest {
  type: "audit";
  runId: number;
  trace: ArrayBuffer;
  output: ArrayBuffer | null;
  generatedAt?: string;
}

export interface WorkerReady {
  type: "ready";
  preloadedModules: number;
}

export interface WorkerResult {
  type: "result";
  runId: number;
  report: AuditReport;
}

export interface WorkerError {
  type: "error";
  runId: number;
  message: string;
}

/** Startup failure before any audit exists (no runId to blame). */
export interface WorkerInitError {
  type: "init-error";
  message: string;
}

type AuditBundleFn = (
  traceBytes: Uint8Array,
  outputBytes: Uint8Array | null,
  options?: { generatedAt?: string },
) => AuditReport;

declare const self: {
  location: { href: string };
  postMessage(message: unknown): void;
  onmessage: ((event: MessageEvent) => void) | null;
};

let auditBundleFn: AuditBundleFn | null = null;
let initPromise: Promise<void> | null = null;
let inFlightRunId: number | null = null;
const queue: Array<AuditRequest> = [];

async function init(): Promise<void> {
  if (initPromise !== null) return initPromise;
  initPromise = (async () => {
    const workerUrl = new URL(self.location.href);
    setVendorRoot(new URL("../vendor/", workerUrl).href);
    await preloadCjs([
      vendorUrl("ajv/dist/2020.js"),
      vendorUrl("ajv-formats/dist/index.js"),
    ]);
    const schemaUrl = new URL(
      "../specs/pageintegrity.trace.v1.schema.json",
      workerUrl,
    );
    const res = await fetch(schemaUrl);
    if (!res.ok) {
      throw new Error(
        `audit worker: cannot fetch frozen schema (${res.status})`,
      );
    }
    setSchemaText(await res.text());
    // Dynamic import: the core graph (including the CJS wrappers and
    // the node: built-in shims) loads only after the preload above.
    const reportMod = await import("../core/report.ts");
    auditBundleFn = reportMod.auditBundle as AuditBundleFn;
    self.postMessage({
      type: "ready",
      preloadedModules: preloadedCount(),
    } satisfies WorkerReady);
  })();
  return initPromise;
}

async function processQueue(): Promise<void> {
  if (inFlightRunId !== null) return;
  const req = queue.shift();
  if (req === undefined) return;
  inFlightRunId = req.runId;
  try {
    await init();
    const fn = auditBundleFn as AuditBundleFn;
    const report = fn(
      new Uint8Array(req.trace),
      req.output === null ? null : new Uint8Array(req.output),
      req.generatedAt === undefined ? {} : { generatedAt: req.generatedAt },
    );
    self.postMessage({ type: "result", runId: req.runId, report } satisfies WorkerResult);
  } catch (error) {
    self.postMessage({
      type: "error",
      runId: req.runId,
      message: error instanceof Error ? error.message : String(error),
    } satisfies WorkerError);
  } finally {
    inFlightRunId = null;
    void processQueue();
  }
}

self.onmessage = (event: MessageEvent<AuditRequest>) => {
  const msg = event.data;
  if (msg !== null && typeof msg === "object" && msg.type === "audit") {
    queue.push(msg);
    void processQueue();
  }
};

// Start the one-time preload at worker startup — not on the first
// audit — so the main thread's warmup actually pre-warms and the
// "ready" message arrives before any audit is sent. A startup
// failure is reported as `init-error` (no runId exists yet); a later
// audit still fails closed per-run via processQueue's try/catch,
// because `initPromise` stays rejected.
void init().catch((error: unknown) => {
  self.postMessage({
    type: "init-error",
    message: error instanceof Error ? error.message : String(error),
  } satisfies WorkerInitError);
});
