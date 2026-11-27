/**
 * Deterministic 50,000-record bundle for the T012 performance criterion
 * (IMPLEMENTATION_PLAN §5 T012: 50,000 records / <=64 MiB, P95 <= 5 s).
 *
 * Shared by scripts/measure_perf.mjs (full 100-run evidence) and
 * tests/integration/perf.test.ts (suite-time regression check). The bundle
 * is built in memory from the clean-3-records fixture envelope using the
 * project's own hash/canonicalize, so every page digest verifies and the
 * expected verdict is COMPLETE. No randomness: same bytes every run.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalizeJson } from "../src/core/canonicalize.ts";
import { computePageSha256, sha256Hex } from "../src/core/hash.ts";

export const PERF_RECORD_COUNT = 50_000;
export const PERF_PAGE_COUNT = 500;
export const PERF_RECORDS_PER_PAGE = 100;
export const PERF_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
export const PERF_P95_MAX_MS = 5_000;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function buildPerfBundle() {
  const template = JSON.parse(
    readFileSync(path.join(ROOT, "fixtures", "s0", "fixed", "clean-3-records", "trace.json"), "utf8"),
  );
  const pages = [];
  const outputLines = [];
  for (let p = 0; p < PERF_PAGE_COUNT; p++) {
    const records = [];
    for (let j = 0; j < PERF_RECORDS_PER_PAGE; j++) {
      const raw = { id: `perf-${p}-${j}`, name: `n${j}`, value: j };
      const rowSha256 = sha256Hex(canonicalizeJson(raw));
      records.push({ key: raw.id, rowSha256 });
      outputLines.push(JSON.stringify(raw));
    }
    const page = {
      index: p,
      requestCursor: p === 0 ? null : { encoding: "PLAIN", value: `offset:${p * PERF_RECORDS_PER_PAGE}` },
      // A closed chain ends with returnCursor null on the last page
      // (hasMore=false + a return cursor fires CHAIN_NOT_CLOSED).
      returnCursor: p === PERF_PAGE_COUNT - 1 ? null : { encoding: "PLAIN", value: `offset:${(p + 1) * PERF_RECORDS_PER_PAGE}` },
      hasMore: p < PERF_PAGE_COUNT - 1,
      recordsCaptured: true,
      records,
      pageSha256: "",
    };
    page.pageSha256 = computePageSha256(page);
    pages.push(page);
  }
  const outputBytes = Buffer.from(outputLines.join("\n") + "\n", "utf8");
  const trace = {
    ...template,
    pages,
    expectedTotal: {
      ...template.expectedTotal,
      value: PERF_RECORD_COUNT,
    },
    output: {
      path: "output.jsonl",
      format: "JSONL",
      sha256: createHash("sha256").update(outputBytes).digest("hex"),
      recordCount: PERF_RECORD_COUNT,
    },
  };
  const traceBytes = Buffer.from(JSON.stringify(trace), "utf8");
  return { traceBytes, outputBytes, trace };
}
