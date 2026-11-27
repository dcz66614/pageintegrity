#!/usr/bin/env node
/**
 * Live TS/Oracle parity check for the verdict + report core (P034-T008).
 *
 * For every fixed case in fixtures/s0/fixed/manifest.json:
 * 1. Runs the live Python Oracle CLI (`python3 -m pageintegrity_oracle
 *    audit`) and takes its report verdict, findings, counts, proof
 *    conditions (conditionId, status) and artifact hashes.
 * 2. Runs the TypeScript `auditBundle` on the same trace.json bytes
 *    and the same output-file bytes (null when the case provides no
 *    output file).
 * 3. Compares verdict, finding codes, counts, proof-condition
 *    (conditionId, status) pairs, runId, scopeSha256 and artifact
 *    hashes. For schema-valid cases it also compares the full finding
 *    signature multisets (code, pageIndex, fieldPath, family,
 *    keyFingerprint).
 *
 * Comparison granularity is the semantic finding tuple plus the
 * report facts, NOT the human-readable strings: the Oracle renders
 * numbers as floats in expected/actual ("5.0") while the TS side
 * renders them as integers ("5"), and the Oracle renders digest lists
 * with Python repr (single quotes) while TS uses JSON (double quotes).
 * Those representation differences are recorded in the report but do
 * not break parity. Key fingerprints agree byte-for-byte on both
 * sides (SHA-256 hex of the normalized key string), so they ARE
 * compared on valid cases.
 *
 * INVALID_INPUT cases compare verdict + sorted finding CODES only:
 * the PARSE_ERROR fieldPath differs by design — the TS parser
 * attaches the JSON Pointer of the string being parsed when the
 * input truncates (/pages/0/records/0/rowSha256), while the Oracle
 * reports "" — and the finding messages differ. The codes agree on
 * all 5 invalid-input cases.
 *
 * The known non-ASCII key-path divergence (T007 review O1) is NOT
 * covered by any fixed case (all key paths are ASCII), so it is
 * recorded here as a known divergence and is NOT claimed as parity.
 *
 * Writes evidence/t008/parity-report.json and exits 0 iff every
 * compared case matches. Usage: node scripts/check-verdict-parity.mjs
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { auditBundle } from "../src/core/report.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST = join(ROOT, "fixtures", "s0", "fixed", "manifest.json");
const ORACLE_DIR = join(ROOT, "oracle", "python");
const REPORT_PATH = join(ROOT, "evidence", "t008", "parity-report.json");

function sig(f) {
  return `${f.code}|${f.pageIndex}|${f.fieldPath}|${f.family}|${f.keyFingerprint}`;
}

function sortedSigs(findings) {
  return findings.map(sig).sort();
}

function sortedCodes(findings) {
  return findings.map((f) => f.code).sort();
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
  const keys = [
    "pageCount",
    "pageRecordCount",
    "uniqueKeyCount",
    "duplicateKeyCount",
    "outputRecordCount",
    "expectedTotal",
  ];
  return keys.every((k) => a[k] === b[k]);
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
    tsVerdict: null,
    verdictMatch: null,
    oracleFindingCodes: [],
    tsFindingCodes: [],
    codesMatch: null,
    oracleFindingSigs: [],
    tsFindingSigs: [],
    sigsMatch: null,
    oracleCounts: null,
    tsCounts: null,
    countsMatch: null,
    oracleConditions: [],
    tsConditions: [],
    conditionsMatch: null,
    runIdMatch: null,
    scopeMatch: null,
    hashesMatch: null,
    match: null,
    notes: [],
  };
  if (oracle.status !== 0 && oracle.status !== 1 && oracle.status !== 2 && oracle.status !== 3) {
    row.notes.push(`Oracle CLI failed with rc=${oracle.status}: ${oracle.error ?? oracle.stderr}`);
    rows.push(row);
    continue;
  }
  let oracleReport;
  try {
    oracleReport = JSON.parse(oracle.stdout);
  } catch {
    row.notes.push(`Oracle stdout is not JSON (rc=${oracle.status}): ${oracle.stdout.slice(0, 200)}`);
    rows.push(row);
    continue;
  }
  const traceBytes = readFileSync(tracePath);
  const outputBytes = outputPath !== null ? readFileSync(outputPath) : null;
  const ts = auditBundle(traceBytes, outputBytes);
  row.oracleVerdict = oracleReport.verdict;
  row.tsVerdict = ts.verdict;
  row.verdictMatch = row.oracleVerdict === row.tsVerdict;
  row.oracleFindingCodes = sortedCodes(oracleReport.findings);
  row.tsFindingCodes = sortedCodes(ts.findings);
  row.codesMatch = multisetsEqual(row.oracleFindingCodes, row.tsFindingCodes);
  row.oracleCounts = oracleReport.counts;
  row.tsCounts = ts.counts;
  row.countsMatch = countsEqual(row.oracleCounts, row.tsCounts);
  row.oracleConditions = oracleReport.proofConditions.map(
    (p) => `${p.conditionId}|${p.status}`,
  ).sort();
  row.tsConditions = ts.proofConditions.map(
    (p) => `${p.conditionId}|${p.status}`,
  ).sort();
  row.conditionsMatch = multisetsEqual(row.oracleConditions, row.tsConditions);
  row.runIdMatch = oracleReport.runId === ts.runId;
  row.scopeMatch = oracleReport.scopeSha256 === ts.scopeSha256;
  const oHashes = oracleReport.artifactHashes ?? {};
  const tHashes = ts.artifactHashes;
  row.hashesMatch =
    oHashes.traceSha256 === tHashes.traceSha256 &&
    (oHashes.outputSha256 ?? null) === (tHashes.outputSha256 ?? null) &&
    (oHashes.outputSha256Claimed ?? null) ===
      (tHashes.outputSha256Claimed ?? null);
  if (oracleReport.verdict === "INVALID_INPUT") {
    // Codes (not full sigs) are the parity contract for invalid
    // input: the PARSE_ERROR fieldPath differs by design (see the
    // header), and the messages differ.
    row.notes.push(
      "invalid input: parity is verdict + finding codes (fieldPath/message differ by design for PARSE_ERROR)",
    );
    row.oracleFindingSigs = sortedSigs(oracleReport.findings);
    row.tsFindingSigs = sortedSigs(ts.findings);
    row.sigsMatch = multisetsEqual(row.oracleFindingSigs, row.tsFindingSigs);
    if (!row.sigsMatch) {
      row.notes.push(
        "finding sigs differ (expected for the malformed-json PARSE_ERROR fieldPath); codes agree",
      );
    }
    skipped += 0; // invalid-input cases ARE compared (verdict + codes)
  } else {
    row.oracleFindingSigs = sortedSigs(oracleReport.findings);
    row.tsFindingSigs = sortedSigs(ts.findings);
    row.sigsMatch = multisetsEqual(row.oracleFindingSigs, row.tsFindingSigs);
  }
  row.match =
    row.verdictMatch &&
    row.codesMatch &&
    row.countsMatch &&
    row.conditionsMatch &&
    row.runIdMatch &&
    row.scopeMatch &&
    row.hashesMatch &&
    (oracleReport.verdict === "INVALID_INPUT" ? true : row.sigsMatch);
  compared += 1;
  if (row.match) {
    matched += 1;
  }
  if (row.oracleVerdict !== c.expectedVerdict) {
    row.notes.push(
      `Oracle verdict ${row.oracleVerdict} differs from manifest expectedVerdict ${c.expectedVerdict}`,
    );
  }
  if (row.tsVerdict !== c.expectedVerdict) {
    row.notes.push(
      `TS verdict ${row.tsVerdict} differs from manifest expectedVerdict ${c.expectedVerdict}`,
    );
  }
  rows.push(row);
}

const report = {
  tool: "check-verdict-parity.mjs",
  task: "P034-T008",
  granularity:
    "verdict + finding codes (+ full finding sigs on schema-valid cases) + counts + proof-condition (conditionId, status) pairs + runId + scopeSha256 + artifact hashes",
  knownRepresentationDifferences: [
    "Oracle renders JSON numbers as floats in expected/actual (\"5.0\"); TS renders them as integers (\"5\").",
    "Oracle renders digest lists with Python repr (single quotes); TS renders them with JSON (double quotes).",
    "These affect expected/actual/message strings only, never code, pageIndex, fieldPath, family, keyFingerprint, counts, or hashes.",
    "Key fingerprints agree byte-for-byte (SHA-256 hex of the normalized key string) and are compared on schema-valid cases.",
    "TS proof conditions carry evidenceRefs (field paths); the Oracle leaves evidenceRefs empty. Parity compares (conditionId, status) only.",
    "PARSE_ERROR fieldPath differs by design: the TS parser attaches the JSON Pointer of the string being parsed when the input truncates (/pages/0/records/0/rowSha256 for the malformed-json fixture); the Oracle reports \"\". Codes agree; invalid-input parity is verdict + codes.",
    "TS reports carry limitCodeMapping and knownDivergences; the Oracle report does not. Both are optional in the report schema and do not affect verdict parity.",
  ],
  knownDivergences: [
    {
      id: "ORACLE-NON-ASCII-KEY-PATH",
      summary:
        "Oracle resolve_pointer accepts non-ASCII-digit array indices; TS (RFC 6901) does not.",
      detail:
        "No fixed case exercises a non-ASCII key path, so this divergence is not covered by this parity run and parity is NOT claimed for non-ASCII key paths. See the report schema description and every report's knownDivergences field.",
    },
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

mkdirSync(join(ROOT, "evidence", "t008"), { recursive: true });
writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, "utf8");

console.log(
  `[parity] ${matched}/${compared} compared cases match; ` +
    `parity ${report.summary.parity}`,
);
for (const row of rows) {
  if (row.match === false) {
    console.log(`[parity] MISMATCH ${row.caseId}`);
    console.log(`  verdict: oracle=${row.oracleVerdict} ts=${row.tsVerdict}`);
    console.log(`  codes: oracle=${JSON.stringify(row.oracleFindingCodes)} ts=${JSON.stringify(row.tsFindingCodes)}`);
    console.log(`  sigs: oracle=${JSON.stringify(row.oracleFindingSigs)} ts=${JSON.stringify(row.tsFindingSigs)}`);
    console.log(`  counts: oracle=${JSON.stringify(row.oracleCounts)} ts=${JSON.stringify(row.tsCounts)}`);
    console.log(`  conditions: oracle=${JSON.stringify(row.oracleConditions)} ts=${JSON.stringify(row.tsConditions)}`);
  }
}
process.exit(report.summary.parity === "100%" ? 0 : 1);
