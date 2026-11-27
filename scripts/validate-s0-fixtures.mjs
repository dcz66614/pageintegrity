#!/usr/bin/env node
/**
 * pnpm fixtures:validate — P034-T003 acceptance: S0 fixture validation.
 *
 * Checks, for fixtures/s0/fixed/ and fixtures/s0/generator/:
 * 1. Manifest integrity: every listed file exists with the listed SHA-256;
 *    no extra/missing case directories or files.
 * 2. Trace validity: every fault/clean/proof-gap trace passes
 *    validateTraceText; every invalid-input trace fails with the documented
 *    error code.
 * 3. Output consistency: trace.output.sha256 / recordCount describe the
 *    exact output file bytes / record count (when non-null).
 * 4. Fault presence: each fixed fault case really exhibits its labelled
 *    family (F01–F12, structural checks over trace + output); each clean
 *    and proof-gap case exhibits NONE of the 12 families; each generated
 *    fault case exhibits its labelled family and each generated clean
 *    control exhibits none.
 * 5. Counts: fixed covers 12/12 families; generated is 1,000 cases
 *    (800 fault + 200 clean) at the fixed seed.
 *
 * Fault-presence checks are structural, not verdicts: the three-state
 * engine (T008) does not exist yet. A check returning true means the
 * input contains the observable fault the family names; the manifest's
 * expectedVerdict is the PROJECT_BOOK §4.2 / §12 reading of that fault.
 *
 * Exit code 0 iff every check passes. Prints a per-group summary.
 */
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalizeJson } from "../src/core/canonicalize.ts";
import { rowSha256, sha256Hex } from "../src/core/hash.ts";
import { validateTraceText } from "../src/contract/validator.ts";
import { serializeOutput } from "./generate_s0_cases.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXED_DIR = join(ROOT, "fixtures", "s0", "fixed");
const GENERATED_DIR = join(ROOT, "fixtures", "s0", "generator");
const EXPECTED_SEED = 20261127;
const EXPECTED_GENERATED_COUNT = 1000;
const EXPECTED_FAULT_COUNT = 800;

const FAILURES = [];
function fail(message) {
  FAILURES.push(message);
  console.error(`[fixtures:validate] FAIL: ${message}`);
}

function cursorKey(cursor) {
  if (cursor === null || cursor === undefined) {
    return null;
  }
  return JSON.stringify([cursor.encoding, cursor.value]);
}

/** Trace key of an output record, normalized per the trace key spec. */
function outputKey(record, trace) {
  const field = (trace.key.path ?? "/id").slice(1);
  const raw = record[field];
  if (raw === undefined) {
    throw new Error(`output record has no field ${String(trace.key.path)}`);
  }
  return trace.key.encoding === "SHA256"
    ? sha256Hex(String(raw))
    : String(raw);
}

/** Multiset of keys -> counts, for trace pages and for output records. */
function traceKeyMultiset(trace) {
  const counts = new Map();
  for (const page of trace.pages) {
    for (const rec of page.records) {
      counts.set(rec.key, (counts.get(rec.key) ?? 0) + 1);
    }
  }
  return counts;
}

