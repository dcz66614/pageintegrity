#!/usr/bin/env node
/**
 * pnpm test:hash — P034-T002 hash-vector evidence runner.
 *
 * Runs, in order:
 * 1. The node:test contract suites (canonicalize, hash, validator) —
 *    RFC 8785 vectors, T001 fixture digests, validator rules.
 * 2. The independent Python JCS parity check (scripts/jcs_parity.py) —
 *    the same vectors and fixture digests computed with Python 3.12
 *    stdlib only, no TypeScript code involved.
 *
 * Exit code 0 iff both stages pass. Writes machine-readable reports to
 * evidence/ (evidence/jcs-parity-report.json from the Python stage;
 * evidence/hash-test-report.json from this runner).
 *
 * Usage: pnpm test:hash
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const EVIDENCE_DIR = join(ROOT, "evidence");
mkdirSync(EVIDENCE_DIR, { recursive: true });

const stages = [];
let failed = false;

function runStage(name, command, args) {
  console.log(`\n=== ${name} ===`);
  const result = spawnSync(command, args, {
    cwd: ROOT,
    stdio: "inherit",
    shell: false,
  });
  const exitCode = result.status ?? 1;
  stages.push({ name, command: [command, ...args].join(" "), exitCode });
  if (exitCode !== 0) {
    failed = true;
    console.error(`[test:hash] stage FAILED: ${name} (exit ${exitCode})`);
  } else {
    console.log(`[test:hash] stage passed: ${name}`);
  }
  return exitCode;
}

runStage("node:test contract suites", process.execPath, [
  "--test",
  "tests/contract/canonicalize.test.mjs",
  "tests/contract/hash.test.mjs",
  "tests/contract/validator.test.mjs",
]);

runStage("Python JCS parity (stdlib only)", "python3", [
  "scripts/jcs_parity.py",
]);

const report = {
  tool: "pnpm test:hash (scripts/test-hash.mjs)",
  node: process.version,
  stages,
  passed: !failed,
};
writeFileSync(
  join(EVIDENCE_DIR, "hash-test-report.json"),
  JSON.stringify(report, null, 2) + "\n",
);
console.log(
  `\n[test:hash] ${failed ? "FAILED" : "PASSED"} — report: evidence/hash-test-report.json`,
);
process.exit(failed ? 1 : 0);
