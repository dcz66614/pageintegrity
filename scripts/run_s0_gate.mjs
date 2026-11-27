#!/usr/bin/env node
/**
 * S0 gate runner (P034-T009).
 *
 * Runs BOTH engines over every S0 case and writes the raw evidence file
 * `evidence/s0/raw-results.jsonl`:
 *   - 29 fixed cases from fixtures/s0/fixed/manifest.json (12 fault
 *     Goldens, 1 CHAIN_NOT_CLOSED, 3 clean, 8 proof-gap, 5 invalid-input);
 *   - 1,000 generated cases from fixtures/s0/generator/manifest.json
 *     (seed 20261127: 800 fault + 200 clean);
 *   - 7 fail-closed variants built from the clean-3-records fixed case
 *     (the 6 variants of test_no_integrity_oracle_never_complete plus
 *     the MANUAL capture-mode variant), registered verbatim in
 *     S0_GATE_SPEC.json §failClosedVariants.
 *
 * For every case the TypeScript engine is `auditBundle` (in-process)
 * and the Oracle is the real Python Oracle CLI
 * (`python3 -m pageintegrity_oracle audit --trace … [--output …]
 * --no-generated-at`), run on the SAME trace/output bytes. No verdict
 * is hard-coded: both engines genuinely run on every case.
 *
 * Output bytes for generated cases follow the T003 serialization rule
 * (IMPLEMENTATION_PLAN §4.5 / scripts/generate_s0_cases.ts):
 * JSONL = canonicalizeJson(record) + "\n" per line; JSON_ARRAY =
 * exactly canonicalizeJson(records), no trailing newline. Trace bytes
 * are canonicalizeJson(trace). Fixed cases use the file bytes on disk.
 *
 * Determinism (§4.3): clean-3-records is audited 100 times with the
 * same generatedAt; all 100 reports must be byte-identical (and their
 * core-field SHA, computed with generatedAt removed, must agree).
 *
 * generatedAt: every TS report carries the gate run start time
 * (UTC ISO-8601) via options.generatedAt, so emitted reports satisfy
 * PROJECT_BOOK §9.4 literally (T008 review O1). Pass
 * --generated-at <ISO> to reproduce a run byte-for-byte.
 *
 * Usage: node scripts/run_s0_gate.mjs [--generated-at <ISO-8601>]
 * Exit 0 iff the raw-results file was written completely; non-zero on
 * any infrastructure failure (missing files, Oracle CLI crash, TS
 * exception). The gate verdict itself is decided by
 * scripts/verify_s0_independent.py, not by this runner.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalizeJson } from "../src/core/canonicalize.ts";
import { auditBundle } from "../src/core/report.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXED_MANIFEST = join(ROOT, "fixtures", "s0", "fixed", "manifest.json");
const GEN_MANIFEST = join(
  ROOT,
  "fixtures",
  "s0",
  "generator",
  "manifest.json",
);
const GATE_SPEC = join(ROOT, "S0_GATE_SPEC.json");
const ORACLE_DIR = join(ROOT, "oracle", "python");
const OUT_PATH = join(ROOT, "evidence", "s0", "raw-results.jsonl");

const args = process.argv.slice(2);
let generatedAt = new Date().toISOString();
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--generated-at" && args[i + 1]) {
    generatedAt = args[i + 1];
    i += 1;
  } else if (args[i] === "--help" || args[i] === "-h") {
    console.log(
      "Usage: node scripts/run_s0_gate.mjs [--generated-at <ISO-8601>]",
    );
    process.exit(0);
  } else {
    console.error(`run_s0_gate: unknown argument: ${args[i]}`);
    process.exit(2);
  }
}

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function sig(f) {
  return `${f.code}|${f.pageIndex}|${f.fieldPath}|${f.family}|${f.keyFingerprint}`;
}

function sortedSigs(findings) {
  return findings.map(sig).sort();
}

function sortedCodes(findings) {
  return findings.map((f) => f.code).sort();
}

function sortedConditions(conditions) {
  return conditions.map((p) => `${p.conditionId}|${p.status}`).sort();
}

function serializeOutput(output) {
  if (output === null || output === undefined) {
    return null;
  }
  if (output.format === "JSONL") {
    return Buffer.from(
      output.records.map((r) => `${canonicalizeJson(r)}\n`).join(""),
      "utf8",
    );
  }
  return Buffer.from(canonicalizeJson(output.records), "utf8");
}

const tmpDir = mkdtempSync(join(tmpdir(), "s0-gate-"));
let oracleRuns = 0;
let oracleTotalMs = 0;

function runOracle(traceBytes, outputBytes, tag) {
  const tracePath = join(tmpDir, `${tag}-trace.json`);
  writeFileSync(tracePath, traceBytes);
  const cliArgs = [
    "-m",
    "pageintegrity_oracle",
    "audit",
    "--trace",
    tracePath,
    "--no-generated-at",
  ];
  if (outputBytes !== null) {
    const outputPath = join(tmpDir, `${tag}-output`);
    writeFileSync(outputPath, outputBytes);
    cliArgs.push("--output", outputPath);
  }
  const started = Date.now();
  const res = spawnSync("python3", cliArgs, {
    cwd: ORACLE_DIR,
    encoding: "utf8",
  });
  const ms = Date.now() - started;
  oracleRuns += 1;
  oracleTotalMs += ms;
  if (res.status !== 0 && res.status !== 1 && res.status !== 2 && res.status !== 3) {
    throw new Error(
      `Oracle CLI failed for ${tag}: rc=${res.status} stderr=${(res.stderr ?? "").slice(0, 500)}`,
    );
  }
  let report;
  try {
    report = JSON.parse(res.stdout);
  } catch {
    throw new Error(
      `Oracle stdout is not JSON for ${tag} (rc=${res.status}): ${res.stdout.slice(0, 200)}`,
    );
  }
  return { report, rc: res.status, ms };
}

function auditCase({ set, caseId, labels, expectedVerdict, traceBytes, outputBytes, tag }) {
  const tsStarted = Date.now();
  const ts = auditBundle(traceBytes, outputBytes, { generatedAt });
  const tsMs = Date.now() - tsStarted;
  const oracle = runOracle(traceBytes, outputBytes, tag);
  const oReport = oracle.report;
  const verdictMatch = ts.verdict === oReport.verdict;
  const codesMatch =
    JSON.stringify(sortedCodes(ts.findings)) ===
    JSON.stringify(sortedCodes(oReport.findings));
  const sigsMatch =
    JSON.stringify(sortedSigs(ts.findings)) ===
    JSON.stringify(sortedSigs(oReport.findings));
  const countsKeys = [
    "pageCount",
    "pageRecordCount",
    "uniqueKeyCount",
    "duplicateKeyCount",
    "outputRecordCount",
    "expectedTotal",
  ];
  const countsMatch = countsKeys.every((k) => ts.counts[k] === oReport.counts[k]);
  const conditionsMatch =
    JSON.stringify(sortedConditions(ts.proofConditions)) ===
    JSON.stringify(sortedConditions(oReport.proofConditions));
  const isInvalid = ts.verdict === "INVALID_INPUT" || oReport.verdict === "INVALID_INPUT";
  const match =
    verdictMatch &&
    codesMatch &&
    countsMatch &&
    conditionsMatch &&
    (isInvalid ? true : sigsMatch);
  const notes = [];
  if (!verdictMatch) {
    notes.push(`verdict differs: TS ${ts.verdict} vs Oracle ${oReport.verdict}`);
  }
  if (!codesMatch) {
    notes.push(
      `finding codes differ: TS [${sortedCodes(ts.findings).join(",")}] vs Oracle [${sortedCodes(oReport.findings).join(",")}]`,
    );
  }
  if (!countsMatch) {
    notes.push(`counts differ: TS ${JSON.stringify(ts.counts)} vs Oracle ${JSON.stringify(oReport.counts)}`);
  }
  if (!conditionsMatch) {
    notes.push("proof conditions differ");
  }
  if (!isInvalid && !sigsMatch) {
    notes.push("finding signatures differ");
  }
  if (oReport.verdict !== expectedVerdict && expectedVerdict !== "NOT_COMPLETE") {
    notes.push(`Oracle verdict ${oReport.verdict} differs from expected ${expectedVerdict}`);
  }
  if (ts.verdict !== expectedVerdict && expectedVerdict !== "NOT_COMPLETE") {
    notes.push(`TS verdict ${ts.verdict} differs from expected ${expectedVerdict}`);
  }
  return {
    kind: "case",
    set,
    caseId,
    labels,
    expectedVerdict,
    tsVerdict: ts.verdict,
    oracleVerdict: oReport.verdict,
    tsFindingCodes: sortedCodes(ts.findings),
    oracleFindingCodes: sortedCodes(oReport.findings),
    tsFindingSigs: sortedSigs(ts.findings),
    oracleFindingSigs: sortedSigs(oReport.findings),
    tsCounts: ts.counts,
    oracleCounts: oReport.counts,
    tsConditions: sortedConditions(ts.proofConditions),
    oracleConditions: sortedConditions(oReport.proofConditions),
    traceSha256: sha256Hex(traceBytes),
    outputSha256: outputBytes === null ? null : sha256Hex(outputBytes),
    tsMs,
    oracleMs: oracle.ms,
    oracleRc: oracle.rc,
    match,
    notes,
  };
}

const rows = [];
const startedAt = Date.now();

// --- fixed cases -----------------------------------------------------------
const fixedManifest = JSON.parse(readFileSync(FIXED_MANIFEST, "utf8"));
for (const c of fixedManifest.cases) {
  const caseDir = join(ROOT, "fixtures", "s0", "fixed", c.id);
  const traceBytes = readFileSync(join(caseDir, "trace.json"));
  const outputBytes = existsSync(join(caseDir, "output.jsonl"))
    ? readFileSync(join(caseDir, "output.jsonl"))
    : existsSync(join(caseDir, "output.json"))
      ? readFileSync(join(caseDir, "output.json"))
      : null;
  rows.push(
    auditCase({
      set: "fixed",
      caseId: c.id,
      labels: c.labels ?? [],
      expectedVerdict: c.expectedVerdict,
      traceBytes,
      outputBytes,
      tag: `fixed-${c.id}`,
    }),
  );
}

// --- generated cases -------------------------------------------------------
const genManifest = JSON.parse(readFileSync(GEN_MANIFEST, "utf8"));
for (const entry of genManifest.cases) {
  const caseFile = join(ROOT, "fixtures", "s0", "generator", entry.file);
  const d = JSON.parse(readFileSync(caseFile, "utf8"));
  const traceBytes = Buffer.from(canonicalizeJson(d.trace), "utf8");
  const outputBytes = serializeOutput(d.output);
  rows.push(
    auditCase({
      set: "generated",
      caseId: d.caseId,
      labels: d.labels ?? [],
      expectedVerdict: d.expectedVerdict,
      traceBytes,
      outputBytes,
      tag: `gen-${d.caseId}`,
    }),
  );
}

// --- fail-closed variants (S0_GATE_SPEC.json §failClosedVariants) -----------
const cleanDir = join(ROOT, "fixtures", "s0", "fixed", "clean-3-records");
const cleanTrace = JSON.parse(readFileSync(join(cleanDir, "trace.json"), "utf8"));
const cleanOutputBytes = readFileSync(join(cleanDir, "output.jsonl"));
const variants = [
  {
    id: "fc-expected-total-value-null",
    mutate: (t) => {
      t.expectedTotal.value = null;
    },
  },
  {
    id: "fc-snapshot-id-null",
    mutate: (t) => {
      t.snapshot.id = null;
    },
  },
  {
    id: "fc-snapshot-kind-unknown",
    mutate: (t) => {
      t.snapshot.kind = "UNKNOWN";
    },
  },
  {
    id: "fc-key-path-null",
    mutate: (t) => {
      t.key.path = null;
    },
  },
  {
    id: "fc-key-unique-false",
    mutate: (t) => {
      t.key.uniqueWithinSnapshot = false;
    },
  },
  {
    id: "fc-page-not-captured",
    mutate: (t) => {
      t.pages[0].recordsCaptured = false;
      t.pages[0].pageSha256 = null;
    },
  },
  {
    id: "fc-capture-manual",
    mutate: (t) => {
      t.capture.mode = "MANUAL";
    },
  },
];
for (const variant of variants) {
  const copy = JSON.parse(JSON.stringify(cleanTrace));
  variant.mutate(copy);
  const traceBytes = Buffer.from(JSON.stringify(copy), "utf8");
  rows.push(
    auditCase({
      set: "fail-closed",
      caseId: variant.id,
      labels: ["fail-closed"],
      expectedVerdict: "NOT_COMPLETE",
      traceBytes,
      outputBytes: cleanOutputBytes,
      tag: variant.id,
    }),
  );
}

// --- determinism: 100 repeated runs of the same input (§4.3) ---------------
const cleanTraceBytes = readFileSync(join(cleanDir, "trace.json"));
const coreHashes = new Set();
let firstReportBytes = null;
for (let i = 0; i < 100; i += 1) {
  const report = auditBundle(cleanTraceBytes, cleanOutputBytes, { generatedAt });
  const core = { ...report };
  delete core.generatedAt;
  coreHashes.add(sha256Hex(Buffer.from(JSON.stringify(core), "utf8")));
  const bytes = Buffer.from(JSON.stringify(report), "utf8");
  if (firstReportBytes === null) {
    firstReportBytes = bytes;
  } else if (!bytes.equals(firstReportBytes)) {
    throw new Error(`determinism failure: report bytes differ on repeat ${i}`);
  }
}
const determinism = {
  runs: 100,
  identicalReportBytes: true,
  distinctCoreHashes: coreHashes.size,
  coreSha256: [...coreHashes][0],
};

// --- write raw results -----------------------------------------------------
const gateSpecSha256 = sha256Hex(readFileSync(GATE_SPEC));
const gitRev = spawnSync("git", ["rev-parse", "HEAD"], {
  cwd: ROOT,
  encoding: "utf8",
});
const nodeVersion = process.version;
const pyVersion = spawnSync("python3", ["--version"], { encoding: "utf8" }).stdout.trim();
const meta = {
  kind: "s0-meta",
  gate: "S0",
  gateSpec: "S0_GATE_SPEC.json",
  gateSpecSha256,
  seed: 20261127,
  generatedAt,
  gitCommit: gitRev.status === 0 ? gitRev.stdout.trim() : null,
  nodeVersion,
  pythonVersion: pyVersion,
  tool: "scripts/run_s0_gate.mjs",
  oracle: "python3 -m pageintegrity_oracle audit --no-generated-at",
  tsEngine: "src/core/report.ts auditBundle",
  counts: {
    fixed: fixedManifest.cases.length,
    generated: genManifest.cases.length,
    failClosed: variants.length,
    total: rows.length,
  },
  determinism,
  oracleRuns,
  oracleTotalMs,
  durationMs: Date.now() - startedAt,
};
mkdirSync(dirname(OUT_PATH), { recursive: true });
const lines = [JSON.stringify(meta), ...rows.map((r) => JSON.stringify(r))];
writeFileSync(OUT_PATH, `${lines.join("\n")}\n`, "utf8");
rmSync(tmpDir, { recursive: true, force: true });

const mismatches = rows.filter((r) => !r.match).length;
console.log(`[run_s0_gate] rows=${rows.length} (fixed ${meta.counts.fixed}, generated ${meta.counts.generated}, fail-closed ${meta.counts.failClosed})`);
console.log(`[run_s0_gate] parity mismatches=${mismatches}`);
console.log(`[run_s0_gate] determinism: ${determinism.runs} runs, distinct core hashes=${determinism.distinctCoreHashes}`);
console.log(`[run_s0_gate] wrote ${OUT_PATH}`);
