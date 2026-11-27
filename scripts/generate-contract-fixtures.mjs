#!/usr/bin/env node
/**
 * Generate deterministic contract fixtures for pageintegrity.trace/v1.
 *
 * Usage: node scripts/generate-contract-fixtures.mjs
 *
 * Writes:
 *   fixtures/contract/valid/*.json        (schema-valid traces)
 *   fixtures/contract/invalid/invalid-too-many-pages.json (1,001 pages)
 *   specs/CONTRACT_SHA256.txt             (hashes of schema + contract doc + all fixtures)
 *
 * All digests are computed with RFC 8785 JCS (canonicalize package) + SHA-256,
 * exactly as PROJECT_BOOK §0.2/§8.1 requires for rowSha256 / pageSha256.
 * Every input is fixed (no randomness, no clock), so re-running this script
 * reproduces byte-identical files.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import canonicalize from "canonicalize";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const VALID_DIR = join(ROOT, "fixtures", "contract", "valid");
const INVALID_DIR = join(ROOT, "fixtures", "contract", "invalid");
const SPECS_DIR = join(ROOT, "specs");

const sha256Hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const rowSha256 = (record) => sha256Hex(canonicalize(record));
const pageSha256 = (records) =>
  sha256Hex(canonicalize(records.map((r) => ({ key: r.key, rowSha256: r.rowSha256 }))));

/** Fixed scope fingerprint shared by the COMPLETE-case fixtures. */
const SCOPE_SHA256 = sha256Hex("pageintegrity-scope-demo");
const OUTPUT_SHA256 = sha256Hex("pageintegrity-demo-output");

function buildPage(index, requestCursor, returnCursor, hasMore, rawRecords, keyOf = (r) => String(r.id)) {
  const records = rawRecords.map((record) => {
    const key = keyOf(record);
    return { key, rowSha256: rowSha256(record), _record: record };
  });
  const page = {
    index,
    requestCursor,
    returnCursor,
    hasMore,
    recordsCaptured: true,
    records: records.map(({ key, rowSha256: digest }) => ({ key, rowSha256: digest })),
    pageSha256: pageSha256(records),
  };
  return page;
}

function baseTrace(overrides) {
  return {
    schema: "pageintegrity.trace/v1",
    run: {
      id: "synthetic-run-001",
      startedAt: "2026-11-27T00:00:00Z",
      finishedAt: "2026-11-27T00:00:02Z",
      source: {
        kind: "GENERIC",
        label: "synthetic-demo",
        producer: "demo-recorder",
        producerVersion: "1.0.0",
      },
    },
    capture: { mode: "INSTRUMENTED" },
    scope: { sha256: SCOPE_SHA256 },
    snapshot: {
      kind: "SOURCE_SNAPSHOT",
      id: "snapshot-2026-11-27-001",
      capturedAt: "2026-11-27T00:00:00Z",
      scopeSha256: SCOPE_SHA256,
    },
    key: {
      path: "/id",
      type: "STRING",
      encoding: "PLAIN",
      uniqueWithinSnapshot: true,
      uniquenessBasis: "SOURCE_CONSTRAINT",
    },
    expectedTotal: {
      value: 3,
      basis: "SOURCE_COUNT",
      snapshotId: "snapshot-2026-11-27-001",
      scopeSha256: SCOPE_SHA256,
    },
    pages: [],
    output: {
      path: "output.jsonl",
      format: "JSONL",
      sha256: OUTPUT_SHA256,
      recordCount: 3,
    },
    ...overrides,
  };
}

/** §0.3 最小结构示例（2 页 3 记录），摘要为真实计算值。 */
function validMinimal() {
  const trace = baseTrace({});
  trace.pages = [
    buildPage(
      0,
      null,
      { encoding: "PLAIN", value: "offset:2" },
      true,
      [
        { id: "id-001", name: "alpha", value: 10 },
        { id: "id-002", name: "beta", value: 20 },
      ],
    ),
    buildPage(
      1,
      { encoding: "PLAIN", value: "offset:2" },
      null,
      false,
      [{ id: "id-003", name: "gamma", value: 30 }],
    ),
  ];
  return trace;
}