function outputKeyMultiset(records, trace) {
  const counts = new Map();
  for (const rec of records) {
    const key = outputKey(rec, trace);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/** key -> set of rowSha256, for trace pages and for output records. */
function traceKeyDigests(trace) {
  const digests = new Map();
  for (const page of trace.pages) {
    for (const rec of page.records) {
      if (!digests.has(rec.key)) {
        digests.set(rec.key, new Set());
      }
      digests.get(rec.key).add(rec.rowSha256);
    }
  }
  return digests;
}

function outputKeyDigests(records, trace) {
  const digests = new Map();
  for (const rec of records) {
    const key = outputKey(rec, trace);
    if (!digests.has(key)) {
      digests.set(key, new Set());
    }
    digests.get(key).add(rowSha256(rec));
  }
  return digests;
}

/** Fault-presence checks. Each returns true iff the fault is observable. */
const FAULT_CHECKS = {
  F01(trace) {
    return trace.pages.some((page) => {
      const seen = new Set();
      for (const rec of page.records) {
        if (seen.has(rec.key)) {
          return true;
        }
        seen.add(rec.key);
      }
      return false;
    });
  },
  F02(trace) {
    const pagesByKey = new Map();
    trace.pages.forEach((page, i) => {
      for (const rec of page.records) {
        if (!pagesByKey.has(rec.key)) {
          pagesByKey.set(rec.key, new Set());
        }
        pagesByKey.get(rec.key).add(i);
      }
    });
    return [...pagesByKey.values()].some((pages) => pages.size > 1);
  },
  F03(trace, outputRecords) {
    if (outputRecords === null) {
      return false;
    }
    const pageCount = trace.pages.reduce((n, p) => n + p.records.length, 0);
    const unique = traceKeyMultiset(trace).size;
    return (
      pageCount > unique &&
      unique === trace.expectedTotal.value &&
      outputRecords.length === unique
    );
  },
  F04(trace) {
    const seen = new Set();
    for (const page of trace.pages) {
      const key = cursorKey(page.returnCursor);
      if (key === null) {
        continue;
      }
      if (seen.has(key)) {
        return true;
      }
      seen.add(key);
    }
    return false;
  },
  F05(trace) {
    for (let i = 0; i < trace.pages.length - 1; i += 1) {
      if (
        cursorKey(trace.pages[i].returnCursor) !==
        cursorKey(trace.pages[i + 1].requestCursor)
      ) {
        return true;
      }
    }
    return false;
  },
  F06(trace) {
    for (let i = 0; i < trace.pages.length; i += 1) {
      for (let j = i + 1; j < trace.pages.length; j += 1) {
        const a = trace.pages[i];
        const b = trace.pages[j];
        if (
          a.pageSha256 !== null &&
          a.pageSha256 === b.pageSha256 &&
          canonicalizeJson(a.records) === canonicalizeJson(b.records)
        ) {
          return true;
        }
      }
    }
    return false;
  },
  F07(trace) {
    return trace.pages.some((page, i) => page.index !== i);
  },
  F08(trace) {
    return trace.pages
      .slice(0, -1)
      .some((page) => page.hasMore === false);
  },
  F09(trace) {
    return trace.pages.some(
      (page) => page.hasMore === true && page.returnCursor === null,
    );
  },
  F10(trace, outputRecords) {
    if (outputRecords === null) {
      return false;
    }
    const pages = traceKeyMultiset(trace);
    const output = outputKeyMultiset(outputRecords, trace);
    for (const [key, count] of pages) {
      if ((output.get(key) ?? 0) < count) {
        return true;
      }
    }
    return false;
  },
  F11(trace, outputRecords) {
    if (outputRecords === null) {
      return false;
    }
    const pages = traceKeyMultiset(trace);
    const output = outputKeyMultiset(outputRecords, trace);
    for (const [key, count] of output) {
      if ((pages.get(key) ?? 0) < count) {
        return true;
      }
    }
    return false;
  },
  F12(trace, outputRecords) {
    if (outputRecords === null) {
      return false;
    }
    const pages = traceKeyDigests(trace);
    const output = outputKeyDigests(outputRecords, trace);
    for (const [key, digests] of pages) {
      const out = output.get(key);
      if (out === undefined) {
        continue;
      }
      for (const digest of digests) {
        if (!out.has(digest)) {
          return true;
        }
      }
    }
    return false;
  },
};

const ALL_FAMILIES = Object.keys(FAULT_CHECKS);

/** Parse an output file's records (JSONL or JSON_ARRAY). */
function parseOutputRecords(text, format) {
  if (format === "JSONL") {
    const lines = text === "" ? [] : text.split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") {
      lines.pop();
    }
    return lines.map((line) => {
      const value = JSON.parse(line);
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("JSONL line is not a JSON object");
      }
      return value;
    });
  }
  const value = JSON.parse(text);
  if (!Array.isArray(value)) {
    throw new Error("JSON_ARRAY top level is not an array");
  }
  for (const member of value) {
    if (member === null || typeof member !== "object" || Array.isArray(member)) {
      throw new Error("JSON_ARRAY member is not a JSON object");
    }
  }
  return value;
}

/** Check one case's output metadata against the actual output bytes. */
function checkOutputMeta(caseId, trace, outputText) {
  if (outputText === null) {
    if (
      trace.output.path !== null ||
      trace.output.sha256 !== null ||
      trace.output.recordCount !== null
    ) {
      fail(`${caseId}: output metadata present but no output file`);
    }
    return null;
  }
  if (trace.output.sha256 !== sha256Hex(outputText)) {
    fail(`${caseId}: output.sha256 does not match output file bytes`);
  }
  let records;
  try {
    records = parseOutputRecords(outputText, trace.output.format);
  } catch (error) {
    fail(`${caseId}: output file does not parse as ${trace.output.format}: ${error.message}`);
    return null;
  }
  if (trace.output.recordCount !== records.length) {
    fail(
      `${caseId}: output.recordCount ${trace.output.recordCount} != actual ${records.length}`,
    );
  }
  return records;
}

