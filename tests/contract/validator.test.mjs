/**
 * Tests for src/contract/validator.ts and src/contract/parse.ts (P034-T002).
 *
 * The base trace is fixtures/contract/valid/valid-minimal.json (T001 Golden,
 * read-only — never modified by these tests). Mutations recompute
 * pageSha256 with src/core/hash.ts where the mutation keeps the page valid,
 * so each test isolates exactly one failure.
 *
 * Run with: node --test tests/contract/validator.test.mjs
 * (also via `pnpm test:hash` and `pnpm test:contract`).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  validateTrace,
  validateTraceBytes,
  validateTraceText,
  validateOutputSize,
  checkCanonicalRecordSize,
  scanPlainCursor,
} from "../../src/contract/validator.ts";
import { parseJsonStrict } from "../../src/contract/parse.ts";
import { computePageSha256 } from "../../src/core/hash.ts";

function loadValidMinimal() {
  return JSON.parse(
    readFileSync(
      new URL("../../fixtures/contract/valid/valid-minimal.json", import.meta.url),
      "utf8",
    ),
  );
}

/** Deep-clone the fixture and re-digest every page (keeps it valid). */
function freshTrace() {
  const trace = loadValidMinimal();
  for (const page of trace.pages) {
    page.pageSha256 = computePageSha256(page);
  }
  return trace;
}

function codes(result) {
  return result.errors.map((e) => e.code);
}

test("valid-minimal fixture validates clean (all premises PASS)", () => {
  const result = validateTrace(loadValidMinimal());
  assert.equal(result.valid, true, JSON.stringify(result.errors));
  assert.deepEqual(result.errors, []);
  assert.equal(result.counts.pageCount, 2);
  assert.equal(result.counts.pageRecordCount, 3);
  const premises = Object.fromEntries(
    result.premises.map((p) => [p.conditionId, p.status]),
  );
  assert.equal(premises["scope.sha256-present"], "PASS");
  assert.equal(premises["expectedTotal.value-present"], "PASS");
  assert.equal(premises["expectedTotal.basis-source-count"], "PASS");
  assert.equal(premises["snapshot.id-present"], "PASS");
  assert.equal(premises["snapshot.kind-known"], "PASS");
  assert.equal(premises["key.present"], "PASS");
  assert.equal(premises["key.uniqueWithinSnapshot"], "PASS");
  assert.equal(premises["key.uniquenessBasis-trusted"], "PASS");
  assert.equal(premises["capture.mode-instrumented"], "PASS");
  assert.equal(premises["pages.recordsCaptured-all"], "PASS");
});

test("validateTraceText and validateTraceBytes accept the fixture text", () => {
  const text = readFileSync(
    new URL("../../fixtures/contract/valid/valid-minimal.json", import.meta.url),
    "utf8",
  );
  assert.equal(validateTraceText(text).valid, true);
  assert.equal(
    validateTraceBytes(new TextEncoder().encode(text)).valid,
    true,
  );
});

test("schema violations are INVALID_INPUT (SCHEMA_VIOLATION)", () => {
  const missingKey = freshTrace();
  delete missingKey.key;
  const r1 = validateTrace(missingKey);
  assert.equal(r1.valid, false);
  assert.ok(codes(r1).includes("SCHEMA_VIOLATION"));

  const badEnum = freshTrace();
  badEnum.pages[0].hasMore = "yes";
  const r2 = validateTrace(badEnum);
  assert.equal(r2.valid, false);
  assert.ok(codes(r2).includes("SCHEMA_VIOLATION"));

  // Uppercase digests are rejected at the schema layer (lowercase-only).
  const upper = freshTrace();
  upper.pages[0].pageSha256 = upper.pages[0].pageSha256.toUpperCase();
  const r3 = validateTrace(upper);
  assert.equal(r3.valid, false);
  assert.ok(codes(r3).includes("SCHEMA_VIOLATION"));

  const upperRow = freshTrace();
  upperRow.pages[0].records[0].rowSha256 =
    upperRow.pages[0].records[0].rowSha256.toUpperCase();
  const r4 = validateTrace(upperRow);
  assert.equal(r4.valid, false);
  assert.ok(codes(r4).includes("SCHEMA_VIOLATION"));
});

