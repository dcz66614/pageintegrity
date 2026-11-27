#!/usr/bin/env node
/**
 * Live TS/Oracle parity check for the key-multiset analyzer (P034-T006).
 *
 * For every fixed case in fixtures/s0/fixed/manifest.json:
 * 1. Runs the live Python Oracle CLI (`python3 -m pageintegrity_oracle
 *    audit`) and takes its multiset findings (families F01–F03 plus
 *    COUNT_MISMATCH, SCOPE_MISMATCH, SNAPSHOT_MISMATCH) and its report
 *    counts (pageRecordCount, uniqueKeyCount, duplicateKeyCount).
 * 2. Runs the TypeScript analyzer (`analyzeKeyMultiset`) on the same
 *    trace.json.
 * 3. Compares the multisets of (code, pageIndex, fieldPath, family,
 *    keyFingerprint) and the three counts.
 *
 * Comparison granularity is the semantic finding tuple plus the counts,
 * NOT the human-readable strings: the Oracle renders numbers as floats
 * in expected/actual ("5.0") while the TS side renders them as
 * integers ("5"). Those representation differences are recorded in the
 * report but do not break parity. Key fingerprints agree byte-for-byte
 * on both sides (SHA-256 hex of the key string), so they ARE compared.
 *
 * Invalid-input cases are skipped (the analyzer assumes validated
 * input; the validator rejects them before any analysis runs).
 *
 * Writes evidence/t006/parity-report.json and exits 0 iff every
 * compared case matches. Usage: node scripts/check-key-multiset-parity.mjs
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeKeyMultiset } from "../src/core/key-multiset.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST = join(ROOT, "fixtures", "s0", "fixed", "manifest.json");
const ORACLE_DIR = join(ROOT, "oracle", "python");
const REPORT_PATH = join(ROOT, "evidence", "t006", "parity-report.json");

const MULTISET_CODES = new Set([
  "DUPLICATE_KEY_SAME_PAGE",
  "DUPLICATE_KEY_CROSS_PAGE",
  "DUPLICATE_SUBSTITUTES_MISSING",
  "COUNT_MISMATCH",
  "SCOPE_MISMATCH",
  "SNAPSHOT_MISMATCH",
]);

function sig(f) {
  return `${f.code}|${f.pageIndex}|${f.fieldPath}|${f.family}|${f.keyFingerprint}`;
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

function countsEqual(a, b) {
  return (
    a.pageRecordCount === b.pageRecordCount &&
    a.uniqueKeyCount === b.uniqueKeyCount &&
    a.duplicateKeyCount === b.duplicateKeyCount
  );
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
    oracleMultisetFindings: [],
    tsMultisetFindings: [],
    oracleCounts: null,
    tsCounts: null,
    findingsMatch: null,
    countsMatch: null,
    match: null,
    notes: [],
  };
  if (oracle.status === 3) {
    // INVALID_INPUT: the validator rejects this trace before any
    // analysis runs, so multiset parity does not apply.
    row.notes.push("invalid input (Oracle rc=3); multiset parity not applicable");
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
  const oracleMultiset = report.findings.filter((f) =>
    MULTISET_CODES.has(f.code),
  );
  row.oracleMultisetFindings = sortedSigs(oracleMultiset);
  row.oracleCounts = {
    pageRecordCount: report.counts.pageRecordCount,
    uniqueKeyCount: report.counts.uniqueKeyCount,
    duplicateKeyCount: report.counts.duplicateKeyCount,
  };
  const trace = JSON.parse(readFileSync(tracePath, "utf8"));
  const ts = analyzeKeyMultiset(trace);
  row.tsMultisetFindings = sortedSigs(ts.findings);
  row.tsCounts = { ...ts.counts };
  row.findingsMatch = multisetsEqual(
    row.oracleMultisetFindings,
    row.tsMultisetFindings,
  );
  row.countsMatch = countsEqual(row.oracleCounts, row.tsCounts);
  row.match = row.findingsMatch && row.countsMatch;
  compared += 1;
  if (row.match) {
    matched += 1;
  }
  // Consistency: any multiset finding must make the Oracle verdict
  // INCOMPLETE (PROJECT_BOOK §8.4 — a finding is a counter-proof).
  if (row.tsMultisetFindings.length > 0 && row.oracleVerdict !== "INCOMPLETE") {
    row.notes.push(
      `multiset findings present but Oracle verdict is ${row.oracleVerdict}, not INCOMPLETE`,
    );
  }
  rows.push(row);
}

const report = {
  tool: "check-key-multiset-parity.mjs",
  task: "P034-T006",
  granularity:
    "multiset of (code, pageIndex, fieldPath, family, keyFingerprint) + counts (pageRecordCount, uniqueKeyCount, duplicateKeyCount)",
  knownRepresentationDifferences: [
    "Oracle renders JSON numbers as floats in expected/actual (\"5.0\"); TS renders them as integers (\"5\").",
    "These affect expected/actual/message strings only, never code, pageIndex, fieldPath, family, keyFingerprint, or counts.",
    "Key fingerprints agree byte-for-byte (SHA-256 hex of the key string) and are compared.",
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

mkdirSync(join(ROOT, "evidence", "t006"), { recursive: true });
writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, "utf8");

console.log(
  `[parity] ${matched}/${compared} compared cases match; ` +
    `${skipped} invalid-input cases skipped; ` +
    `parity ${report.summary.parity}`,
);
for (const row of rows) {
  if (row.match === false) {
    console.log(`[parity] MISMATCH ${row.caseId}`);
    console.log(`  oracle findings: ${JSON.stringify(row.oracleMultisetFindings)}`);
    console.log(`  ts findings:     ${JSON.stringify(row.tsMultisetFindings)}`);
    console.log(`  oracle counts: ${JSON.stringify(row.oracleCounts)}`);
    console.log(`  ts counts:     ${JSON.stringify(row.tsCounts)}`);
  }
}
process.exit(report.summary.parity === "100%" ? 0 : 1);