/** Run the fault-presence suite for one case; returns the firing families. */
function firingFamilies(trace, outputRecords) {
  return ALL_FAMILIES.filter((family) =>
    FAULT_CHECKS[family](trace, outputRecords),
  );
}

function checkTraceValidity(caseId, traceText, expected) {
  const result = validateTraceText(traceText);
  if (expected === "INVALID_INPUT") {
    if (result.valid) {
      fail(`${caseId}: expected INVALID_INPUT, trace validated as valid`);
      return null;
    }
    return result;
  }
  if (!result.valid) {
    fail(
      `${caseId}: expected valid trace, got ${result.errors.map((e) => `${e.code}@${e.fieldPath}`).join(",")}`,
    );
    return null;
  }
  return result;
}

function listDirs(dir) {
  return readdirSync(dir).filter((name) =>
    statSync(join(dir, name)).isDirectory(),
  );
}

function validateFixed() {
  let checked = 0;
  const manifest = JSON.parse(
    readFileSync(join(FIXED_DIR, "manifest.json"), "utf8"),
  );
  const caseDirs = listDirs(FIXED_DIR);
  const manifestIds = manifest.cases.map((c) => c.id);
  for (const id of manifestIds) {
    if (!caseDirs.includes(id)) {
      fail(`fixed: manifest case ${id} has no directory`);
    }
  }
  for (const dir of caseDirs) {
    if (!manifestIds.includes(dir)) {
      fail(`fixed: directory ${dir} is not in the manifest`);
    }
  }
  const familiesSeen = new Set();
  for (const entry of manifest.cases) {
    checked += 1;
    const caseDir = join(FIXED_DIR, entry.id);
    if (!existsSync(caseDir)) {
      continue;
    }
    // Manifest file hashes.
    const onDisk = readdirSync(caseDir).sort();
    const listed = Object.keys(entry.files).sort();
    if (JSON.stringify(onDisk) !== JSON.stringify(listed)) {
      fail(
        `fixed/${entry.id}: files on disk [${onDisk}] != manifest [${listed}]`,
      );
    }
    for (const [name, sha] of Object.entries(entry.files)) {
      const text = readFileSync(join(caseDir, name), "utf8");
      if (sha256Hex(text) !== sha) {
        fail(`fixed/${entry.id}: ${name} sha256 mismatch with manifest`);
      }
    }
    // Trace validity.
    const traceText = readFileSync(join(caseDir, "trace.json"), "utf8");
    const result = checkTraceValidity(
      `fixed/${entry.id}`,
      traceText,
      entry.expectedVerdict,
    );
    if (entry.kind === "invalid-input") {
      if (result !== null && entry.expectedCode !== null) {
        if (!result.errors.some((e) => e.code === entry.expectedCode)) {
          fail(
            `fixed/${entry.id}: expected error ${entry.expectedCode}, got ${result.errors.map((e) => e.code).join(",")}`,
          );
        }
      }
      // When the trace text still parses, its output metadata must still
      // describe the output file (raw-text cases skip this: unparseable).
      let trace = null;
      try {
        trace = JSON.parse(traceText);
      } catch {
        // Unparseable trace: skip the output-metadata check.
      }
      if (trace !== null) {
        const outputName = Object.keys(entry.files).find(
          (n) => n !== "trace.json",
        );
        const outputText =
          outputName === undefined
            ? null
            : readFileSync(join(caseDir, outputName), "utf8");
        checkOutputMeta(`fixed/${entry.id}`, trace, outputText);
      }
      continue;
    }
    if (result === null) {
      continue;
    }
    if (entry.faultFamily !== null) {
      familiesSeen.add(entry.faultFamily);
    }
    // Output metadata + fault presence.
    const outputName = Object.keys(entry.files).find((n) => n !== "trace.json");
    const outputText =
      outputName === undefined
        ? null
        : readFileSync(join(caseDir, outputName), "utf8");
    const trace = JSON.parse(traceText);
    const outputRecords = checkOutputMeta(
      `fixed/${entry.id}`,
      trace,
      outputText,
    );
    if (outputText !== null && outputRecords === null) {
      continue;
    }
    const firing = firingFamilies(trace, outputRecords);
    if (entry.kind === "fault") {
      if (!firing.includes(entry.faultFamily)) {
        fail(
          `fixed/${entry.id}: labelled fault ${entry.faultFamily} not observable (firing: [${firing}])`,
        );
      }
    } else {
      // clean / proof-gap: no counter-evidence family may fire.
      if (firing.length > 0) {
        fail(
          `fixed/${entry.id}: ${entry.kind} case exhibits fault families [${firing}]`,
        );
      }
    }
  }
  for (const family of ALL_FAMILIES) {
    if (!familiesSeen.has(family)) {
      fail(`fixed: fault family ${family} has no fixed case`);
    }
  }
  console.log(`[fixtures:validate] fixed: ${checked} cases checked`);
  return checked;
}

