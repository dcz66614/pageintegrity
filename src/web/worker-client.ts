/**
 * Main-thread client for the audit worker (P034-T011).
 *
 * Owns the worker lifecycle and the run discipline that makes
 * cancellation and stale-result protection real:
 * - Every audit gets a monotonically increasing `runId`. A result
 *   (or error) whose `runId` is not the current one is ignored —
 *   an older audit can never overwrite a newer input's result, even
 *   if it finishes later.
 * - `cancel()` terminates the worker outright. `auditBundle` is
 *   synchronous, so termination is the only true pre-emption; the
 *   killed worker's in-flight bytes die with it. The next audit
 *   spawns a fresh worker (which re-runs the one-time preload).
 * - Trace/output bytes are transferred to the worker (the main
 *   thread's copies are detached), so the client never retains input
 *   bytes after an audit is sent.
 *
 * The `WorkerPort` interface lets tests inject a fake worker; the
 * default factory creates the real module worker. Only erasable
 * TypeScript syntax is used.
 */
import type { AuditReport } from "../core/report.ts";

export interface WorkerPort {
  postMessage(message: unknown, transfer?: Array<Transferable>): void;
  terminate(): void;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
}

export type WorkerFactory = () => WorkerPort;

export interface AuditCallbacks {
  onReady?(preloadedModules: number): void;
  onResult(runId: number, report: AuditReport): void;
  onError(runId: number, message: string): void;
  /** Worker-level failure with no audit in flight (e.g. module load failed). */
  onWorkerError?(message: string): void;
}

export interface WorkerClientOptions {
  factory: WorkerFactory;
  callbacks: AuditCallbacks;
}

/** Default factory: the real module worker, relative to this module. */
export function defaultWorkerFactory(): WorkerPort {
  return new Worker(
    new URL("../worker/audit-worker.js", import.meta.url),
    { type: "module" },
  ) as unknown as WorkerPort;
}

export class AuditClient {
  private worker: WorkerPort | null = null;
  private nextRunId = 0;
  private currentRunId: number | null = null;
  private ready = false;
  private readonly factory: WorkerFactory;
  private readonly callbacks: AuditCallbacks;

  constructor(options: WorkerClientOptions) {
    this.factory = options.factory;
    this.callbacks = options.callbacks;
  }

  /** True once the worker has finished its one-time preload. */
  isReady(): boolean {
    return this.ready;
  }

  /**
   * Spawn the worker now so its one-time preload (Ajv closure +
   * frozen schema + core import) happens at page load, not on the
   * first audit. Idempotent; safe to call before any audit.
   */
  warmup(): void {
    this.ensureWorker();
  }

  /** The runId of the audit currently in flight, or null. */
  currentRun(): number | null {
    return this.currentRunId;
  }

  private ensureWorker(): WorkerPort {
    if (this.worker !== null) return this.worker;
    const worker = this.factory();
    worker.onmessage = (event: MessageEvent) => this.handleMessage(event);
    worker.onerror = (event: ErrorEvent) => {
      // A worker-level failure (e.g. the module failed to load) has
      // no runId; report it against the current run so the UI never
      // hangs on a spinner.
      const runId = this.currentRunId;
      this.currentRunId = null;
      this.terminateWorker();
      if (runId !== null) {
        this.callbacks.onError(runId, event.message || "worker error");
      } else {
        this.callbacks.onWorkerError?.(event.message || "worker error");
      }
    };
    this.worker = worker;
    this.ready = false;
    return worker;
  }

  private terminateWorker(): void {
    if (this.worker !== null) {
      this.worker.onmessage = null;
      this.worker.onerror = null;
      this.worker.terminate();
      this.worker = null;
    }
    this.ready = false;
  }

  private handleMessage(event: MessageEvent): void {
    const msg = event.data as
      | { type: "ready"; preloadedModules: number }
      | { type: "result"; runId: number; report: AuditReport }
      | { type: "error"; runId: number; message: string }
      | { type: "init-error"; message: string };
    if (msg === null || typeof msg !== "object" || typeof msg.type !== "string") return;
    if (msg.type === "ready") {
      this.ready = true;
      this.callbacks.onReady?.(msg.preloadedModules);
      return;
    }
    if (msg.type === "init-error") {
      this.callbacks.onWorkerError?.(msg.message);
      return;
    }
    if (msg.type === "result") {
      // Stale-result protection: only the current run may deliver.
      if (msg.runId !== this.currentRunId) return;
      this.currentRunId = null;
      this.callbacks.onResult(msg.runId, msg.report);
      return;
    }
    if (msg.type === "error") {
      if (msg.runId !== this.currentRunId) return;
      this.currentRunId = null;
      this.callbacks.onError(msg.runId, msg.message);
    }
    // Unknown message types are ignored.
  }

  /**
   * Send an audit. `trace` / `output` are transferred to the worker
   * (detached on this side). Returns the new runId. If an audit is
   * already in flight it keeps running in the worker queue, but its
   * result will be ignored once this newer run is current — the
   * worker processes audits in order and the client only accepts the
   * latest runId.
   */
  audit(
    trace: ArrayBuffer,
    output: ArrayBuffer | null,
    generatedAt?: string,
  ): number {
    const worker = this.ensureWorker();
    this.nextRunId += 1;
    const runId = this.nextRunId;
    this.currentRunId = runId;
    const transfer: Array<Transferable> = [trace];
    if (output !== null) transfer.push(output);
    worker.postMessage(
      { type: "audit", runId, trace, output, generatedAt },
      transfer,
    );
    return runId;
  }

  /**
   * Cancel the in-flight audit: terminate the worker immediately
   * (true pre-emption, even mid-computation) and drop the run. The
   * next audit spawns a fresh worker.
   */
  cancel(): void {
    this.currentRunId = null;
    this.terminateWorker();
  }

  /** Release the worker (used by Clear). Drops any in-flight run. */
  dispose(): void {
    this.currentRunId = null;
    this.terminateWorker();
  }
}
