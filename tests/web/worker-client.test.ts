/**
 * Worker-client tests (P034-T011): runId discipline, stale-result
 * protection and cancel-by-terminate, against a fake worker port.
 * No real browser or worker is involved here; the browser behaviour
 * is covered by the E2E suite.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AuditClient, type WorkerPort } from "../../src/web/worker-client.ts";

interface PostedMessage {
  message: unknown;
  transfer?: Array<Transferable>;
}

class FakeWorker implements WorkerPort {
  posted: Array<PostedMessage> = [];
  terminated = false;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;

  postMessage(message: unknown, transfer?: Array<Transferable>): void {
    this.posted.push({ message, transfer });
  }

  terminate(): void {
    this.terminated = true;
  }

  deliver(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent);
  }
}

function fakeReport(verdict: string): Record<string, unknown> {
  return { schema: "pageintegrity.report/v1", verdict };
}

describe("AuditClient", () => {
  it("posts an audit with runId 1 and delivers its result", () => {
    const worker = new FakeWorker();
    const results: Array<unknown> = [];
    const client = new AuditClient({
      factory: () => worker,
      callbacks: { onResult: (_id, report) => results.push(report) },
    });
    const trace = new ArrayBuffer(8);
    const runId = client.audit(trace, null, "2026-11-27T00:00:00Z");
    assert.equal(runId, 1);
    assert.equal(worker.posted.length, 1);
    assert.equal((worker.posted[0]?.message as { type: string }).type, "audit");
    assert.deepEqual(worker.posted[0]?.transfer, [trace]);
    worker.deliver({ type: "result", runId: 1, report: fakeReport("COMPLETE") });
    assert.equal(results.length, 1);
    assert.equal((results[0] as { verdict: string }).verdict, "COMPLETE");
  });

  it("ignores a stale result once a newer audit is current", () => {
    const worker = new FakeWorker();
    const results: Array<number> = [];
    const client = new AuditClient({
      factory: () => worker,
      callbacks: { onResult: (id) => results.push(id) },
    });
    client.audit(new ArrayBuffer(4), null);
    client.audit(new ArrayBuffer(4), null);
    // The first audit's late result must never surface.
    worker.deliver({ type: "result", runId: 1, report: fakeReport("COMPLETE") });
    assert.deepEqual(results, []);
    worker.deliver({ type: "result", runId: 2, report: fakeReport("INCOMPLETE") });
    assert.deepEqual(results, [2]);
    // And a duplicate delivery of run 2 afterwards is ignored too.
    worker.deliver({ type: "result", runId: 2, report: fakeReport("COMPLETE") });
    assert.deepEqual(results, [2]);
  });

  it("cancel() terminates the worker and drops the run", () => {
    const worker = new FakeWorker();
    const results: Array<number> = [];
    const errors: Array<number> = [];
    const client = new AuditClient({
      factory: () => worker,
      callbacks: {
        onResult: (id) => results.push(id),
        onError: (id) => errors.push(id),
      },
    });
    client.audit(new ArrayBuffer(4), null);
    client.cancel();
    assert.equal(worker.terminated, true);
    assert.equal(client.currentRun(), null);
    // The cancelled run's late result is ignored.
    worker.deliver({ type: "result", runId: 1, report: fakeReport("COMPLETE") });
    assert.deepEqual(results, []);
    assert.deepEqual(errors, []);
    // A fresh audit spawns a new worker.
    const worker2 = new FakeWorker();
    const client2 = new AuditClient({
      factory: () => worker2,
      callbacks: { onResult: (id) => results.push(id) },
    });
    void client2;
    const runId2 = client.audit(new ArrayBuffer(4), null);
    assert.equal(runId2, 2);
    assert.equal(worker.posted.length, 2);
  });

  it("reports a worker-level error against the in-flight run", () => {
    const worker = new FakeWorker();
    const errors: Array<{ id: number; message: string }> = [];
    const client = new AuditClient({
      factory: () => worker,
      callbacks: { onError: (id, message) => errors.push({ id, message }) },
    });
    client.audit(new ArrayBuffer(4), null);
    worker.onerror?.({ message: "worker module failed to load" } as ErrorEvent);
    assert.equal(errors.length, 1);
    assert.equal(errors[0]?.id, 1);
    assert.match(errors[0]?.message ?? "", /failed to load/);
    assert.equal(client.currentRun(), null);
  });

  it("warmup() spawns the worker eagerly; a load failure with no run in flight goes to onWorkerError", () => {
    const worker = new FakeWorker();
    const workerErrors: Array<string> = [];
    const results: Array<number> = [];
    let factoryCalls = 0;
    const client = new AuditClient({
      factory: () => {
        factoryCalls++;
        return worker;
      },
      callbacks: {
        onResult: (id) => results.push(id),
        onError: (id) => assert.fail(`no run error expected, got run ${id}`),
        onWorkerError: (message) => workerErrors.push(message),
      },
    });
    assert.equal(client.isReady(), false);
    client.warmup();
    assert.equal(factoryCalls, 1);
    worker.onerror?.({ message: "worker module failed to load" } as ErrorEvent);
    assert.deepEqual(workerErrors, ["worker module failed to load"]);
    // A later audit spawns a fresh worker via the same factory.
    client.audit(new ArrayBuffer(4), null);
    assert.equal(factoryCalls, 2);
    worker.deliver({ type: "ready", preloadedModules: 95 });
    assert.equal(client.isReady(), true);
    worker.deliver({ type: "result", runId: 1, report: fakeReport("COMPLETE") });
    assert.deepEqual(results, [1]);
  });

  it("ignores unknown message types", () => {
    const worker = new FakeWorker();
    const results: Array<number> = [];
    const client = new AuditClient({
      factory: () => worker,
      callbacks: { onResult: (id) => results.push(id) },
    });
    client.audit(new ArrayBuffer(4), null);
    worker.deliver({ type: "something-else" });
    worker.deliver({ type: "result", runId: 1, report: fakeReport("COMPLETE") });
    assert.deepEqual(results, [1]);
  });
});
