/**
 * T012 determinism regression test (IMPLEMENTATION_PLAN §4.3, §5 T012):
 * 100 repeated runs of the same input must produce the same result hash.
 *
 * Covers the S0 determinism input (clean-3-records, 100 runs — the same
 * check the S0 gate performs) and the 50,000-record performance bundle
 * (20 runs). The full 100-run evidence on the 50k bundle lives in
 * evidence/integration/perf-50k.json (scripts/measure_perf.mjs).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { auditBundle } from "../../src/core/report.ts";
import { buildPerfBundle } from "../../scripts/perf-bundle.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const GENERATED_AT = "2026-11-27T00:00:00.000Z";

function coreHash(report) {
  const core = { ...report };
  delete core.generatedAt;
  return createHash("sha256").update(JSON.stringify(core)).digest("hex");
}

describe("determinism", () => {
  it("100 runs on clean-3-records produce one core report hash", () => {
    const traceBytes = readFileSync(path.join(ROOT, "fixtures", "s0", "fixed", "clean-3-records", "trace.json"));
    const outputBytes = readFileSync(path.join(ROOT, "fixtures", "s0", "fixed", "clean-3-records", "output.jsonl"));
    const hashes = new Set();
    for (let i = 0; i < 100; i++) {
      const report = auditBundle(traceBytes, outputBytes, { generatedAt: GENERATED_AT });
      assert.equal(report.verdict, "COMPLETE");
      hashes.add(coreHash(report));
    }
    assert.equal(hashes.size, 1);
    // The S0 gate's recorded core SHA for this input (evidence/s0/S0_REPORT.md).
    assert.equal([...hashes][0], "7db8b7e0721c2e6d297ab545193684bbe22e096da7270fcc70d275ee5d8eeead");
  });

  it("20 runs on the 50,000-record bundle produce one core report hash", () => {
    const { traceBytes, outputBytes } = buildPerfBundle();
    const hashes = new Set();
    for (let i = 0; i < 20; i++) {
      const report = auditBundle(traceBytes, outputBytes, { generatedAt: GENERATED_AT });
      assert.equal(report.verdict, "COMPLETE");
      hashes.add(coreHash(report));
    }
    assert.equal(hashes.size, 1);
  });
});
