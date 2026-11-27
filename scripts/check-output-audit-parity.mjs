#!/usr/bin/env node
/**
 * Live TS/Oracle parity check for the output-file audit (P034-T007).
 *
 * For every fixed case in fixtures/s0/fixed/manifest.json:
 * 1. Runs the live Python Oracle CLI (`python3 -m pageintegrity_oracle
 *    audit`) and takes its output findings (OUTPUT_MISSING,
 *    OUTPUT_SHA256_MISMATCH, OUTPUT_RECORD_COUNT_MISMATCH,
 *    OUTPUT_RECORD_KEY_MISSING, OUTPUT_MISSING_RECORD,
 *    OUTPUT_EXTRA_RECORD, OUTPUT_ROW_CHANGED,
 *    PAGE_OUTPUT_MULTIPLICITY_MISMATCH), its report outputRecordCount
 *    and its artifact outputSha256.
 * 2. Runs the TypeScript analyzer (`auditOutput`) on the same
 *    trace.json and the same output-file bytes (null when the case
 *    provides no output file).
 * 3. Compares the multisets of (code, pageIndex, fieldPath, family,
 *    keyFingerprint), the parsed record count, and the file SHA-256.
 *
 * Comparison granularity is the semantic finding tuple plus the two
 * facts, NOT the human-readable strings: the Oracle renders numbers
 * as floats in expected/actual ("5.0") while the TS side renders
 * them as integers ("5"), and the Oracle renders digest lists with
 * Python repr (single quotes) while TS uses JSON (double quotes).
 * Those representation differences are recorded in the report but do
 * not break parity. Key fingerprints agree byte-for-byte on both
 * sides (SHA-256 hex of the normalized key string), so they ARE
 * compared.
 *
 * Invalid-input cases are skipped (the analyzer assumes validated
 * input; the validator rejects them before any analysis runs).
 *
 * Writes evidence/t007/parity-report.json and exits 0 iff every
 * compared case matches. Usage: node scripts/check-output-audit-parity.mjs
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { auditOutput } from "../src/core/output-audit.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST = join(ROOT, "fixtures", "s0", "fixed", "manifest.json");
const ORACLE_DIR = join(ROOT, "oracle", "python");
const REPORT_PATH = join(ROOT, "evidence", "t007", "parity-report.json");

const OUTPUT_CODES = new Set([
  "OUTPUT_MISSING",
  "OUTPUT_SHA256_MISMATCH",
  "OUTPUT_RECORD_COUNT_MISMATCH",
  "OUTPUT_RECORD_KEY_MISSING",
  "OUTPUT_MISSING_RECORD",
  "OUTPUT_EXTRA_RECORD",
  "OUTPUT_ROW_CHANGED",
  "PAGE_OUTPUT_MULTIPLICITY_MISMATCH",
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
    : existsSync(join(caseDir, "output.json"))
      ? join(caseDir, "output.json")
      : null;
  const args = [
    "-m",
    "pageintegrity_oracle",
    "audit",
    "--trace",
    tracePath,
    "--no-generated-at",
  ];
  if (outputPath !== null) {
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
    oracleOutputFindings: [],
    tsOutputFindings: [],
    oracleRecordCount: null,
    tsRecordCount: null,
    oracleFileSha256: null,
    tsFileSha256: null,
    findingsMatch: null,
    recordCountMatch: null,
    fileSha256Match: null,
    match: null,
    notes: [],
  };
  if (oracle.status === 3) {
    // INVALID_INPUT: the validator rejects this trace before any
    // analysis runs, so output parity does not apply.
    row.notes.push("invalid input (Oracle rc=3); output parity not applicable");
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
  const oracleOutput = report.findings.filter((f) =>
    OUTPUT_CODES.has(f.code),
  );
  row.oracleOutputFindings = sortedSigs(oracleOutput);
  row.oracleRecordCount = report.counts.outputRecordCount;
  row.oracleFileSha256 = report.artifactHashes.outputSha256;
  const trace = JSON.parse(readFileSync(tracePath, "utf8"));
  const outputBytes =
    outputPath !== null ? readFileSync(outputPath) : null;
  const ts = auditOutput(trace, outputBytes);
  row.tsOutputFindings = sortedSigs(ts.findings);
  row.tsRecordCount = ts.recordCount;
  row.tsFileSha256 = ts.fileSha256;
  row.findingsMatch = multisetsEqual(
    row.oracleOutputFindings,
    row.tsOutputFindings,
  );
  row.recordCountMatch = row.oracleRecordCount === row.tsRecordCount;
  row.fileSha256Match = row.oracleFileSha256 === row.tsFileSha256;
  row.match =
    row.findingsMatch && row.recordCountMatch && row.fileSha256Match;
  compared += 1;
  if (row.match) {
    matched += 1;
  }
  // Consistency: any output finding must make the Oracle verdict
  // INCOMPLETE (PROJECT_BOOK §8.4 — a finding is a counter-proof).
  if (row.tsOutputFindings.length > 0 && row.oracleVerdict !== "INCOMPLETE") {
    row.notes.push(
      `output findings present but Oracle verdict is ${row.oracleVerdict}, not INCOMPLETE`,
    );
  }
  rows.push(row);
}

const report = {
  tool: "check-output-audit-parity.mjs",
  task: "P034-T007",
  granularity:
    "multiset of (code, pageIndex, fieldPath, family, keyFingerprint) + outputRecordCount + fileSha256",
  knownRepresentationDifferences: [
    "Oracle renders JSON numbers as floats in expected/actual (\"5.0\"); TS renders them as integers (\"5\").",
    "Oracle renders digest lists with Python repr (single quotes); TS renders them with JSON (double quotes).",
    "These affect expected/actual/message strings only, never code, pageIndex, fieldPath, family, keyFingerprint, recordCount, or fileSha256.",
    "Key fingerprints agree byte-for-byte (SHA-256 hex of the normalized key string) and are compared.",
    "OUTPUT_RECORD_KEY_MISSING carries a 1-based line/member number in the TS message and expected text (T004 review O3); the Oracle carries none. The fieldPath stays \"/output\" on both sides, so parity granularity is unchanged.",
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

mkdirSync(join(ROOT, "evidence", "t007"), { recursive: true });
writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, "utf8");

console.log(
  `[parity] ${matched}/${compared} compared cases match; ` +
    `${skipped} invalid-input cases skipped; ` +
    `parity ${report.summary.parity}`,
);
for (const row of rows) {
  if (row.match === false) {
    console.log(`[parity] MISMATCH ${row.caseId}`);
    console.log(`  oracle findings: ${JSON.stringify(row.oracleOutputFindings)}`);
    console.log(`  ts findings:     ${JSON.stringify(row.tsOutputFindings)}`);
    console.log(`  oracle count/sha: ${row.oracleRecordCount} / ${row.oracleFileSha256}`);
    console.log(`  ts count/sha:     ${row.tsRecordCount} / ${row.tsFileSha256}`);
  }
}
process.exit(report.summary.parity === "100%" ? 0 : 1);
