#!/usr/bin/env node
/**
 * Minimal PageIntegrity recorder — JavaScript / Node.js (P034-T013 example).
 *
 * Records ONE existing paginated fetch loop as a `pageintegrity.trace/v1`
 * trace plus the final output file, then you audit the bundle with:
 *
 *   node recorder.mjs --out ./out
 *   node ../../bin/pageintegrity validate-trace --trace ./out/trace.json
 *   node ../../bin/pageintegrity audit --trace ./out/trace.json \
 *     --output ./out/output.jsonl
 *
 * The expected audit result for the bundled demo data is COMPLETE
 * (exit 0). If you adapt the recorder and the audit stops returning
 * COMPLETE, the recorder is wrong — never edit the audit result.
 *
 * What this file does and does not do:
 * - It ONLY wraps a pagination loop you already have. The demo loop is
 *   `fetchPage()` below, which pages over a local array standing in for
 *   your API. To use it for real, replace `fetchPage()` with your own
 *   call (HTTP client, SDK, database cursor, …) and keep everything
 *   else unchanged: the hashing and trace assembly must not change.
 * - It makes NO network request itself. The demo data is local.
 * - It never records credentials. A cursor that looks like a URL
 *   (`scheme://…`) or contains a credential word is rejected before
 *   anything is written (the validator would reject it too — see
 *   TRACE_CONTRACT.md §8). Record the cursor's SHA-256 instead if you
 *   must keep an opaque token out of the trace (encoding SHA256).
 * - It uses only Node.js built-ins (`node:crypto`, `node:fs`). No
 *   dependency on the PageIntegrity package itself.
 *
 * Hashing rules (frozen, TRACE_CONTRACT.md §4):
 * - rowSha256 = SHA-256 of the RFC 8785 JCS canonical form of the full
 *   record object. `canonicalizeJson()` below is a minimal, self-contained
 *   JCS implementation for plain JSON values (null, boolean, finite
 *   number, string, array, plain object). It rejects anything else
 *   (undefined, functions, bigint, NaN/Infinity, cycles, class
 *   instances) instead of silently changing the hashed content.
 * - pageSha256 = SHA-256 of the JCS form of the page's ordered
 *   `[{key, rowSha256}, …]` list (objects, NOT tuples).
 * - output.sha256 = SHA-256 of the output file's raw bytes.
 * - scope.sha256 = SHA-256 of the JCS form of the query-scope
 *   descriptor (source + endpoint + parameters, never credentials).
 *   The same value goes into `scope.sha256`, `snapshot.scopeSha256`
 *   and `expectedTotal.scopeSha256`: all three must be identical for
 *   a COMPLETE verdict, because they bind the scope, the snapshot and
 *   the expected total to the same query.
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Minimal RFC 8785 JCS canonicalization (plain JSON values only).
// ---------------------------------------------------------------------------

/** Canonicalize a JSON value per RFC 8785. Throws TypeError for non-JSON input. */
export function canonicalizeJson(value) {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number": {
      if (!Number.isFinite(value)) throw new TypeError(`number ${String(value)} has no JCS representation`);
      // JSON.stringify uses ECMAScript Number::toString, which is exactly
      // the number serialization JCS requires (-0 -> "0", 1e21 -> "1e+21").
      return JSON.stringify(value);
    }
    case "string":
      // JSON.stringify escapes exactly the characters JCS requires
      // (" and \ plus U+0000–U+001F, with \b \t \n \f \r where defined).
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) {
        return `[${value.map(canonicalizeJson).join(",")}]`;
      }
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) {
        throw new TypeError("only plain objects have a JCS representation");
      }
      // Default Array sort compares UTF-16 code units — the key order JCS requires.
      const keys = Object.keys(value).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(value[k])}`).join(",")}}`;
    }
    default:
      throw new TypeError(`value of type ${typeof value} has no JSON representation`);
  }
}

function sha256Hex(data) {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return createHash("sha256").update(bytes).digest("hex");
}

function rowSha256(record) {
  return sha256Hex(canonicalizeJson(record));
}

function pageSha256(pairs) {
  return sha256Hex(canonicalizeJson(pairs.map((p) => ({ key: p.key, rowSha256: p.rowSha256 }))));
}

// ---------------------------------------------------------------------------
// Demo source: a local array standing in for your paginated API.
// Replace fetchPage() with your real call; keep the rest unchanged.
// ---------------------------------------------------------------------------

const DEMO_RECORDS = [
  { id: "id-001", name: "alpha", value: 10 },
  { id: "id-002", name: "beta", value: 20 },
  { id: "id-003", name: "gamma", value: 30 },
  { id: "id-004", name: "delta", value: 40 },
  { id: "id-005", name: "epsilon", value: 50 },
];
const PAGE_SIZE = 2;

/**
 * Fetch one page. `cursor` is null for the first page, otherwise the
 * opaque string the previous page returned. Returns
 * `{ records, nextCursor, hasMore }`. This demo slices a local array;
 * a real implementation calls your API here and returns the same shape.
 */
