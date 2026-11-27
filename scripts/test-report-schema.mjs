#!/usr/bin/env node
/**
 * Report-schema test for pageintegrity.report/v1 (P034-T008 acceptance:
 * pnpm test:report-schema).
 *
 * Checks:
 *   1. The schema compiles under JSON Schema Draft 2020-12 (Ajv
 *      validates it against the meta-schema on compile).
 *   2. Every TypeScript report built by `auditBundle` for the 27 fixed
 *      cases validates against the schema.
 *   3. Every Oracle report for the same 27 cases ALSO validates
 *      against the schema — the schema is the shared report format,
 *      not a TS-only shape. (`limitCodeMapping` and `knownDivergences`
 *      are optional in the schema: the Oracle does not emit them.)
 *   4. TS and Oracle verdicts agree on every case.
 *   5. A report built with an explicit `generatedAt` validates.
 *   6. Every TS report carries `limitCodeMapping` with the literal
 *      code INPUT_LIMIT_EXCEEDED and the three specific codes, and
 *      carries `knownDivergences` (T007 review O1).
 *
 * Writes a log to evidence/t008/report-schema-check.json and exits 0
 * only if every check passes.
 */
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { auditBundle } from "../src/core/report.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCHEMA_PATH = join(
  ROOT,
  "specs",
  "pageintegrity.report.v1.schema.json",
);
const MANIFEST = join(ROOT, "fixtures", "s0", "fixed", "manifest.json");
const ORACLE_DIR = join(ROOT, "oracle", "python");
const REPORT_PATH = join(ROOT, "evidence", "t008", "report-schema-check.json");

const schema = JSON.parse(readFileSync(SCHEMA_PATH, "utf8"));
const ajv = new Ajv2020({ strict: true, strictTuples: false, allErrors: true });
addFormats(ajv);
const validate = ajv.compile(schema);

const manifest = JSON.parse(readFileSync(MANIFEST, "utf8"));
const rows = [];
let failures = 0;

function checkReport(caseId, label, report) {
  const ok = validate(report);
  const errors = ok
    ? []
    : (validate.errors ?? []).map(
        (e) => `${e.instancePath} ${e.keyword}: ${e.message ?? ""}`,
      );
  return { ok, errors };
}

for (const c of manifest.cases) {
  const caseDir = join(ROOT, "fixtures", "s0", "fixed", c.id);
  const tracePath = join(caseDir, "trace.json");
  const outputPath = existsSync(join(caseDir, "output.jsonl"))
    ? join(caseDir, "output.jsonl")
    : existsSync(join(caseDir, "output.json"))
      ? join(caseDir, "output.json")
      : null;
  const traceBytes = readFileSync(tracePath);
  const outputBytes = outputPath !== null ? readFileSync(outputPath) : null;
  const tsReport = auditBundle(traceBytes, outputBytes);
  const tsCheck = checkReport(c.id, "ts", tsReport);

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
  let oracleReport = null;
  let oracleCheck;
  if (oracle.status === 0 || oracle.status === 1 || oracle.status === 2 || oracle.status === 3) {
    try {
      oracleReport = JSON.parse(oracle.stdout);
      oracleCheck = checkReport(c.id, "oracle", oracleReport);
    } catch {
      oracleCheck = { ok: false, errors: [`Oracle stdout is not JSON: ${oracle.stdout.slice(0, 200)}`] };
    }
  } else {
    oracleCheck = { ok: false, errors: [`Oracle CLI failed rc=${oracle.status}: ${oracle.error ?? oracle.stderr}`] };
  }

  const verdictAgree =
    oracleReport !== null && oracleReport.verdict === tsReport.verdict;
  const mappingOk =
    tsReport.limitCodeMapping !== undefined &&
    tsReport.limitCodeMapping.literal === "INPUT_LIMIT_EXCEEDED" &&
    tsReport.limitCodeMapping.specific !== undefined &&
    typeof tsReport.limitCodeMapping.specific.OUTPUT_TOO_LARGE === "string" &&
    typeof tsReport.limitCodeMapping.specific.RECORD_TOO_LARGE === "string" &&
    typeof tsReport.limitCodeMapping.specific.TOTAL_RECORDS_EXCEEDED === "string";
  const divergencesOk =
    Array.isArray(tsReport.knownDivergences) &&
    tsReport.knownDivergences.some((d) => d.id === "ORACLE-NON-ASCII-KEY-PATH");
  const row = {
    caseId: c.id,
    tsValid: tsCheck.ok,
    tsErrors: tsCheck.errors,
    oracleValid: oracleCheck.ok,
    oracleErrors: oracleCheck.errors,
    verdictAgree,
    tsVerdict: tsReport.verdict,
    oracleVerdict: oracleReport === null ? null : oracleReport.verdict,
    mappingOk,
    divergencesOk,
  };
  row.pass =
    row.tsValid && row.oracleValid && row.verdictAgree && row.mappingOk && row.divergencesOk;
  if (!row.pass) {
    failures += 1;
  }
  rows.push(row);
}

// A report built with an explicit generatedAt must validate.
const firstCase = manifest.cases[0];
const firstTrace = readFileSync(
  join(ROOT, "fixtures", "s0", "fixed", firstCase.id, "trace.json"),
);
const generatedAtReport = auditBundle(firstTrace, null, {
  generatedAt: "2026-11-27T00:00:00Z",
});
const generatedAtCheck = checkReport("generatedAt", "ts", generatedAtReport);
const generatedAtRow = {
  caseId: "generatedAt-synthetic",
  tsValid: generatedAtCheck.ok,
  tsErrors: generatedAtCheck.errors,
  oracleValid: null,
  oracleErrors: [],
  verdictAgree: null,
  tsVerdict: generatedAtReport.verdict,
  oracleVerdict: null,
  mappingOk: null,
  divergencesOk: null,
  pass: generatedAtCheck.ok && generatedAtReport.generatedAt === "2026-11-27T00:00:00Z",
};
if (!generatedAtRow.pass) {
  failures += 1;
}
rows.push(generatedAtRow);

const result = {
  tool: "test-report-schema.mjs",
  task: "P034-T008",
  schema: "pageintegrity.report/v1",
  summary: {
    totalCases: rows.length,
    failures,
    result: failures === 0 ? "PASS" : "FAIL",
  },
  cases: rows,
};

mkdirSync(join(ROOT, "evidence", "t008"), { recursive: true });
writeFileSync(REPORT_PATH, `${JSON.stringify(result, null, 2)}\n`, "utf8");

console.log(
  `[test:report-schema] ${rows.length - failures}/${rows.length} checks pass; RESULT: ${result.summary.result}`,
);
for (const row of rows) {
  if (!row.pass) {
    console.log(`[test:report-schema] FAIL ${row.caseId}`);
    console.log(`  tsValid=${row.tsValid} ${JSON.stringify(row.tsErrors)}`);
    console.log(`  oracleValid=${row.oracleValid} ${JSON.stringify(row.oracleErrors)}`);
    console.log(`  verdictAgree=${row.verdictAgree} ts=${row.tsVerdict} oracle=${row.oracleVerdict}`);
  }
}
process.exit(failures === 0 ? 0 : 1);