/** 单页、INTEGER 键、JSON_ARRAY、IMMUTABLE_EXPORT 快照。 */
function validSinglePage() {
  const trace = baseTrace({
    run: {
      id: "synthetic-run-002",
      startedAt: "2026-11-27T01:00:00Z",
      finishedAt: "2026-11-27T01:00:01Z",
      source: { kind: "DLT", label: "synthetic-dlt", producer: "demo-recorder", producerVersion: "1.0.0" },
    },
    snapshot: {
      kind: "IMMUTABLE_EXPORT",
      id: sha256Hex("pageintegrity-export-demo"),
      capturedAt: "2026-11-27T01:00:00Z",
      scopeSha256: SCOPE_SHA256,
    },
    key: {
      path: "/seq",
      type: "INTEGER",
      encoding: "PLAIN",
      uniqueWithinSnapshot: true,
      uniquenessBasis: "SOURCE_CONTRACT",
    },
    expectedTotal: {
      value: 3,
      basis: "SOURCE_COUNT",
      snapshotId: sha256Hex("pageintegrity-export-demo"),
      scopeSha256: SCOPE_SHA256,
    },
    output: {
      path: "output.json",
      format: "JSON_ARRAY",
      sha256: OUTPUT_SHA256,
      recordCount: 3,
    },
  });
  trace.pages = [
    buildPage(
      0,
      null,
      null,
      false,
      [
        { seq: 1, name: "one" },
        { seq: 2, name: "two" },
        { seq: 3, name: "three" },
      ],
      (r) => String(r.seq),
    ),
  ];
  return trace;
}

/** UUID 键 + SHA256 编码；MANUAL 采集、预期总量未知（schema 有效、UNPROVABLE 情形）。 */
function validSha256Keys() {
  const uuids = [
    "123e4567-e89b-12d3-a456-426614174000",
    "123e4567-e89b-12d3-a456-426614174001",
  ];
  const trace = baseTrace({
    run: {
      id: "synthetic-run-003",
      startedAt: "2026-11-27T02:00:00Z",
      finishedAt: "2026-11-27T02:00:03Z",
      source: { kind: "N8N", label: "synthetic-n8n", producer: "demo-recorder", producerVersion: "1.0.0" },
    },
    capture: { mode: "MANUAL" },
    key: {
      path: "/uuid",
      type: "UUID",
      encoding: "SHA256",
      uniqueWithinSnapshot: true,
      uniquenessBasis: "USER_ASSERTED",
    },
    expectedTotal: { value: null, basis: "UNKNOWN", snapshotId: null, scopeSha256: null },
    output: { path: null, format: "JSONL", sha256: null, recordCount: null },
  });
  trace.pages = [
    buildPage(
      0,
      null,
      { encoding: "SHA256", value: sha256Hex("cursor:page-2") },
      true,
      uuids.slice(0, 1).map((uuid) => ({ uuid, name: "first" })),
      (r) => r.uuid,
    ),
    buildPage(
      1,
      { encoding: "SHA256", value: sha256Hex("cursor:page-2") },
      null,
      false,
      uuids.slice(1).map((uuid) => ({ uuid, name: "second" })),
      (r) => r.uuid,
    ),
  ];
  // SHA256 编码下页记录 key 存摘要而非原值（§0.2）。
  for (const page of trace.pages) {
    for (const record of page.records) {
      record.key = sha256Hex(`uuid:${record.key}`);
    }
    page.pageSha256 = pageSha256(page.records);
  }
  return trace;
}

/** 含显式空页的 3 页 trace（空页不自动等于结束，§0.4）。 */
function validEmptyPage() {
  const trace = baseTrace({
    expectedTotal: {
      value: 2,
      basis: "SOURCE_COUNT",
      snapshotId: "snapshot-2026-11-27-001",
      scopeSha256: SCOPE_SHA256,
    },
    output: { path: "output.jsonl", format: "JSONL", sha256: OUTPUT_SHA256, recordCount: 2 },
  });
  trace.pages = [
    buildPage(
      0,
      null,
      { encoding: "PLAIN", value: "offset:1" },
      true,
      [{ id: "id-001", name: "alpha", value: 10 }],
    ),
    {
      index: 1,
      requestCursor: { encoding: "PLAIN", value: "offset:1" },
      returnCursor: { encoding: "PLAIN", value: "offset:1" },
      hasMore: true,
      recordsCaptured: true,
      records: [],
      pageSha256: pageSha256([]),
    },
    buildPage(
      2,
      { encoding: "PLAIN", value: "offset:1" },
      null,
      false,
      [{ id: "id-002", name: "beta", value: 20 }],
    ),
  ];
  return trace;
}