function fetchPage(cursor) {
  const offset = cursor === null ? 0 : Number.parseInt(cursor.slice("offset:".length), 10);
  if (!Number.isInteger(offset) || offset < 0 || offset > DEMO_RECORDS.length) {
    throw new Error(`demo source: invalid cursor ${JSON.stringify(cursor)}`);
  }
  const page = DEMO_RECORDS.slice(offset, offset + PAGE_SIZE);
  const next = offset + PAGE_SIZE;
  return {
    records: page,
    nextCursor: next < DEMO_RECORDS.length ? `offset:${next}` : null,
    hasMore: next < DEMO_RECORDS.length,
  };
}

// ---------------------------------------------------------------------------
// Cursor hygiene: never write credentials into a trace.
// ---------------------------------------------------------------------------

const CREDENTIAL_WORDS = [/secret/i, /password/i, /authorization/i, /cookie/i, /api[-_]?key/i, /token/i];

function checkCursor(value, where) {
  if (value === null) return;
  if (typeof value !== "string" || value === "") {
    throw new Error(`recorder: ${where} cursor must be a non-empty string or null`);
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) {
    throw new Error(`recorder: ${where} cursor looks like a URL — record its SHA-256 instead (TRACE_CONTRACT.md §8)`);
  }
  for (const re of CREDENTIAL_WORDS) {
    if (re.test(value)) {
      throw new Error(`recorder: ${where} cursor contains a credential word (${re}) — refusing to record it`);
    }
  }
}

// ---------------------------------------------------------------------------
// Recording.
// ---------------------------------------------------------------------------

const SCOPE_DESCRIPTOR = {
  endpoint: "/v1/items",
  params: { sort: "id", status: "active" },
  source: "demo-paginated-api",
};
const KEY_PATH = "/id";
const RUN_ID = "demo-recorder-js-001";

function record() {
  const startedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const scopeSha256 = sha256Hex(canonicalizeJson(SCOPE_DESCRIPTOR));
  const snapshotId = `snapshot-${startedAt.slice(0, 10)}-demo`;
  const pages = [];
  const outputRecords = [];
  let cursor = null;
  let index = 0;
  for (;;) {
    const { records, nextCursor, hasMore } = fetchPage(cursor);
    checkCursor(cursor, "request");
    checkCursor(nextCursor, "return");
    const pairs = records.map((record) => {
      const key = String(record.id);
      outputRecords.push(record);
      return { key, rowSha256: rowSha256(record) };
    });
    pages.push({
      index,
      requestCursor: cursor === null ? null : { encoding: "PLAIN", value: cursor },
      returnCursor: nextCursor === null ? null : { encoding: "PLAIN", value: nextCursor },
      hasMore,
      recordsCaptured: true,
      records: pairs,
      pageSha256: pageSha256(pairs),
    });
    if (!hasMore) break;
    if (nextCursor === null) throw new Error("recorder: source said hasMore=true but returned no cursor");
    cursor = nextCursor;
    index += 1;
    if (index >= 1000) throw new Error("recorder: page limit reached — source never closed the chain");
  }
  const finishedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

  // Final output file: JSONL, one canonical record per line, no trailing newline.
  const outputText = outputRecords.map((r) => canonicalizeJson(r)).join("\n");
  const outputBytes = new TextEncoder().encode(outputText);

  const trace = {
    schema: "pageintegrity.trace/v1",
    run: {
      id: RUN_ID,
      startedAt,
      finishedAt,
      source: { kind: "GENERIC", label: "demo-paginated-api", producer: "pageintegrity-recorder-js", producerVersion: "1.0.0" },
    },
    capture: { mode: "INSTRUMENTED" },
    scope: { sha256: scopeSha256 },
    snapshot: { kind: "SOURCE_SNAPSHOT", id: snapshotId, capturedAt: startedAt, scopeSha256 },
    key: { path: KEY_PATH, type: "STRING", encoding: "PLAIN", uniqueWithinSnapshot: true, uniquenessBasis: "SOURCE_CONSTRAINT" },
    expectedTotal: { value: outputRecords.length, basis: "SOURCE_COUNT", snapshotId, scopeSha256 },
    pages,
    output: { path: "output.jsonl", format: "JSONL", sha256: sha256Hex(outputBytes), recordCount: outputRecords.length },
  };
  return { trace, outputBytes };
}

function main() {
  const outDir = process.argv.includes("--out")
    ? process.argv[process.argv.indexOf("--out") + 1]
    : path.join(path.dirname(fileURLToPath(import.meta.url)), "out");
  if (outDir === undefined || outDir.startsWith("-")) {
    console.error("usage: node recorder.mjs --out <dir>");
    process.exit(2);
  }
  const { trace, outputBytes } = record();
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, "trace.json"), JSON.stringify(trace, null, 2) + "\n");
  writeFileSync(path.join(outDir, "output.jsonl"), outputBytes);
  console.log(`[recorder-js] wrote ${path.join(outDir, "trace.json")} (${trace.pages.length} pages, ${trace.expectedTotal.value} records)`);
  console.log(`[recorder-js] wrote ${path.join(outDir, "output.jsonl")}`);
  console.log("[recorder-js] audit with: node ../../bin/pageintegrity audit --trace <dir>/trace.json --output <dir>/output.jsonl");
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