test("finishedAt before startedAt is FINISHED_BEFORE_STARTED", () => {
  const trace = freshTrace();
  trace.run.finishedAt = "2026-11-27T01:00:00.000Z";
  trace.run.startedAt = "2026-11-27T02:00:00.000Z";
  const result = validateTrace(trace);
  assert.equal(result.valid, false);
  assert.ok(codes(result).includes("FINISHED_BEFORE_STARTED"));
  const finding = result.errors.find((e) => e.code === "FINISHED_BEFORE_STARTED");
  assert.equal(finding.fieldPath, "/run/finishedAt");
});

test("pageSha256 mismatch is PAGE_SHA256_MISMATCH with expected/actual", () => {
  const trace = freshTrace();
  // Change a row digest without recomputing the page digest.
  trace.pages[0].records[0].rowSha256 = "f".repeat(64);
  const result = validateTrace(trace);
  assert.equal(result.valid, false);
  assert.ok(codes(result).includes("PAGE_SHA256_MISMATCH"));
  const finding = result.errors.find((e) => e.code === "PAGE_SHA256_MISMATCH");
  assert.equal(finding.pageIndex, 0);
  assert.equal(finding.fieldPath, "/pages/0/pageSha256");
  assert.equal(finding.expected, trace.pages[0].pageSha256);
  assert.notEqual(finding.actual, finding.expected);
});

test("captured page with null pageSha256 is PAGE_SHA256_MISSING", () => {
  const trace = freshTrace();
  trace.pages[0].pageSha256 = null;
  const result = validateTrace(trace);
  assert.equal(result.valid, false);
  assert.ok(codes(result).includes("PAGE_SHA256_MISSING"));
});

test("uncaptured page with a digest is PAGE_SHA256_UNEXPECTED", () => {
  const trace = freshTrace();
  trace.pages[0].recordsCaptured = false;
  trace.pages[0].records = [];
  trace.pages[0].pageSha256 = "0".repeat(64);
  const result = validateTrace(trace);
  assert.equal(result.valid, false);
  assert.ok(codes(result).includes("PAGE_SHA256_UNEXPECTED"));
});

test("uncaptured page with null pageSha256 is valid input", () => {
  const trace = freshTrace();
  trace.pages[0].recordsCaptured = false;
  trace.pages[0].records = [];
  trace.pages[0].pageSha256 = null;
  const result = validateTrace(trace);
  assert.equal(result.valid, true, JSON.stringify(result.errors));
  const premises = Object.fromEntries(
    result.premises.map((p) => [p.conditionId, p.status]),
  );
  assert.equal(premises["pages.recordsCaptured-all"], "FAIL");
});

test("missing scope.sha256 is a premise gap, not an error (decision 10)", () => {
  const trace = freshTrace();
  delete trace.scope.sha256;
  const result = validateTrace(trace);
  assert.equal(result.valid, true, JSON.stringify(result.errors));
  const premise = result.premises.find(
    (p) => p.conditionId === "scope.sha256-present",
  );
  assert.equal(premise.status, "FAIL");
  assert.deepEqual(premise.evidenceRefs, []);
  // A missing fingerprint is never treated as equal to the others.
  assert.ok(!result.errors.some((e) => e.code === "PAGE_SHA256_MISMATCH"));
});

