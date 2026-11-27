#!/usr/bin/env node
/**
 * P034-T003 — Synthetic S0 fixtures: 12 fault families + clean + proof-gap
 * + INVALID_INPUT cases (fixed) and 1,000 fixed-seed generated cases.
 *
 * Usage:
 *   node scripts/generate_s0_cases.ts --fixed --out fixtures/s0/fixed
 *   node scripts/generate_s0_cases.ts --generated --seed 20261127 --count 1000 --out fixtures/s0/generator
 *   pnpm fixtures:generate   (both of the above, committed layout)
 *
 * Layout written:
 *   <out>/fixed:  <case-id>/trace.json + output.jsonl|output.json, manifest.json
 *   <out>/generator: cases/case-0000.json ... case-0999.json, manifest.json
 *   (a generated case file is one self-contained bundle:
 *    {caseId, seed, index, labels, expectedVerdict, trace, output:{format, records}})
 *
 * Determinism rules (PROJECT_BOOK §4.3, IMPLEMENTATION_PLAN §4.3):
 * - Fixed seed 20261127. All randomness flows through mulberry32, seeded
 *   per case as (seed ^ (index * 0x9E3779B9)); no Date, no Math.random, no
 *   clock, no environment input. Same seed + count => byte-identical files.
 * - No real files, no network, no real API data. Every record, id, name and
 *   timestamp is synthetic and fixed in this script.
 * - Digests are real: rowSha256/pageSha256/output.sha256 are computed with
 *   the T002 modules (src/core/hash.ts, RFC 8785 JCS), never placeholders.
 *   All digests are lowercase-only 64-hex; comparison is exact string
 *   equality (TRACE_CONTRACT §8.1).
 *
 * Serialization rules (so a byte comparison is meaningful):
 * - trace.json: JSON.stringify(trace, null, 2) + "\n", fixed key order.
 * - output JSONL: one line per record, each line canonicalizeJson(record),
 *   each line terminated by "\n" (including the last).
 * - output JSON_ARRAY: exactly canonicalizeJson(records), no trailing newline.
 * - output.sha256 / recordCount in the trace always describe the exact
 *   bytes / record count of the output file written next to the trace.
 * - Manifests list every file with its SHA-256; they contain no timestamps.
 *
 * Conventions used by the fixtures:
 * - Scope fingerprint S = sha256Hex("pageintegrity-s0-scope"), shared by
 *   scope.sha256 / snapshot.scopeSha256 / expectedTotal.scopeSha256 in every
 *   COMPLETE-eligible case (decision 10: omitting scope.sha256 is itself a
 *   proof gap, covered by proof-gap-scope-omitted).
 * - Fixed cases use "offset:N" PLAIN cursors (N = cumulative record count,
 *   PROJECT_BOOK §0.3 style); generated cases use opaque "page:N" cursors.
 * - clean-sha256-keys: trace keys are sha256Hex(uuid) and cursors are
 *   SHA256 digests; the output records carry the raw uuid values, so the
 *   T007 audit normalizes them the same way.
 * - Fault families are semantic (page chain / key multiset / output
 *   multiset), never schema violations: every fault/clean/proof-gap case
 *   passes validateTraceText. Only the dedicated invalid-input cases fail
 *   validation, with the documented error code. The generator asserts this
 *   for every case it writes and exits non-zero on any violation.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { canonicalizeJson } from "../src/core/canonicalize.ts";
import { pageSha256, rowSha256, sha256Hex } from "../src/core/hash.ts";
import { validateTraceText } from "../src/contract/validator.ts";

const FIXED_SEED = 20261127;
const GENERATED_COUNT = 1000;
const FAULT_CASE_COUNT = 800;

const SCOPE_SHA256 = sha256Hex("pageintegrity-s0-scope");
const SNAPSHOT_ID = "snapshot-2026-11-27-s0";
const RUN_STARTED_AT = "2026-11-27T00:00:00Z";
const RUN_FINISHED_AT = "2026-11-27T00:00:02Z";

const FAULT_FAMILIES = [
  "F01",
  "F02",
  "F03",
  "F04",
  "F05",
  "F06",
  "F07",
  "F08",
  "F09",
  "F10",
  "F11",
  "F12",
] as const;
type FaultFamily = (typeof FAULT_FAMILIES)[number];

const RECORD_NAMES = [
  "alpha",
  "beta",
  "gamma",
  "delta",
  "epsilon",
  "zeta",
  "eta",
  "theta",
] as const;

/** Deterministic PRNG (mulberry32). All randomness in this script flows here. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Per-case PRNG: a case's random stream depends only on (seed, index). */
function caseRng(seed: number, index: number): () => number {
  return mulberry32((seed ^ Math.imul(index + 1, 0x9e3779b9)) >>> 0);
}

type CursorEncoding = "PLAIN" | "SHA256";
interface CursorSpec {
  encoding: CursorEncoding;
  value: string;
}
type FullRecord = Record<string, string | number>;

interface PageSpec {
  index: number;
  records: FullRecord[];
  requestCursor: CursorSpec | null;
  returnCursor: CursorSpec | null;
  hasMore: boolean;
  recordsCaptured: boolean;
}

interface TraceSpec {
  runId: string;
  sourceKind: "N8N" | "DLT" | "GENERIC";
  captureMode: "INSTRUMENTED" | "MANUAL";
  /** undefined => the scope.sha256 key is omitted entirely (decision 10). */
  scopeSha256: string | undefined;
  snapshotKind: "SOURCE_SNAPSHOT" | "IMMUTABLE_EXPORT" | "UNKNOWN";
  snapshotId: string | null;
  snapshotCapturedAt: string | null;
  snapshotScopeSha256: string | null;
  keyPath: string | null;
  keyType: "STRING" | "INTEGER" | "UUID" | null;
  keyEncoding: "PLAIN" | "SHA256" | null;
  uniqueWithinSnapshot: boolean;
  uniquenessBasis:
    | "SOURCE_CONSTRAINT"
    | "SOURCE_CONTRACT"
    | "USER_ASSERTED"
    | "UNKNOWN";
  /** undefined => computed as the total page record count at finalize time. */
  expectedValue: number | null | undefined;
  expectedBasis: "SOURCE_COUNT" | "USER_ASSERTED" | "UNKNOWN";
  expectedSnapshotId: string | null;
  expectedScopeSha256: string | null;
  pages: PageSpec[];
  outputPath: string | null;
  outputFormat: "JSONL" | "JSON_ARRAY";
}

function plainCursor(value: string): CursorSpec {
  return { encoding: "PLAIN", value };
}

function shaCursor(value: string): CursorSpec {
  return { encoding: "SHA256", value: sha256Hex(value) };
}

/** Full record with the fixed S0 field shape {id, name, value}. */
function record(id: string, name: string, value: number): FullRecord {
  return { id, name, value };
}

/** Key of a full record as it appears in the trace, per key spec (§0.2). */
function traceKey(
  rec: FullRecord,
  spec: TraceSpec,
): string {
  const field = (spec.keyPath ?? "/id").slice(1);
  const raw = rec[field];
  if (raw === undefined) {
    throw new Error(`record has no field ${String(spec.keyPath)}: ${JSON.stringify(rec)}`);
  }
  return spec.keyEncoding === "SHA256" ? sha256Hex(String(raw)) : String(raw);
}

