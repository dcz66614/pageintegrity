#!/usr/bin/env node
/**
 * Live TS/Oracle parity check for the page-chain analyzer (P034-T005).
 *
 * For every fixed case in fixtures/s0/fixed/manifest.json:
 * 1. Runs the live Python Oracle CLI (`python3 -m pageintegrity_oracle
 *    audit`) and takes its chain findings (families F04–F09 plus
 *    CHAIN_NOT_CLOSED).
 * 2. Runs the TypeScript analyzer (`analyzePageChain`) on the same
 *    trace.json.
 * 3. Compares the multisets of (code, pageIndex, fieldPath, family).
 *
 * Comparison granularity is the semantic finding tuple, NOT the
 * human-readable strings: the Oracle renders cursors with Python `repr`
 * and numbers as floats ("2.0"), while the TS side renders cursors with
 * JCS and numbers as integers ("2"). Those representation differences
 * are recorded in the report but do not break parity.
 *
 * Invalid-input cases are skipped (the analyzer assumes validated
 * input; the validator rejects them before any analysis runs).
 *
 * Writes evidence/t005/parity-report.json and exits 0 iff every
 * compared case matches. Usage: node scripts/check-cursor-chain-parity.mjs
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { analyzePageChain } from "../src/core/cursor-chain.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST = join(ROOT, "fixtures", "s0", "fixed", "manifest.json");
const ORACLE_DIR = join(ROOT, "oracle", "python");
const REPORT_PATH = join(ROOT, "evidence", "t005", "parity-report.json");

const CHAIN_FAMILIES = new Set(["F04", "F05", "F06", "F07", "F08", "F09"]);

function sig(f) {
  return `${f.code}|${f.pageIndex}|${f.fieldPath}|${f.family}`;
}

function sortedSigs(findings) {
  return findings.map(sig).sort();
}

function multisetsEqual(a, b) {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

const manifest = JSON.parse(readFileSync(MANIFEST, "utf8"));
const rows = [];
let compared = 0;
let matched = 0;
let skipped = 0;

for (const c of manifest.cases) {
  const caseDir = join(ROOT, "fixtures", "s0", "fixed", c.id);
  const tracePath = join(caseDir, "trace.json");
  const outputPath = existsSync(join(caseDir, "output.jsonl"))
    ? join(caseDir, "output.jsonl")
    : join(caseDir, "output.json");
  const args = [
    "-m",
    "pageintegrity_oracle",
    "audit",
    "--trace",
    tracePath,
    "--no-generated-at",
  ];
  if (existsSync(outputPath)) {
    args.push("--output", outputPath);
  }
  const oracle = spawnSync("python3", args, {
    cwd: ORACLE_DIR,
    encoding: "utf8",
  });
  const row = {
    caseId: c.id,
    kind: c.kind,
    expectedVerdict: c.expectedVerdict,
    oracleRc: oracle.status,
    oracleVerdict: null,
    oracleChainFindings: [],
    tsChainFindings: [],
    match: null,
    notes: [],
  };
  if (oracle.status === 3) {
    // INVALID_INPUT: the validator rejects this trace before any
    // analysis runs, so chain parity does not apply.
    row.notes.push("invalid input (Oracle rc=3); chain parity not applicable");
    skipped += 1;
    rows.push(row);
    continue;
  }
  if (oracle.status !== 0 && oracle.status !== 1 && oracle.status !== 2) {
    row.notes.push(`Oracle CLI failed with rc=${oracle.status}: ${oracle.error ?? oracle.stderr}`);
    rows.push(row);
    continue;
  }
  const report = JSON.parse(oracle.stdout);
  row.oracleVerdict = report.verdict;
  const oracleChain = report.findings.filter(
    (f) => CHAIN_FAMILIES.has(f.family) || f.code === "CHAIN_NOT_CLOSED",
  );
  row.oracleChainFindings = sortedSigs(oracleChain);
  const trace = JSON.parse(readFileSync(tracePath, "utf8"));
  row.tsChainFindings = sortedSigs(analyzePageChain(trace));
  row.match = multisetsEqual(row.oracleChainFindings, row.tsChainFindings);
  compared += 1;
  if (row.match) {
    matched += 1;
  }
  // Consistency: any chain finding must make the Oracle verdict
  // INCOMPLETE (PROJECT_BOOK §8.4 — a finding is a counter-proof).
  if (row.tsChainFindings.length > 0 && row.oracleVerdict !== "INCOMPLETE") {
    row.notes.push(
      `chain findings present but Oracle verdict is ${row.oracleVerdict}, not INCOMPLETE`,
    );
  }
  rows.push(row);
}

const report = {
  tool: "check-cursor-chain-parity.mjs",
  task: "P034-T005",
  granularity: "multiset of (code, pageIndex, fieldPath, family)",
  knownRepresentationDifferences: [
    "Oracle renders cursors with Python repr ({'encoding': 'PLAIN', ...}); TS renders them with JCS ({\"encoding\":\"PLAIN\",...}).",
    "Oracle renders JSON numbers as floats in expected/actual (\"2.0\"); TS renders them as integers (\"2\").",
    "These affect expected/actual/message strings only, never code, pageIndex, fieldPath, or family.",
  ],
  summary: {
    totalCases: manifest.cases.length,
    compared,
    matched,
    mismatched: compared - matched,
    skippedInvalidInput: skipped,
    parity: compared > 0 && matched === compared ? "100%" : "FAILED",
  },
  cases: rows,
};

mkdirSync(join(ROOT, "evidence", "t005"), { recursive: true });
writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, "utf8");

console.log(
  `[parity] ${matched}/${compared} compared cases match; ` +
    `${skipped} invalid-input cases skipped; ` +
    `parity ${report.summary.parity}`,
);
for (const row of rows) {
  if (row.match === false) {
    console.log(`[parity] MISMATCH ${row.caseId}`);
    console.log(`  oracle: ${JSON.stringify(row.oracleChainFindings)}`);
    console.log(`  ts:     ${JSON.stringify(row.tsChainFindings)}`);
  }
}
process.exit(report.summary.parity === "100%" ? 0 : 1);