test("PLAIN cursor credential/URL scanning (F5 carry-forward)", () => {
  // NOTE: page 0's requestCursor must be null (first-page rule), so all
  // requestCursor mutations use page 1; returnCursor mutations use page 0.
  // Protocol-relative URL — the schema does NOT catch this; the validator must.
  const proto = freshTrace();
  proto.pages[1].requestCursor = { encoding: "PLAIN", value: "//evil.com/x" };
  const r1 = validateTrace(proto);
  assert.equal(r1.valid, false);
  assert.ok(codes(r1).includes("CURSOR_CREDENTIAL"));
  const protoFinding = r1.errors.find((e) => e.code === "CURSOR_CREDENTIAL");
  assert.equal(protoFinding.pageIndex, 1);
  assert.equal(protoFinding.fieldPath, "/pages/1/requestCursor/value");

  // The same value in page 0's returnCursor is also rejected.
  const protoReturn = freshTrace();
  protoReturn.pages[0].returnCursor = { encoding: "PLAIN", value: "//evil.com/x" };
  const r1b = validateTrace(protoReturn);
  assert.equal(r1b.valid, false);
  assert.ok(codes(r1b).includes("CURSOR_CREDENTIAL"));

  // Full scheme URLs are rejected by the schema itself (cursorRef §0.2),
  // so they surface as SCHEMA_VIOLATION and never reach the validator's
  // scanner — they are still rejected, just at the earlier layer (D1).
  const schemaRejected = [
    "https://example.com/page?cursor=2",
    "http://internal/api",
    "ftp://files/x",
  ];
  for (const value of schemaRejected) {
    const trace = freshTrace();
    trace.pages[1].requestCursor = { encoding: "PLAIN", value };
    const result = validateTrace(trace);
    assert.equal(result.valid, false, `PLAIN cursor ${JSON.stringify(value)} must be rejected`);
    assert.ok(codes(result).includes("SCHEMA_VIOLATION"));
    assert.ok(!codes(result).includes("CURSOR_CREDENTIAL"));
  }

  // These pass the schema and must be caught by the validator's scanner.
  const badValues = [
    "Authorization: Bearer abc",
    "Cookie: session=1",
    "my-secret-value",
    "password=hunter2",
    "?api_key=abc123",
    "?access_token=xyz",
    "Bearer abcdef",
  ];
  for (const value of badValues) {
    const trace = freshTrace();
    trace.pages[1].requestCursor = { encoding: "PLAIN", value };
    const result = validateTrace(trace);
    assert.equal(result.valid, false, `PLAIN cursor ${JSON.stringify(value)} must be rejected`);
    assert.ok(codes(result).includes("CURSOR_CREDENTIAL"));
  }

  // Opaque tokens pass; a bare "token" word with no credential syntax passes.
  const goodValues = ["offset:2", "cursor-abc-123", "token", "page-3", "abc123=="];
  for (const value of goodValues) {
    const trace = freshTrace();
    trace.pages[1].requestCursor = { encoding: "PLAIN", value };
    const result = validateTrace(trace);
    assert.equal(result.valid, true, `PLAIN cursor ${JSON.stringify(value)} must pass: ${JSON.stringify(result.errors)}`);
  }

  // SHA256 cursors are opaque digests and are never scanned.
  const trace = freshTrace();
  trace.pages[1].requestCursor = {
    encoding: "SHA256",
    value: "a".repeat(64),
  };
  assert.equal(validateTrace(trace).valid, true);

  // scanPlainCursor is directly testable and reports the page index.
  const finding = scanPlainCursor("//evil.com/x", "/pages/0/requestCursor/value", 0);
  assert.equal(finding.code, "CURSOR_CREDENTIAL");
  assert.equal(finding.pageIndex, 0);
  assert.equal(scanPlainCursor("offset:2", "/pages/0/requestCursor/value", 0), null);
});

test("cross-page record total over 100,000 is TOTAL_RECORDS_EXCEEDED", () => {
  const trace = freshTrace();
  // 100,001 records across two pages, each page re-digested.
  const mk = (start, count) =>
    Array.from({ length: count }, (_, i) => ({
      key: `k-${start + i}`,
      rowSha256: "a".repeat(64),
    }));
  trace.pages[0].records = mk(0, 50001);
  trace.pages[1].records = mk(50001, 50000);
  for (const page of trace.pages) {
    page.pageSha256 = computePageSha256(page);
  }
  const result = validateTrace(trace);
  assert.equal(result.valid, false);
  assert.ok(codes(result).includes("TOTAL_RECORDS_EXCEEDED"));
  assert.equal(result.counts.pageRecordCount, 100001);
});

