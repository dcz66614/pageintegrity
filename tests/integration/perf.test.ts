/**
 * T012 performance regression test (IMPLEMENTATION_PLAN §5 T012):
 * 50,000 records / <=64 MiB, P95 <= 5 s on the TS engine.
 *
 * Builds the deterministic 50,000-record bundle in memory
 * (scripts/perf-bundle.mjs) and runs the real auditBundle 11 times.
 * The full 100-run evidence (TS + Oracle CLI + CLI end to end, raw
 * per-run durations) lives in evidence/integration/perf-50k.json,
 * produced by `node scripts/measure_perf.mjs`; this test is the
 * suite-time guard that the criterion still holds.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { auditBundle } from "../../src/core/report.ts";
import {
  PERF_MAX_TOTAL_BYTES,
  PERF_P95_MAX_MS,
  PERF_RECORD_COUNT,
  buildPerfBundle,
} from "../../scripts/perf-bundle.mjs";

const RUNS = 11;
const GENERATED_AT = "2026-11-27T00:00:00.000Z";

function p95(durationsMs) {
  const sorted = [...durationsMs].sort((a, b) => a - b);
  return sorted[Math.ceil(0.95 * sorted.length) - 1];
}

describe("performance: 50,000 records / <=64 MiB", () => {
  it(`auditBundle P95 <= ${PERF_P95_MAX_MS} ms over ${RUNS} runs, verdict COMPLETE`, () => {
    const { traceBytes, outputBytes } = buildPerfBundle();
    assert.equal(traceBytes.length + outputBytes.length <= PERF_MAX_TOTAL_BYTES, true,
      `bundle total ${traceBytes.length + outputBytes.length} B exceeds 64 MiB`);
    const durations = [];
    const coreHashes = new Set();
    for (let i = 0; i < RUNS; i++) {
      const start = performance.now();
      const report = auditBundle(traceBytes, outputBytes, { generatedAt: GENERATED_AT });
      durations.push(performance.now() - start);
      assert.equal(report.verdict, "COMPLETE", `run ${i}: expected COMPLETE`);
      assert.equal(report.counts.pageRecordCount, PERF_RECORD_COUNT);
      const core = { ...report };
      delete core.generatedAt;
      coreHashes.add(createHash("sha256").update(JSON.stringify(core)).digest("hex"));
    }
    assert.equal(coreHashes.size, 1, "all runs must produce the same core report hash");
    const p95Ms = p95(durations);
    assert.ok(
      p95Ms <= PERF_P95_MAX_MS,
      `P95 ${p95Ms.toFixed(1)} ms exceeds ${PERF_P95_MAX_MS} ms (durations: ${durations.map((d) => d.toFixed(1)).join(", ")})`,
    );
  });
});