/** Serialize the output file bytes for a record list (see header rules). */
export function serializeOutput(
  records: FullRecord[],
  format: "JSONL" | "JSON_ARRAY",
): string {
  if (format === "JSONL") {
    return records.map((r) => `${canonicalizeJson(r)}\n`).join("");
  }
  return canonicalizeJson(records);
}

/**
 * Build the trace object + serialized files from a logical spec.
 * Recomputes every digest from the current record lists, so mutations
 * (fault injection) never leave a stale digest behind.
 */
function finalize(
  spec: TraceSpec,
  outputRecords: FullRecord[],
): { trace: Record<string, unknown>; traceText: string; outputText: string } {
  const totalRecords = spec.pages.reduce(
    (sum, page) => sum + page.records.length,
    0,
  );
  const pages = spec.pages.map((page) => {
    const traceRecords = page.records.map((rec) => ({
      key: traceKey(rec, spec),
      rowSha256: rowSha256(rec),
    }));
    return {
      index: page.index,
      requestCursor: page.requestCursor,
      returnCursor: page.returnCursor,
      hasMore: page.hasMore,
      recordsCaptured: page.recordsCaptured,
      records: traceRecords,
      pageSha256: page.recordsCaptured ? pageSha256(traceRecords) : null,
    };
  });
  const outputText = serializeOutput(outputRecords, spec.outputFormat);
  const expectedValue =
    spec.expectedValue !== undefined ? spec.expectedValue : totalRecords;
  const trace: Record<string, unknown> = {
    schema: "pageintegrity.trace/v1",
    run: {
      id: spec.runId,
      startedAt: RUN_STARTED_AT,
      finishedAt: RUN_FINISHED_AT,
      source: {
        kind: spec.sourceKind,
        label: "synthetic-s0",
        producer: "s0-fixture-generator",
        producerVersion: "1.0.0",
      },
    },
    capture: { mode: spec.captureMode },
    scope:
      spec.scopeSha256 === undefined ? {} : { sha256: spec.scopeSha256 },
    snapshot: {
      kind: spec.snapshotKind,
      id: spec.snapshotId,
      capturedAt: spec.snapshotCapturedAt,
      scopeSha256: spec.snapshotScopeSha256,
    },
    key: {
      path: spec.keyPath,
      type: spec.keyType,
      encoding: spec.keyEncoding,
      uniqueWithinSnapshot: spec.uniqueWithinSnapshot,
      uniquenessBasis: spec.uniquenessBasis,
    },
    expectedTotal: {
      value: expectedValue,
      basis: spec.expectedBasis,
      snapshotId: spec.expectedSnapshotId,
      scopeSha256: spec.expectedScopeSha256,
    },
    pages,
    output: {
      path: spec.outputPath,
      format: spec.outputFormat,
      sha256: spec.outputPath === null ? null : sha256Hex(outputText),
      recordCount: spec.outputPath === null ? null : outputRecords.length,
    },
  };
  return {
    trace,
    traceText: `${JSON.stringify(trace, null, 2)}\n`,
    outputText,
  };
}

/**
 * A closed cursor chain over record groups: page i's returnCursor is
 * cursorFor(i, cumulativeRecordsAfterPage i); page i+1's requestCursor is
 * the same value. Last page: returnCursor null, hasMore false.
 */
function chainPages(
  groups: FullRecord[][],
  cursorFor: (pageIndex: number, cumulativeAfter: number) => CursorSpec,
  opts?: { recordsCaptured?: boolean },
): PageSpec[] {
  let cumulative = 0;
  return groups.map((records, i) => {
    cumulative += records.length;
    const last = i === groups.length - 1;
    return {
      index: i,
      records,
      requestCursor: i === 0 ? null : cursorFor(i - 1, cumulative - records.length),
      returnCursor: last ? null : cursorFor(i, cumulative),
      hasMore: !last,
      recordsCaptured: opts?.recordsCaptured ?? true,
    };
  });
}

function offsetCursor(_pageIndex: number, cumulativeAfter: number): CursorSpec {
  return plainCursor(`offset:${cumulativeAfter}`);
}

/** Clean base spec: every COMPLETE premise satisfied (PROJECT_BOOK §12.3). */
function cleanSpec(runId: string, pages: PageSpec[]): TraceSpec {
  return {
    runId,
    sourceKind: "GENERIC",
    captureMode: "INSTRUMENTED",
    scopeSha256: SCOPE_SHA256,
    snapshotKind: "SOURCE_SNAPSHOT",
    snapshotId: SNAPSHOT_ID,
    snapshotCapturedAt: RUN_STARTED_AT,
    snapshotScopeSha256: SCOPE_SHA256,
    keyPath: "/id",
    keyType: "STRING",
    keyEncoding: "PLAIN",
    uniqueWithinSnapshot: true,
    uniquenessBasis: "SOURCE_CONSTRAINT",
    expectedValue: undefined,
    expectedBasis: "SOURCE_COUNT",
    expectedSnapshotId: SNAPSHOT_ID,
    expectedScopeSha256: SCOPE_SHA256,
    pages,
    outputPath: "output.jsonl",
    outputFormat: "JSONL",
  };
}

/** All full records in page order (the output file of a clean bundle). */
function allRecords(pages: PageSpec[]): FullRecord[] {
  return pages.flatMap((page) => page.records);
}

function cloneRecord(rec: FullRecord): FullRecord {
  return { ...rec };
}

/** SHA-256 hex of a UTF-8 text (manifest hashing). */
function textSha256(text: string): string {
  return sha256Hex(text);
}

interface FixedCase {
  id: string;
  kind: "fault" | "clean" | "proof-gap" | "invalid-input" | "chain-not-closed";
  faultFamily: FaultFamily | null;
  expectedVerdict: "COMPLETE" | "INCOMPLETE" | "UNPROVABLE" | "INVALID_INPUT";
  expectedCode: string | null;
  labels: string[];
  notes: string;
  traceText: string;
  outputFileName: string | null;
  outputText: string | null;
}

/** Assert a built case validates exactly as its manifest claims. */
function checkFixedCase(c: FixedCase): void {
  const result = validateTraceText(c.traceText);
  if (c.kind === "invalid-input") {
    if (result.valid) {
      throw new Error(`fixed case ${c.id}: expected INVALID_INPUT, got valid`);
    }
    if (
      c.expectedCode !== null &&
      !result.errors.some((e) => e.code === c.expectedCode)
    ) {
      throw new Error(
        `fixed case ${c.id}: expected error ${c.expectedCode}, got ${result.errors.map((e) => e.code).join(",")}`,
      );
    }
    return;
  }
  if (!result.valid) {
    throw new Error(
      `fixed case ${c.id}: expected valid trace, got ${result.errors.map((e) => `${e.code}@${e.fieldPath}`).join(",")}`,
    );
  }
  // Output metadata must describe the exact bytes written next to the trace.
  if (c.outputText !== null && c.outputFileName !== null) {
    const trace = JSON.parse(c.traceText) as {
      output: { sha256: string | null; recordCount: number | null };
    };
    if (trace.output.sha256 !== textSha256(c.outputText)) {
      throw new Error(`fixed case ${c.id}: output.sha256 does not match output file bytes`);
    }
  }
}