/** 快照/键/总量全部未知（schema 有效、UNPROVABLE 情形）。 */
function validUnknownSnapshot() {
  const trace = baseTrace({
    snapshot: { kind: "UNKNOWN", id: null, capturedAt: null, scopeSha256: null },
    key: {
      path: null,
      type: null,
      encoding: null,
      uniqueWithinSnapshot: false,
      uniquenessBasis: "UNKNOWN",
    },
    expectedTotal: { value: null, basis: "UNKNOWN", snapshotId: null, scopeSha256: null },
    scope: {},
    output: { path: null, format: "JSONL", sha256: null, recordCount: null },
  });
  trace.pages = [
    buildPage(
      0,
      null,
      null,
      false,
      [{ id: "x", name: "only" }],
    ),
  ];
  return trace;
}

/** scope.sha256 缺省（§8 决策 10）；schema 有效，结论至多 UNPROVABLE（查询范围未绑定）。 */
function validScopeOmitted() {
  const trace = validMinimal();
  trace.scope = {};
  return trace;
}

/** 1,001 页（超过 §0.6 的 1,000 页上限）——非法向量。 */
function invalidTooManyPages() {
  const trace = baseTrace({
    expectedTotal: {
      value: 1001,
      basis: "SOURCE_COUNT",
      snapshotId: "snapshot-2026-11-27-001",
      scopeSha256: SCOPE_SHA256,
    },
    output: { path: "output.jsonl", format: "JSONL", sha256: OUTPUT_SHA256, recordCount: 1001 },
  });
  trace.pages = [];
  for (let i = 0; i < 1001; i++) {
    const isLast = i === 1000;
    trace.pages.push(
      buildPage(
        i,
        i === 0 ? null : { encoding: "PLAIN", value: `offset:${i}` },
        isLast ? null : { encoding: "PLAIN", value: `offset:${i + 1}` },
        !isLast,
        [{ id: `id-${String(i + 1).padStart(4, "0")}`, n: i + 1 }],
      ),
    );
  }
  return trace;
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function main() {
  mkdirSync(VALID_DIR, { recursive: true });
  mkdirSync(INVALID_DIR, { recursive: true });

  const valid = {
    "valid-minimal.json": validMinimal(),
    "valid-single-page.json": validSinglePage(),
    "valid-sha256-keys.json": validSha256Keys(),
    "valid-empty-page.json": validEmptyPage(),
    "valid-unknown-snapshot.json": validUnknownSnapshot(),
    "valid-scope-omitted.json": validScopeOmitted(),
  };
  for (const [name, trace] of Object.entries(valid)) {
    writeJson(join(VALID_DIR, name), trace);
  }
  writeJson(join(INVALID_DIR, "invalid-too-many-pages.json"), invalidTooManyPages());

  // 非法向量：每个文件只违反一条规则（由 valid-minimal 变异得到）。
  // entry: { file, reason, keyword, path, missingProperty?, additionalProperty? }
  // keyword/path 是 Ajv 对该文件的预期错误；test-contract.mjs 逐项断言。
  const mutations = [
    { file: "invalid-wrong-schema-value.json", reason: "schema 不是 pageintegrity.trace/v1", keyword: "const", path: "/schema", mutate: (t) => { t.schema = "pageintegrity.trace/v2"; } },
    { file: "invalid-missing-field.json", reason: "缺少必填字段 expectedTotal", keyword: "required", path: "", missingProperty: "expectedTotal", mutate: (t) => { delete t.expectedTotal; } },
    { file: "invalid-extra-property.json", reason: "顶层多余属性 extraField", keyword: "additionalProperties", path: "", additionalProperty: "extraField", mutate: (t) => { t.extraField = true; } },
    { file: "invalid-bad-enum-source.json", reason: "run.source.kind 不在枚举内", keyword: "enum", path: "/run/source/kind", mutate: (t) => { t.run.source.kind = "MYSQL"; } },
    { file: "invalid-bad-sha256.json", reason: "scope.sha256 不是 64 位十六进制", keyword: "pattern", path: "/scope/sha256", mutate: (t) => { t.scope.sha256 = "xyz"; } },
    { file: "invalid-scope-sha256-null.json", reason: "scope.sha256 为 null（§8 决策 10：可缺省、不可为 null）", keyword: "type", path: "/scope/sha256", mutate: (t) => { t.scope.sha256 = null; } },
    { file: "invalid-uppercase-sha256.json", reason: "scope.sha256 含大写字母（§8.1：只接受小写 hex）", keyword: "pattern", path: "/scope/sha256", mutate: (t) => { t.scope.sha256 = SCOPE_SHA256.toUpperCase(); } },
    { file: "invalid-bad-datetime.json", reason: "run.startedAt 不是 ISO-8601 UTC", keyword: "format", path: "/run/startedAt", mutate: (t) => { t.run.startedAt = "2026-11-27 00:00:00"; } },
    { file: "invalid-empty-pages.json", reason: "pages 为空数组（至少一页）", keyword: "minItems", path: "/pages", mutate: (t) => { t.pages = []; } },
    { file: "invalid-first-page-cursor.json", reason: "第一页 requestCursor 非 null", keyword: "type", path: "/pages/0/requestCursor", mutate: (t) => { t.pages[0].requestCursor = { encoding: "PLAIN", value: "offset:0" }; } },
    { file: "invalid-first-page-index.json", reason: "第一页 index 不是 0", keyword: "const", path: "/pages/0/index", mutate: (t) => { t.pages[0].index = 1; } },
    { file: "invalid-bad-cursor-encoding.json", reason: "游标 encoding 不在枚举内", keyword: "enum", path: "/pages/0/returnCursor/encoding", mutate: (t) => { t.pages[0].returnCursor.encoding = "BASE64"; } },
    { file: "invalid-plain-url-cursor.json", reason: "PLAIN 游标是完整 URL（§0.2 禁止）", keyword: "not", path: "/pages/0/returnCursor/value", mutate: (t) => { t.pages[0].returnCursor.value = "https://api.example.com/rows?cursor=abc"; } },
    { file: "invalid-sha256-cursor-value.json", reason: "SHA256 游标 value 不是 64 位摘要", keyword: "pattern", path: "/pages/0/returnCursor/value", mutate: (t) => { t.pages[0].returnCursor = { encoding: "SHA256", value: "not-a-digest" }; } },
    { file: "invalid-integer-key-format.json", reason: "INTEGER 键 '007' 有前导零（§0.2）", keyword: "pattern", path: "/pages/0/records/0/key", mutate: (t) => { t.key.type = "INTEGER"; t.key.path = "/seq"; t.pages[0].records[0].key = "007"; } },
    { file: "invalid-uuid-key-format.json", reason: "UUID 键含大写字母（§0.2 要求小写）", keyword: "pattern", path: "/pages/0/records/0/key", mutate: (t) => { t.key.type = "UUID"; t.key.path = "/uuid"; t.pages[0].records[0].key = "123E4567-E89B-12D3-A456-426614174000"; } },
    { file: "invalid-sha256-key-format.json", reason: "SHA256 编码下记录 key 不是 64 位摘要", keyword: "pattern", path: "/pages/0/records/0/key", mutate: (t) => { t.key.encoding = "SHA256"; t.pages[0].records[0].key = "id-001"; } },
    { file: "invalid-bad-output-format.json", reason: "output.format 不在枚举内", keyword: "enum", path: "/output/format", mutate: (t) => { t.output.format = "CSV"; } },
    { file: "invalid-absolute-output-path.json", reason: "output.path 是绝对路径", keyword: "pattern", path: "/output/path", mutate: (t) => { t.output.path = "/tmp/output.jsonl"; } },
    { file: "invalid-dotdot-output-path.json", reason: "output.path 含 .. 穿越", keyword: "pattern", path: "/output/path", mutate: (t) => { t.output.path = "../output.jsonl"; } },
    { file: "invalid-negative-expected-total.json", reason: "expectedTotal.value 为负数", keyword: "minimum", path: "/expectedTotal/value", mutate: (t) => { t.expectedTotal.value = -1; } },
    { file: "invalid-bad-record-sha.json", reason: "records[].rowSha256 不是 64 位摘要", keyword: "pattern", path: "/pages/0/records/0/rowSha256", mutate: (t) => { t.pages[0].records[0].rowSha256 = "abc"; } },
  ];
  const invalidManifest = { files: [], note: "Each listed file must FAIL validation against specs/pageintegrity.trace.v1.schema.json with the stated Ajv keyword at the stated instancePath (or fail at the stated parse stage)." };
  for (const m of mutations) {
    const trace = structuredClone(validMinimal());
    m.mutate(trace);
    writeJson(join(INVALID_DIR, m.file), trace);
    const { file, reason, keyword, path, missingProperty, additionalProperty } = m;
    const entry = { file, reason, keyword, path };
    if (missingProperty !== undefined) entry.missingProperty = missingProperty;
    if (additionalProperty !== undefined) entry.additionalProperty = additionalProperty;
    invalidManifest.files.push(entry);
  }
  invalidManifest.files.push(
    { file: "invalid-too-many-pages.json", reason: "1,001 页，超过 §0.6 的 1,000 页上限", keyword: "maxItems", path: "/pages" },
    { file: "invalid-duplicate-property.json", reason: "同一对象内 schema 键重复出现两次（§0.6 拒绝重复属性）", keyword: "duplicate-key", path: "" },
    { file: "invalid-malformed-json.json", reason: "JSON 截断、无法解析", keyword: "parse", path: "" },
  );
  writeJson(join(ROOT, "fixtures", "contract", "invalid-manifest.json"), invalidManifest);

  // specs/CONTRACT_SHA256.txt：schema + 字段清单 + 全部样本的哈希。
  const hashed = [
    join("specs", "pageintegrity.trace.v1.schema.json"),
    join("specs", "TRACE_CONTRACT.md"),
    join("fixtures", "contract", "valid-manifest.json"),
    join("fixtures", "contract", "invalid-manifest.json"),
    ...readdirSync(VALID_DIR)
      .sort()
      .map((f) => join("fixtures", "contract", "valid", f)),
    ...readdirSync(INVALID_DIR)
      .sort()
      .filter((f) => f.endsWith(".json"))
      .map((f) => join("fixtures", "contract", "invalid", f)),
  ];
  const lines = [
    "# P034 PageIntegrity — contract summary hashes",
    "# Contract ID: PI-TRACE-V1-FROZEN-2026-11-27",
    "# Spec version: 1.0.0 (PROJECT_BOOK.md / IMPLEMENTATION_PLAN.md)",
    "# Frozen fields: 36 (PROJECT_BOOK §0.2 has 34 table rows; run.startedAt/finishedAt and run.source.producer/producerVersion are split into separate rows in specs/TRACE_CONTRACT.md §1)",
    "# Recompute: node scripts/test-contract.mjs  (verifies every line below)",
    "# This file hashes itself out: it is NOT listed here.",
    "",
  ];
  for (const rel of hashed) {
    const bytes = readFileSync(join(ROOT, rel));
    lines.push(`${createHash("sha256").update(bytes).digest("hex")}  ${rel}`);
  }
  writeFileSync(join(SPECS_DIR, "CONTRACT_SHA256.txt"), `${lines.join("\n")}\n`, "utf8");

  console.log(`wrote ${Object.keys(valid).length} valid fixtures`);
  console.log(`wrote ${mutations.length + 1} schema-invalid fixtures (+ 2 parse-stage fixtures)`);
  console.log(`wrote specs/CONTRACT_SHA256.txt (${hashed.length} files hashed)`);
}

main();