test("parse layer: duplicate properties are rejected with a path", () => {
  const text = '{"a": 1, "a": 2}';
  const parsed = parseJsonStrict(text);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error.code, "DUPLICATE_PROPERTY");
  assert.equal(parsed.error.path, "/a");

  const traceText = readFileSync(
    new URL("../../fixtures/contract/valid/valid-minimal.json", import.meta.url),
    "utf8",
  );
  // Duplicate a nested property: inject a second "index" into page 0.
  const dup = traceText.replace(
    '"index": 0,',
    '"index": 0, "index": 0,',
  );
  const result = validateTraceText(dup);
  assert.equal(result.valid, false);
  assert.ok(codes(result).includes("DUPLICATE_PROPERTY"));
  const finding = result.errors.find((e) => e.code === "DUPLICATE_PROPERTY");
  assert.equal(finding.fieldPath, "/pages/0/index");
});

test("parse layer: malformed JSON, trailing content, BOM, lone surrogates", () => {
  const cases = [
    ["{not json", "PARSE_ERROR"],
    ['{"a": 1} extra', "PARSE_ERROR"],
    ["\uFEFF{\"a\": 1}", "PARSE_ERROR"],
    ['{"a": "\\ud800"}', "PARSE_ERROR"],
    ['{"a": "\\udc00"}', "PARSE_ERROR"],
    ['{"a": 1e999}', "PARSE_ERROR"],
    ['{"a": "\\x"}', "PARSE_ERROR"],
    ['{"a": }', "PARSE_ERROR"],
    ["", "PARSE_ERROR"],
  ];
  for (const [text, code] of cases) {
    const result = validateTraceText(text);
    assert.equal(result.valid, false, JSON.stringify(text));
    assert.ok(codes(result).includes(code), `${JSON.stringify(text)} -> ${codes(result)}`);
  }
  // Well-formed surrogate pairs are accepted.
  assert.equal(parseJsonStrict('{"a": "\\ud83d\\ude00"}').ok, true);
  assert.equal(parseJsonStrict('{"a": "😀"}').ok, true);
  // Invalid UTF-8 bytes are rejected.
  const badUtf8 = validateTraceBytes(new Uint8Array([0xff, 0xfe, 0xfd]));
  assert.equal(badUtf8.valid, false);
  assert.ok(codes(badUtf8).includes("PARSE_ERROR"));
});

test("parse layer: over-deep nesting is rejected", () => {
  const depth = 150;
  const deep = "[".repeat(depth) + "]".repeat(depth);
  const result = validateTraceText(deep);
  assert.equal(result.valid, false);
  assert.ok(codes(result).includes("MAX_DEPTH_EXCEEDED"));
  // 99-deep nesting parses fine (limit is 100 containers).
  const ok = "[".repeat(99) + "]".repeat(99);
  assert.equal(parseJsonStrict(ok).ok, true);
});

test("parse layer: a single string over 1 MiB is rejected", () => {
  const big = "x".repeat(1024 * 1024 + 1);
  const result = validateTraceText(JSON.stringify({ a: big }));
  assert.equal(result.valid, false);
  assert.ok(codes(result).includes("FIELD_TOO_LARGE"));
});

test("output size check: 128 MiB limit", () => {
  const ok = validateOutputSize(new Uint8Array(128 * 1024 * 1024));
  assert.equal(ok.withinLimit, true);
  assert.equal(ok.bytes, 128 * 1024 * 1024);
  assert.equal(ok.error, undefined);
  const over = validateOutputSize(new Uint8Array(128 * 1024 * 1024 + 1));
  assert.equal(over.withinLimit, false);
  assert.equal(over.error.code, "OUTPUT_TOO_LARGE");
});

test("canonical record size check: 1 MiB limit", () => {
  const small = checkCanonicalRecordSize({ id: "x", value: 1 });
  assert.equal(small.withinLimit, true);
  assert.ok(small.bytes > 0 && small.bytes < 1024);
  const big = checkCanonicalRecordSize({ s: "x".repeat(1024 * 1024) });
  assert.equal(big.withinLimit, false);
  assert.ok(big.bytes > 1024 * 1024);
});