function finishFixed(
  partial: Omit<FixedCase, "traceText" | "outputText">,
  spec: TraceSpec,
  outputRecords: FullRecord[],
): FixedCase {
  const { traceText, outputText } = finalize(spec, outputRecords);
  const c: FixedCase = {
    ...partial,
    traceText,
    outputText: partial.outputFileName === null ? null : outputText,
  };
  checkFixedCase(c);
  return c;
}

/** Raw-text invalid-input case: trace.json is not produced by finalize. */
function finishRawFixed(
  partial: Omit<FixedCase, "traceText" | "outputText">,
  traceText: string,
  outputText: string | null,
): FixedCase {
  const c: FixedCase = {
    ...partial,
    traceText,
    outputText,
  };
  checkFixedCase(c);
  return c;
}

function buildFixedCases(): FixedCase[] {
  const cases: FixedCase[] = [];
  const a = record("id-001", "alpha", 10);
  const b = record("id-002", "beta", 20);
  const c = record("id-003", "gamma", 30);
  const d = record("id-004", "delta", 40);
  const e = record("id-005", "epsilon", 50);

  // F01 — same key twice inside one page (different content, different
  // rowSha256). N_pages=4, unique=3, expectedTotal=4: the duplicate is the
  // single injected fault; unique<expected is its direct consequence.
  {
    const bCopy = record("id-002", "beta-copy", 21);
    const pages = chainPages([[a, b, bCopy], [c]], offsetCursor);
    const spec = cleanSpec("s0-f01", pages);
    cases.push(
      finishFixed(
        {
          id: "F01-duplicate-key-same-page",
          kind: "fault",
          faultFamily: "F01",
          expectedVerdict: "INCOMPLETE",
          expectedCode: null,
          labels: ["F01"],
          notes:
            "Page 0 carries key id-002 twice with different record content. Output file matches the page multiset exactly, so the duplicate key is the only fault.",
          outputFileName: "output.jsonl",
        },
        spec,
        allRecords(pages),
      ),
    );
  }

  // F02 — same key on two different pages.
  {
    const bCopy = record("id-002", "beta-copy", 21);
    const pages = chainPages(
      [
        [a, b],
        [bCopy, c],
      ],
      offsetCursor,
    );
    const spec = cleanSpec("s0-f02", pages);
    cases.push(
      finishFixed(
        {
          id: "F02-duplicate-key-cross-page",
          kind: "fault",
          faultFamily: "F02",
          expectedVerdict: "INCOMPLETE",
          expectedCode: null,
          labels: ["F02"],
          notes:
            "Key id-002 appears on page 0 and page 1 with different content. Output file matches the page multiset exactly, so the cross-page duplicate is the only fault.",
          outputFileName: "output.jsonl",
        },
        spec,
        allRecords(pages),
      ),
    );
  }

  // F03 — PROJECT_BOOK §12.1: pages hold 6 rows, unique keys 5 = expectedTotal,
  // output holds the 5 unique rows. A naive unique-count check passes, but
  // the page multiset has one row too many (DUPLICATE_KEY +
  // PAGE_OUTPUT_MULTIPLICITY_MISMATCH).
  {
    const cCopy = record("id-003", "gamma-copy", 31);
    const pages = chainPages(
      [
        [a, b, c],
        [cCopy, d, e],
      ],
      offsetCursor,
    );
    const spec = cleanSpec("s0-f03", pages);
    spec.expectedValue = 5;
    cases.push(
      finishFixed(
        {
          id: "F03-duplicate-substitutes-missing",
          kind: "fault",
          faultFamily: "F03",
          expectedVerdict: "INCOMPLETE",
          expectedCode: null,
          labels: ["F03"],
          notes:
            "PROJECT_BOOK §12.1. Pages hold 6 rows (id-003 twice), unique keys 5 = expectedTotal, output holds the 5 unique rows. The duplicate row substitutes for a real record: page multiset (6) != output multiset (5).",
          outputFileName: "output.jsonl",
        },
        spec,
        [a, b, c, d, e],
      ),
    );
  }

  // F04 — return cursor repeats: page 1 returns the same cursor page 0
  // returned, so the cursor graph has a self-loop. Chain linkage itself is
  // consistent (each requestCursor equals the previous returnCursor).
  {
    const pages = chainPages(
      [
        [a, b],
        [c, d],
        [e],
      ],
      offsetCursor,
    );
    pages[1].returnCursor = pages[0].returnCursor;
    pages[2].requestCursor = pages[1].returnCursor;
    const spec = cleanSpec("s0-f04", pages);
    cases.push(
      finishFixed(
        {
          id: "F04-return-cursor-cycle",
          kind: "fault",
          faultFamily: "F04",
          expectedVerdict: "INCOMPLETE",
          expectedCode: null,
          labels: ["F04"],
          notes:
            "Page 0 and page 1 both return cursor offset:2, so the cursor graph cycles. Request/return linkage is otherwise consistent; counts and output are clean.",
          outputFileName: "output.jsonl",
        },
        spec,
        allRecords(pages),
      ),
    );
  }

  // F05 — page 0 returns offset:2 but page 1 requests offset:3.
  {
    const pages = chainPages([[a, b], [c]], offsetCursor);
    pages[1].requestCursor = plainCursor("offset:3");
    const spec = cleanSpec("s0-f05", pages);
    cases.push(
      finishFixed(
        {
          id: "F05-cursor-mismatch",
          kind: "fault",
          faultFamily: "F05",
          expectedVerdict: "INCOMPLETE",
          expectedCode: null,
          labels: ["F05"],
          notes:
            "Page 0 returnCursor is offset:2, page 1 requestCursor is offset:3: the chain is broken. Counts, digests and output are clean.",
          outputFileName: "output.jsonl",
        },
        spec,
        allRecords(pages),
      ),
    );
  }

  // F06 — two pages with identical record lists, hence identical pageSha256.
  // OVERLAP (honest, inherent): identical record lists mean the same keys
  // appear on two pages, which is also F02's fault. The distinguishing
  // signal of F06 is the repeated pageSha256 itself.
  {
    const pages = chainPages(
      [
        [a, b],
        [cloneRecord(a), cloneRecord(b)],
      ],
      offsetCursor,
    );
    const spec = cleanSpec("s0-f06", pages);
    cases.push(
      finishFixed(
        {
          id: "F06-duplicate-page-digest",
          kind: "fault",
          faultFamily: "F06",
          expectedVerdict: "INCOMPLETE",
          expectedCode: null,
          labels: ["F06", "F02-overlap"],
          notes:
            "Pages 0 and 1 hold identical record lists, so their pageSha256 values are identical. OVERLAP: identical lists necessarily repeat the keys, so F02 also fires; F06 is distinguished by the repeated page digest.",
          outputFileName: "output.jsonl",
        },
        spec,
        allRecords(pages),
      ),
    );
  }

  // F07 — page index skips 1 (pages 0 and 2). Cursor chain otherwise closed.
  {
    const pages = chainPages([[a, b], [c]], offsetCursor);
    pages[1].index = 2;
    const spec = cleanSpec("s0-f07", pages);
    cases.push(
      finishFixed(
        {
          id: "F07-page-index-gap",
          kind: "fault",
          faultFamily: "F07",
          expectedVerdict: "INCOMPLETE",
          expectedCode: null,
          labels: ["F07"],
          notes:
            "Page indices are 0, 2: page 1 is missing. Cursor values still link (offset:2), counts and output are clean.",
          outputFileName: "output.jsonl",
        },
        spec,
        allRecords(pages),
      ),
    );
  }

  // F08 — page 0 declares hasMore=false / returnCursor=null, but page 1
  // still follows. Page 1's requestCursor is null too, so the linkage
  // rule (request == previous return) still holds: no F05 overlap.
  {
    const pages = chainPages([[a], [b]], offsetCursor);
    pages[0].hasMore = false;
    pages[0].returnCursor = null;
    pages[1].requestCursor = null;
    const spec = cleanSpec("s0-f08", pages);
    cases.push(
      finishFixed(
        {
          id: "F08-early-termination",
          kind: "fault",
          faultFamily: "F08",
          expectedVerdict: "INCOMPLETE",
          expectedCode: null,
          labels: ["F08"],
          notes:
            "Page 0 declares termination (hasMore=false, returnCursor=null) yet page 1 exists. Page 1 requestCursor is null, matching page 0's return, so no F05 overlap.",
          outputFileName: "output.jsonl",
        },
        spec,
        allRecords(pages),
      ),
    );
  }

  // F09 — single page with hasMore=true but returnCursor=null: the source
  // claims more pages exist but gives no cursor to fetch them.
  {
    const pages = chainPages([[a, b]], offsetCursor);
    pages[0].hasMore = true;
    const spec = cleanSpec("s0-f09", pages);
    cases.push(
      finishFixed(
        {
          id: "F09-hasmore-without-cursor",
          kind: "fault",
          faultFamily: "F09",
          expectedVerdict: "INCOMPLETE",
          expectedCode: null,
          labels: ["F09"],
          notes:
            "The only page has hasMore=true with returnCursor=null. Counts, digests and output are clean.",
          outputFileName: "output.jsonl",
        },
        spec,
        allRecords(pages),
      ),
    );
  }

  // F10 — output file is missing id-003, which the trace pages hold.
  // output.sha256 / recordCount describe the actual 2-record file.
  {
    const pages = chainPages([[a, b], [c]], offsetCursor);
    const spec = cleanSpec("s0-f10", pages);
    cases.push(
      finishFixed(
        {
          id: "F10-output-missing-record",
          kind: "fault",
          faultFamily: "F10",
          expectedVerdict: "INCOMPLETE",
          expectedCode: null,
          labels: ["F10"],
          notes:
            "Trace pages hold id-001..id-003; the output file holds only id-001, id-002. output.sha256/recordCount describe the actual output file, so the fault is the missing row, not a metadata lie.",
          outputFileName: "output.jsonl",
        },
        spec,
        [a, b],
      ),
    );
  }

  // F11 — output file holds id-999, which no trace page holds.
  {
    const pages = chainPages([[a, b]], offsetCursor);
    const spec = cleanSpec("s0-f11", pages);
    const extra = record("id-999", "extra", 99);
    cases.push(
      finishFixed(
        {
          id: "F11-output-extra-record",
          kind: "fault",
          faultFamily: "F11",
          expectedVerdict: "INCOMPLETE",
          expectedCode: null,
          labels: ["F11"],
          notes:
            "Trace pages hold id-001, id-002; the output file additionally holds id-999. output.sha256/recordCount describe the actual output file.",
          outputFileName: "output.jsonl",
        },
        spec,
        [a, b, extra],
      ),
    );
  }

  // F12 — output row id-001 has the same key but changed content
  // (value 10 -> 99), so its rowSha256 differs from the trace's.
  {
    const pages = chainPages([[a, b]], offsetCursor);
    const spec = cleanSpec("s0-f12", pages);
    const changed = record("id-001", "alpha", 99);
    cases.push(
      finishFixed(
        {
          id: "F12-output-row-content-changed",
          kind: "fault",
          faultFamily: "F12",
          expectedVerdict: "INCOMPLETE",
          expectedCode: null,
          labels: ["F12"],
          notes:
            "Output row id-001 has value 99 while the trace row has value 10: same key, different rowSha256. Counts and file metadata are consistent.",
          outputFileName: "output.jsonl",
        },
        spec,
        [changed, b],
      ),
    );
  }

  // CHAIN_NOT_CLOSED (T012; T005 review O3 / T009 review O1): the last
  // page declares hasMore=true AND returns a cursor, but no further
  // page follows. Not one of F01–F12 (family "" in both engines), so
  // this case uses kind "chain-not-closed": the S0 verifier's 12/12
  // family-coverage check only counts kind=="fault" cases, and the
  // fixed-expectations check still verifies both engines return
  // INCOMPLETE on it. Counts, digests and output are clean, so the
  // CHAIN_NOT_CLOSED finding is the only fault.
  {
    const pages = chainPages([[a, b], [c]], offsetCursor);
    pages[1].hasMore = true;
    pages[1].returnCursor = plainCursor("offset:3");
    const spec = cleanSpec("s0-chain-not-closed", pages);
    cases.push(
      finishFixed(
        {
          id: "chain-not-closed",
          kind: "chain-not-closed",
          faultFamily: null,
          expectedVerdict: "INCOMPLETE",
          expectedCode: null,
          labels: ["chain-not-closed"],
          notes:
            "T012 (closes GAP-CHAIN-NOT-CLOSED). Last page declares hasMore=true and returns cursor offset:3, but no further page follows. Chain linkage, counts, digests and output are clean; the only fault is the unclosed chain.",
          outputFileName: "output.jsonl",
        },
        spec,
        allRecords(pages),
      ),
    );
  }

  // Clean cases (PROJECT_BOOK §12.3 shape: all COMPLETE premises satisfied).
  {
    const pages = chainPages([[a, b], [c]], offsetCursor);
    const spec = cleanSpec("s0-clean-3-records", pages);
    cases.push(
      finishFixed(
        {
          id: "clean-3-records",
          kind: "clean",
          faultFamily: null,
          expectedVerdict: "COMPLETE",
          expectedCode: null,
          labels: [],
          notes:
            "PROJECT_BOOK §12.3: same snapshot, same scope, authoritative total 3, 3 distinct keys, closed chain, output matches pages. COMPLETE-eligible.",
          outputFileName: "output.jsonl",
        },
        spec,
        allRecords(pages),
      ),
    );
  }
  {
    // Empty LAST page (§0.4 rule 7): an empty page is not a termination
    // signal; the chain still closes with hasMore=false on the empty page.
    // (The empty page is last on purpose: with "offset:N" cursors an empty
    // MIDDLE page would repeat the previous page's return cursor value,
    // which is itself an F04-style cycle. Generated clean controls use
    // "page:N" cursors and do cover middle empty pages.)
    const pages = chainPages([[a], [b], []], offsetCursor);
    const spec = cleanSpec("s0-clean-empty-page", pages);
    cases.push(
      finishFixed(
        {
          id: "clean-empty-page",
          kind: "clean",
          faultFamily: null,
          expectedVerdict: "COMPLETE",
          expectedCode: null,
          labels: [],
          notes:
            "Last page holds zero records (empty array) with hasMore=false and a pageSha256 of the empty list. An empty page is not a termination by itself (§0.4 rule 7); the chain closes normally. COMPLETE-eligible.",
          outputFileName: "output.jsonl",
        },
        spec,
        allRecords(pages),
      ),
    );
  }
  {
    // SHA256 key encoding + JSON_ARRAY output container.
    const u1 = { uuid: "11111111-1111-4111-8111-111111111111", name: "alpha", value: 10 };
    const u2 = { uuid: "22222222-2222-4222-8222-222222222222", name: "beta", value: 20 };
    const pages: PageSpec[] = [
      {
        index: 0,
        records: [u1],
        requestCursor: null,
        returnCursor: shaCursor("pageintegrity-cursor-1"),
        hasMore: true,
        recordsCaptured: true,
      },
      {
        index: 1,
        records: [u2],
        requestCursor: shaCursor("pageintegrity-cursor-1"),
        returnCursor: null,
        hasMore: false,
        recordsCaptured: true,
      },
    ];
    const spec = cleanSpec("s0-clean-sha256-keys", pages);
    spec.keyPath = "/uuid";
    spec.keyType = "UUID";
    spec.keyEncoding = "SHA256";
    spec.outputPath = "output.json";
    spec.outputFormat = "JSON_ARRAY";
    cases.push(
      finishFixed(
        {
          id: "clean-sha256-keys",
          kind: "clean",
          faultFamily: null,
          expectedVerdict: "COMPLETE",
          expectedCode: null,
          labels: [],
          notes:
            "Key encoding SHA256 (trace keys are sha256Hex(uuid)) and JSON_ARRAY output container. Output records carry the raw uuid values; the audit normalizes them the same way. COMPLETE-eligible.",
          outputFileName: "output.json",
        },
        spec,
        allRecords(pages),
      ),
    );
  }

  // Proof-gap group (IMPLEMENTATION_PLAN §4.2): no counter-evidence, but a
  // COMPLETE premise is missing, so the verdict can only be UNPROVABLE.
  {
    const pages = chainPages([[a, b], [c]], offsetCursor);
    const spec = cleanSpec("s0-gap-expected-total", pages);
    spec.expectedValue = null;
    spec.expectedBasis = "UNKNOWN";
    spec.expectedSnapshotId = null;
    spec.expectedScopeSha256 = null;
    cases.push(
      finishFixed(
        {
          id: "proof-gap-expected-total-missing",
          kind: "proof-gap",
          faultFamily: null,
          expectedVerdict: "UNPROVABLE",
          expectedCode: null,
          labels: ["proof-gap"],
          notes:
            "expectedTotal.value=null (PROJECT_BOOK §12.2, S0 fail-closed variant 1). No counter-evidence; the authoritative total is simply unknown.",
          outputFileName: "output.jsonl",
        },
        spec,
        allRecords(pages),
      ),
    );
  }
  {
    const pages = chainPages([[a, b], [c]], offsetCursor);
    const spec = cleanSpec("s0-gap-snapshot", pages);
    spec.snapshotKind = "UNKNOWN";
    spec.snapshotId = null;
    spec.snapshotCapturedAt = null;
    spec.snapshotScopeSha256 = null;
    spec.expectedSnapshotId = null;
    cases.push(
      finishFixed(
        {
          id: "proof-gap-snapshot-unknown",
          kind: "proof-gap",
          faultFamily: null,
          expectedVerdict: "UNPROVABLE",
          expectedCode: null,
          labels: ["proof-gap"],
          notes:
            "snapshot.kind=UNKNOWN with id null (S0 fail-closed variant 2). expectedTotal.scopeSha256 still holds the scope fingerprint; null means unknown, not a conflicting value, so this is a gap, not a contradiction.",
          outputFileName: "output.jsonl",
        },
        spec,
        allRecords(pages),
      ),
    );
  }
  {
    const pages = chainPages([[a, b], [c]], offsetCursor);
    const spec = cleanSpec("s0-gap-key", pages);
    spec.keyPath = null;
    spec.keyType = null;
    spec.keyEncoding = null;
    spec.uniqueWithinSnapshot = false;
    spec.uniquenessBasis = "UNKNOWN";
    cases.push(
      finishFixed(
        {
          id: "proof-gap-key-missing",
          kind: "proof-gap",
          faultFamily: null,
          expectedVerdict: "UNPROVABLE",
          expectedCode: null,
          labels: ["proof-gap"],
          notes:
            "No stable unique key declared (key.path/type/encoding null, uniqueWithinSnapshot false, S0 fail-closed variant 3). Page record key strings are still carried, but the key definition is missing.",
          outputFileName: "output.jsonl",
        },
        spec,
        allRecords(pages),
      ),
    );
  }
  {
    // One page not captured (S0 fail-closed variant 4). The authoritative
    // total is 3, but page 1's records were not captured, so the trace
    // only carries 2 records; the output file holds exactly the captured
    // records. The uncaptured page may hold id-003, so there is no
    // counter-evidence, only a gap.
    const pages = chainPages([[a, b], [c]], offsetCursor);
    pages[1].recordsCaptured = false;
    pages[1].records = [];
    const spec = cleanSpec("s0-gap-not-captured", pages);
    spec.expectedValue = 3;
    cases.push(
      finishFixed(
        {
          id: "proof-gap-records-not-captured",
          kind: "proof-gap",
          faultFamily: null,
          expectedVerdict: "UNPROVABLE",
          expectedCode: null,
          labels: ["proof-gap"],
          notes:
            "Page 1 recordsCaptured=false with records [] and pageSha256 null. Output holds the 2 captured records; expectedTotal (3) is not contradicted because the uncaptured page's content is unknown.",
          outputFileName: "output.jsonl",
        },
        spec,
        [a, b],
      ),
    );
  }
  {
    // Uncaptured page that still lists its records (T012; T006 review
    // O1 / T009 review O2): page 1 recordsCaptured=false with records
    // [c] listed and pageSha256 null (finalize sets null for uncaptured
    // pages, so the trace stays valid). The listed records are excluded
    // from M_pages on both engines, the count comparison suspends, and
    // the verdict is UNPROVABLE — the same premise gap as
    // proof-gap-records-not-captured, but this case exercises the
    // exclusion branch with real records present (pageRecordCount 3
    // vs captured-only uniqueKeyCount 2 in the report counts).
    const pages = chainPages([[a, b], [c]], offsetCursor);
    pages[1].recordsCaptured = false;
    const spec = cleanSpec("s0-gap-uncaptured-with-records", pages);
    spec.expectedValue = 3;
    cases.push(
      finishFixed(
        {
          id: "proof-gap-uncaptured-with-records",
          kind: "proof-gap",
          faultFamily: null,
          expectedVerdict: "UNPROVABLE",
          expectedCode: null,
          labels: ["proof-gap", "uncaptured-with-records"],
          notes:
            "T012 (closes GAP-UNCAUGHT-PAGE-WITH-RECORDS). Page 1 recordsCaptured=false but lists record id-003 with pageSha256 null. No counter-evidence (the page's content is not authoritative); the uncaptured page's records are excluded from M_pages on both engines.",
          outputFileName: "output.jsonl",
        },
        spec,
        allRecords(pages),
      ),
    );
  }
  {
    const pages = chainPages([[a, b], [c]], offsetCursor);
    const spec = cleanSpec("s0-gap-output", pages);
    spec.outputPath = null;
    cases.push(
      finishFixed(
        {
          id: "proof-gap-output-not-provided",
          kind: "proof-gap",
          faultFamily: null,
          expectedVerdict: "UNPROVABLE",
          expectedCode: null,
          labels: ["proof-gap"],
          notes:
            "No output file provided (output.path/sha256/recordCount null). No output file is written for this case. The trace itself is clean; the audit simply has nothing to reconcile against.",
          outputFileName: null,
        },
        spec,
        allRecords(pages),
      ),
    );
  }
  {
    const pages = chainPages([[a, b], [c]], offsetCursor);
    const spec = cleanSpec("s0-gap-user-asserted", pages);
    spec.expectedBasis = "USER_ASSERTED";
    cases.push(
      finishFixed(
        {
          id: "proof-gap-user-asserted-total",
          kind: "proof-gap",
          faultFamily: null,
          expectedVerdict: "UNPROVABLE",
          expectedCode: null,
          labels: ["proof-gap"],
          notes:
            "expectedTotal.value (3) matches the counts, but its basis is USER_ASSERTED, not SOURCE_COUNT: the total is not authoritative, so COMPLETE is unattainable.",
          outputFileName: "output.jsonl",
        },
        spec,
        allRecords(pages),
      ),
    );
  }
  {
    // TRACE_CONTRACT §8 decision 10: scope.sha256 omitted => the three
    // fingerprints cannot be shown identical => verdict caps at UNPROVABLE.
    const pages = chainPages([[a, b], [c]], offsetCursor);
    const spec = cleanSpec("s0-gap-scope", pages);
    spec.scopeSha256 = undefined;
    cases.push(
      finishFixed(
        {
          id: "proof-gap-scope-omitted",
          kind: "proof-gap",
          faultFamily: null,
          expectedVerdict: "UNPROVABLE",
          expectedCode: null,
          labels: ["proof-gap", "decision-10"],
          notes:
            "scope.sha256 omitted (scope: {}). Everything else is COMPLETE-eligible; the missing scope fingerprint alone caps the verdict at UNPROVABLE (TRACE_CONTRACT §8 decision 10).",
          outputFileName: "output.jsonl",
        },
        spec,
        allRecords(pages),
      ),
    );
  }

  // Dedicated INVALID_INPUT cases (T002 carry-forwards).
  {
    const pages = chainPages([[a, b], [c]], offsetCursor);
    pages[0].returnCursor = plainCursor("//evil.com/x");
    pages[1].requestCursor = plainCursor("//evil.com/x");
    const spec = cleanSpec("s0-invalid-protocol-relative", pages);
    cases.push(
      finishFixed(
        {
          id: "invalid-input-protocol-relative-cursor",
          kind: "invalid-input",
          faultFamily: null,
          expectedVerdict: "INVALID_INPUT",
          expectedCode: "CURSOR_CREDENTIAL",
          labels: ["invalid-input"],
          notes:
            "F5 carry-forward: a protocol-relative PLAIN cursor //evil.com/x passes the schema but must be rejected by the validator (CURSOR_CREDENTIAL).",
          outputFileName: "output.jsonl",
        },
        spec,
        allRecords(pages),
      ),
    );
  }
  {
    const pages = chainPages([[a, b], [c]], offsetCursor);
    pages[0].returnCursor = plainCursor("offset:2?api_key=abc123");
    pages[1].requestCursor = plainCursor("offset:2?api_key=abc123");
    const spec = cleanSpec("s0-invalid-credential", pages);
    cases.push(
      finishFixed(
        {
          id: "invalid-input-credential-cursor",
          kind: "invalid-input",
          faultFamily: null,
          expectedVerdict: "INVALID_INPUT",
          expectedCode: "CURSOR_CREDENTIAL",
          labels: ["invalid-input"],
          notes:
            "A PLAIN cursor carrying a credential query parameter (?api_key=) must be rejected by the validator (CURSOR_CREDENTIAL).",
          outputFileName: "output.jsonl",
        },
        spec,
        allRecords(pages),
      ),
    );
  }
  {
    const pages = chainPages([[a, b], [c]], offsetCursor);
    const spec = cleanSpec("s0-invalid-scope-null", pages);
    // finalize() emits scope {sha256: null} when the spec value is null
    // (the key is present, unlike the undefined/omitted decision-10 case).
    spec.scopeSha256 = null as unknown as string;
    const built = finalize(spec, allRecords(pages));
    cases.push(
      finishRawFixed(
        {
          id: "invalid-input-scope-sha256-null",
          kind: "invalid-input",
          faultFamily: null,
          expectedVerdict: "INVALID_INPUT",
          expectedCode: "SCHEMA_VIOLATION",
          labels: ["invalid-input"],
          notes:
            "scope.sha256: null is a schema violation (TRACE_CONTRACT §8 decision 10: the key may be omitted, but null is not allowed).",
          outputFileName: "output.jsonl",
        },
        built.traceText,
        built.outputText,
      ),
    );
  }
  {
    // Raw-text case: a duplicated "schema" property (§0.6: reject duplicate
    // JSON object properties, with the JSON Pointer path).
    const pages = chainPages([[a, b], [c]], offsetCursor);
    const spec = cleanSpec("s0-invalid-duplicate", pages);
    const built = finalize(spec, allRecords(pages));
    const marker = '  "schema": "pageintegrity.trace/v1",\n';
    if (!built.traceText.startsWith(`{\n${marker}`)) {
      throw new Error("invalid-input-duplicate-property: trace text shape changed");
    }
    const traceText = `{\n${marker}${marker}${built.traceText.slice(`{\n${marker}`.length)}`;
    cases.push(
      finishRawFixed(
        {
          id: "invalid-input-duplicate-property",
          kind: "invalid-input",
          faultFamily: null,
          expectedVerdict: "INVALID_INPUT",
          expectedCode: "DUPLICATE_PROPERTY",
          labels: ["invalid-input"],
          notes:
            "Raw-text case: the trace JSON contains the \"schema\" property twice. The parse layer must reject it with DUPLICATE_PROPERTY.",
          outputFileName: "output.jsonl",
        },
        traceText,
        built.outputText,
      ),
    );
  }
  {
    // Raw-text case: truncated JSON (malformed input).
    const pages = chainPages([[a, b], [c]], offsetCursor);
    const spec = cleanSpec("s0-invalid-malformed", pages);
    const built = finalize(spec, allRecords(pages));
    const traceText = built.traceText.slice(
      0,
      Math.floor(built.traceText.length * 0.6),
    );
    cases.push(
      finishRawFixed(
        {
          id: "invalid-input-malformed-json",
          kind: "invalid-input",
          faultFamily: null,
          expectedVerdict: "INVALID_INPUT",
          expectedCode: "PARSE_ERROR",
          labels: ["invalid-input"],
          notes:
            "Raw-text case: the trace JSON is truncated at 60% of its length. The parse layer must reject it with PARSE_ERROR.",
          outputFileName: "output.jsonl",
        },
        traceText,
        built.outputText,
      ),
    );
  }

  return cases;
}

interface GeneratedCase {
  caseId: string;
  index: number;
  labels: string[];
  expectedVerdict: "COMPLETE" | "INCOMPLETE";
  trace: Record<string, unknown>;
  outputFormat: "JSONL" | "JSON_ARRAY";
  outputRecords: FullRecord[];
}

function pageCursor(pageIndex: number): CursorSpec {
  return plainCursor(`page:${pageIndex + 1}`);
}

/** Random clean bundle: closed chain, distinct keys, output == pages. */
function buildRandomCleanBundle(
  rng: () => number,
  pageCount: number,
): { spec: TraceSpec; outputRecords: FullRecord[] } {
  const groups: FullRecord[][] = [];
  let nextId = 1;
  let emptyPages = 0;
  for (let p = 0; p < pageCount; p += 1) {
    // 0–5 records per page; an empty page is legal (§0.4 rule 7). At most
    // ONE empty page per bundle: two empty pages would hold identical
    // (empty) record lists and identical pageSha256, which is exactly the
    // F06 signal, so a clean control must never contain two of them.
    let count = Math.floor(rng() * 6);
    if (count === 0) {
      if (emptyPages >= 1 || p === 0) {
        count = 1;
      } else {
        emptyPages += 1;
      }
    }
    const group: FullRecord[] = [];
    for (let r = 0; r < count; r += 1) {
      const id = `id-${String(nextId).padStart(3, "0")}`;
      nextId += 1;
      group.push(
        record(
          id,
          RECORD_NAMES[Math.floor(rng() * RECORD_NAMES.length)],
          Math.floor(rng() * 1000),
        ),
      );
    }
    groups.push(group);
  }
  // Guarantee at least one record overall.
  if (groups.every((g) => g.length === 0)) {
    groups[0].push(record("id-001", "alpha", Math.floor(rng() * 1000)));
  }
  const pages = chainPages(groups, (i) => pageCursor(i));
  return { spec: cleanSpec("s0-generated", pages), outputRecords: allRecords(pages) };
}

function firstPageWithRecords(pages: PageSpec[]): PageSpec {
  const found = pages.find((p) => p.records.length > 0);
  if (found === undefined) {
    throw new Error("bundle has no page with records");
  }
  return found;
}

function uniqueKeyCount(pages: PageSpec[], spec: TraceSpec): number {
  const keys = new Set<string>();
  for (const page of pages) {
    for (const rec of page.records) {
      keys.add(traceKey(rec, spec));
    }
  }
  return keys.size;
}

/**
 * Inject one fault family into a clean bundle. Mutates the spec/pages in
 * place; digests are recomputed later by finalize(). Returns the labels.
 * Every injector keeps the trace schema-valid: faults are semantic, never
 * schema violations (the generator asserts validity for every case).
 */
function injectFault(
  family: FaultFamily,
  spec: TraceSpec,
  outputRecords: FullRecord[],
  rng: () => number,
): { outputRecords: FullRecord[] } {
  const pages = spec.pages;
  switch (family) {
    case "F01": {
      const page = firstPageWithRecords(pages);
      const src = page.records[Math.floor(rng() * page.records.length)];
      page.records.push(
        record(
          String(src["id"]),
          RECORD_NAMES[Math.floor(rng() * RECORD_NAMES.length)],
          Math.floor(rng() * 1000),
        ),
      );
      return { outputRecords: allRecords(pages) };
    }
    case "F02": {
      const srcPage = firstPageWithRecords(pages);
      const dstPage = pages.find((p) => p !== srcPage) ?? srcPage;
      const src = srcPage.records[Math.floor(rng() * srcPage.records.length)];
      dstPage.records.push(
        record(
          String(src["id"]),
          RECORD_NAMES[Math.floor(rng() * RECORD_NAMES.length)],
          Math.floor(rng() * 1000),
        ),
      );
      return { outputRecords: allRecords(pages) };
    }
    case "F03": {
      // Duplicate a key across pages (§12.1), then set the expected total
      // to the unique count and the output to the unique-key set.
      injectFault("F02", spec, outputRecords, rng);
      spec.expectedValue = uniqueKeyCount(pages, spec);
      const seen = new Set<string>();
      const unique: FullRecord[] = [];
      for (const rec of allRecords(pages)) {
        const key = traceKey(rec, spec);
        if (!seen.has(key)) {
          seen.add(key);
          unique.push(cloneRecord(rec));
        }
      }
      return { outputRecords: unique };
    }
    case "F04": {
      // Repeat page 0's return cursor on page 1 (self-loop). Keep the chain
      // linked: page 2's request follows page 1's (mutated) return.
      pages[1].returnCursor = pages[0].returnCursor;
      if (pages.length > 2) {
        pages[2].requestCursor = pages[1].returnCursor;
      }
      return { outputRecords };
    }
    case "F05": {
      const i = Math.floor(rng() * (pages.length - 1));
      pages[i + 1].requestCursor = plainCursor(`page:${i + 1}-mismatch`);
      return { outputRecords };
    }
    case "F06": {
      const src = firstPageWithRecords(pages);
      const dst = pages.find((p) => p !== src) ?? src;
      dst.records = src.records.map((r) => cloneRecord(r));
      return { outputRecords: allRecords(pages) };
    }
    case "F07": {
      for (let i = 1; i < pages.length; i += 1) {
        pages[i].index = i + 1;
      }
      return { outputRecords };
    }
    case "F08": {
      const i = Math.floor(rng() * (pages.length - 1));
      pages[i].hasMore = false;
      pages[i].returnCursor = null;
      pages[i + 1].requestCursor = null;
      return { outputRecords };
    }
    case "F09": {
      const last = pages[pages.length - 1];
      last.hasMore = true;
      last.returnCursor = null;
      return { outputRecords };
    }
    case "F10": {
      const drop = Math.floor(rng() * outputRecords.length);
      return { outputRecords: outputRecords.filter((_, i) => i !== drop) };
    }
    case "F11": {
      return {
        outputRecords: [
          ...outputRecords,
          record("id-extra-001", "extra", Math.floor(rng() * 1000)),
        ],
      };
    }
    case "F12": {
      const pick = Math.floor(rng() * outputRecords.length);
      const changed = outputRecords.map((rec, i) =>
        i === pick
          ? record(
              String(rec["id"]),
              RECORD_NAMES[Math.floor(rng() * RECORD_NAMES.length)],
              Math.floor(rng() * 1000),
            )
          : cloneRecord(rec),
      );
      // The changed row must differ in content from the trace row: force a
      // different value than the original row's value.
      if (
        changed[pick]["value"] ===
        (outputRecords[pick]["value"] as number)
      ) {
        changed[pick] = record(
          String(outputRecords[pick]["id"]),
          String(outputRecords[pick]["name"]),
          (outputRecords[pick]["value"] as number) + 1,
        );
      }
      return { outputRecords: changed };
    }
    default: {
      const exhaustive: never = family;
      throw new Error(`unknown fault family: ${String(exhaustive)}`);
    }
  }
}

/** Build one generated case (index i of count, fault or clean control). */
function buildGeneratedCase(
  seed: number,
  index: number,
): GeneratedCase {
  const rng = caseRng(seed, index);
  const isFault = index < FAULT_CASE_COUNT;
  const family: FaultFamily | null = isFault
    ? FAULT_FAMILIES[index % FAULT_FAMILIES.length]
    : null;
  // Families that need a multi-page chain get one; F04 needs 3 pages so
  // the cycle can be built without breaking the last-page rule.
  let pageCount = 1 + Math.floor(rng() * 4);
  if (family !== null && ["F02", "F03", "F05", "F06", "F07", "F08"].includes(family)) {
    pageCount = 2 + Math.floor(rng() * 3);
  }
  if (family === "F04") {
    pageCount = 3;
  }
  const { spec, outputRecords: cleanOutput } = buildRandomCleanBundle(
    rng,
    pageCount,
  );
  spec.runId = `s0-case-${String(index).padStart(4, "0")}`;
  // T012 (T009 review O3): every 10th generated case uses the
  // JSON_ARRAY output container (100/1000) so the gate exercises both
  // containers on generated data. The container never changes the
  // verdict; the trace's output.format/path/sha256 are recomputed by
  // finalize() from this spec, so the bundle stays self-consistent.
  const useJsonArray = index % 10 === 9;
  if (useJsonArray) {
    spec.outputFormat = "JSON_ARRAY";
    spec.outputPath = "output.json";
  }
  let outputRecords = cleanOutput;
  if (family !== null) {
    const injected = injectFault(family, spec, outputRecords, rng);
    outputRecords = injected.outputRecords;
  }
  const { trace } = finalize(spec, outputRecords);
  const result = validateTraceText(JSON.stringify(trace));
  if (!result.valid) {
    throw new Error(
      `generated case ${index} (${family ?? "clean"}): expected valid trace, got ${result.errors.map((e) => `${e.code}@${e.fieldPath}`).join(",")}`,
    );
  }
  return {
    caseId: `case-${String(index).padStart(4, "0")}`,
    index,
    labels: family === null ? [] : [family],
    expectedVerdict: family === null ? "COMPLETE" : "INCOMPLETE",
    trace,
    outputFormat: useJsonArray ? "JSON_ARRAY" : "JSONL",
    outputRecords,
  };
}

function serializeGeneratedCase(c: GeneratedCase, seed: number): string {
  return `${JSON.stringify(
    {
      caseId: c.caseId,
      seed,
      index: c.index,
      labels: c.labels,
      expectedVerdict: c.expectedVerdict,
      trace: c.trace,
      output: { format: c.outputFormat, records: c.outputRecords },
    },
    null,
    2,
  )}\n`;
}

interface ManifestEntry {
  id: string;
  kind: string;
  faultFamily: string | null;
  expectedVerdict: string;
  expectedCode: string | null;
  labels: string[];
  files: Record<string, string>;
  notes: string;
}

function writeFixed(outDir: string): void {
  const cases = buildFixedCases();
  rmSync(outDir, { recursive: true, force: true });
  const manifestCases: ManifestEntry[] = [];
  for (const c of cases) {
    const caseDir = join(outDir, c.id);
    mkdirSync(caseDir, { recursive: true });
    const files: Record<string, string> = {};
    writeFileSync(join(caseDir, "trace.json"), c.traceText, "utf8");
    files["trace.json"] = textSha256(c.traceText);
    if (c.outputFileName !== null && c.outputText !== null) {
      writeFileSync(join(caseDir, c.outputFileName), c.outputText, "utf8");
      files[c.outputFileName] = textSha256(c.outputText);
    }
    manifestCases.push({
      id: c.id,
      kind: c.kind,
      faultFamily: c.faultFamily,
      expectedVerdict: c.expectedVerdict,
      expectedCode: c.expectedCode,
      labels: c.labels,
      files,
      notes: c.notes,
    });
  }
  const faultFamilies = new Set(
    cases.filter((c) => c.faultFamily !== null).map((c) => c.faultFamily),
  );
  const manifest = {
    tool: "scripts/generate_s0_cases.ts --fixed",
    seed: FIXED_SEED,
    caseCount: cases.length,
    faultFamiliesCovered: [...faultFamilies].sort(),
    faultFamilyCount: faultFamilies.size,
    cases: manifestCases,
  };
  writeFileSync(
    join(outDir, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
  console.log(
    `[generate-s0] fixed: ${cases.length} cases, ${faultFamilies.size}/12 fault families -> ${outDir}`,
  );
}

function writeGenerated(outDir: string, seed: number, count: number): void {
  rmSync(outDir, { recursive: true, force: true });
  const casesDir = join(outDir, "cases");
  mkdirSync(casesDir, { recursive: true });
  const manifestCases: Array<{
    id: string;
    file: string;
    sha256: string;
    labels: string[];
    expectedVerdict: string;
  }> = [];
  let faultCount = 0;
  const familyCounts: Record<string, number> = {};
  for (let i = 0; i < count; i += 1) {
    const c = buildGeneratedCase(seed, i);
    const text = serializeGeneratedCase(c, seed);
    const file = `cases/${c.caseId}.json`;
    writeFileSync(join(outDir, file), text, "utf8");
    if (c.labels.length > 0) {
      faultCount += 1;
      for (const label of c.labels) {
        familyCounts[label] = (familyCounts[label] ?? 0) + 1;
      }
    }
    manifestCases.push({
      id: c.caseId,
      file,
      sha256: textSha256(text),
      labels: c.labels,
      expectedVerdict: c.expectedVerdict,
    });
  }
  const manifest = {
    tool: "scripts/generate_s0_cases.ts --generated",
    seed,
    count,
    faultCount,
    cleanCount: count - faultCount,
    faultFamilyCounts: familyCounts,
    cases: manifestCases,
  };
  writeFileSync(
    join(outDir, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
  console.log(
    `[generate-s0] generated: ${count} cases (fault ${faultCount}, clean ${count - faultCount}), seed ${seed} -> ${outDir}`,
  );
}

function printUsage(): void {
  console.log(`Usage:
  node scripts/generate_s0_cases.ts --fixed --out <dir>
  node scripts/generate_s0_cases.ts --generated [--seed N] [--count N] --out <dir>

  --fixed       write the hand-built fixed cases (12 fault families, clean,
                proof-gap, invalid-input) + manifest.json
  --generated   write N seeded random cases (default seed ${FIXED_SEED},
                default count ${GENERATED_COUNT}: ${FAULT_CASE_COUNT} fault +
                ${GENERATED_COUNT - FAULT_CASE_COUNT} clean) + manifest.json`);
}

function main(): void {
  const args = process.argv.slice(2);
  let mode: "fixed" | "generated" | null = null;
  let outDir: string | null = null;
  let seed = FIXED_SEED;
  let count = GENERATED_COUNT;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--fixed") {
      mode = "fixed";
    } else if (arg === "--generated") {
      mode = "generated";
    } else if (arg === "--out") {
      outDir = args[i + 1] ?? null;
      i += 1;
    } else if (arg === "--seed") {
      seed = Number(args[i + 1]);
      i += 1;
    } else if (arg === "--count") {
      count = Number(args[i + 1]);
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      printUsage();
      return;
    } else {
      console.error(`[generate-s0] unknown argument: ${arg}`);
      printUsage();
      process.exitCode = 2;
      return;
    }
  }
  if (mode === null || outDir === null) {
    console.error("[generate-s0] --fixed/--generated and --out are required");
    printUsage();
    process.exitCode = 2;
    return;
  }
  if (!Number.isInteger(seed) || !Number.isInteger(count) || count < 0) {
    console.error("[generate-s0] --seed and --count must be integers");
    process.exitCode = 2;
    return;
  }
  if (mode === "fixed") {
    writeFixed(outDir);
  } else {
    writeGenerated(outDir, seed, count);
  }
}

/**
 * Only run the CLI when executed directly; other scripts (the validator)
 * import serializeOutput from this module without running main().
 */
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