function validateGenerated() {
  let checked = 0;
  const manifest = JSON.parse(
    readFileSync(join(GENERATED_DIR, "manifest.json"), "utf8"),
  );
  if (manifest.seed !== EXPECTED_SEED) {
    fail(`generated: manifest seed ${manifest.seed} != ${EXPECTED_SEED}`);
  }
  if (manifest.count !== EXPECTED_GENERATED_COUNT) {
    fail(`generated: manifest count ${manifest.count} != ${EXPECTED_GENERATED_COUNT}`);
  }
  if (manifest.faultCount !== EXPECTED_FAULT_COUNT) {
    fail(
      `generated: manifest faultCount ${manifest.faultCount} != ${EXPECTED_FAULT_COUNT}`,
    );
  }
  const casesDir = join(GENERATED_DIR, "cases");
  const onDisk = readdirSync(casesDir).sort();
  const listed = manifest.cases.map((c) => c.file.split("/").pop()).sort();
  if (JSON.stringify(onDisk) !== JSON.stringify(listed)) {
    fail("generated: files on disk != manifest file list");
  }
  const familyCounts = {};
  for (const entry of manifest.cases) {
    checked += 1;
    const text = readFileSync(join(GENERATED_DIR, entry.file), "utf8");
    if (sha256Hex(text) !== entry.sha256) {
      fail(`generated/${entry.id}: sha256 mismatch with manifest`);
      continue;
    }
    let bundle;
    try {
      bundle = JSON.parse(text);
    } catch {
      fail(`generated/${entry.id}: case file is not valid JSON`);
      continue;
    }
    if (bundle.caseId !== entry.id || bundle.seed !== EXPECTED_SEED) {
      fail(`generated/${entry.id}: caseId/seed mismatch in file content`);
    }
    if (JSON.stringify(bundle.labels) !== JSON.stringify(entry.labels)) {
      fail(`generated/${entry.id}: labels in file != manifest`);
    }
    const traceText = JSON.stringify(bundle.trace);
    const result = checkTraceValidity(
      `generated/${entry.id}`,
      traceText,
      entry.expectedVerdict,
    );
    if (result === null) {
      continue;
    }
    // Output metadata: recompute the file bytes from the bundle records.
    const outputText = serializeOutput(
      bundle.output.records,
      bundle.output.format,
    );
    const outputRecords = checkOutputMeta(
      `generated/${entry.id}`,
      bundle.trace,
      outputText,
    );
    if (outputRecords === null) {
      continue;
    }
    const firing = firingFamilies(bundle.trace, outputRecords);
    if (entry.labels.length > 0) {
      for (const label of entry.labels) {
        familyCounts[label] = (familyCounts[label] ?? 0) + 1;
        if (!firing.includes(label)) {
          fail(
            `generated/${entry.id}: labelled fault ${label} not observable (firing: [${firing}])`,
          );
        }
      }
    } else if (firing.length > 0) {
      fail(
        `generated/${entry.id}: clean control exhibits fault families [${firing}]`,
      );
    }
  }
  for (const family of ALL_FAMILIES) {
    if ((familyCounts[family] ?? 0) === 0) {
      fail(`generated: fault family ${family} has no generated case`);
    }
  }
  console.log(
    `[fixtures:validate] generated: ${checked} cases checked ` +
      `(families: ${Object.entries(familyCounts).map(([f, n]) => `${f}:${n}`).join(" ")})`,
  );
  return checked;
}

const fixedCount = validateFixed();
const generatedCount = validateGenerated();
if (FAILURES.length > 0) {
  console.error(
    `[fixtures:validate] FAILED — ${FAILURES.length} failure(s), ` +
      `${fixedCount + generatedCount} cases checked`,
  );
  process.exit(1);
}
console.log(
  `[fixtures:validate] PASSED — ${fixedCount + generatedCount} cases, 0 failures`,
);
