/**
 * Tests for src/core/canonicalize.ts (P034-T002, RFC 8785).
 *
 * Every vector in tests/contract/jcs-vectors.json is checked against the
 * hand-derived expected string, and the same vectors are checked by the
 * independent Python implementation (scripts/jcs_parity.py) — the two
 * must agree exactly (see scripts/test-hash.mjs, which runs both).
 *
 * Run with: node --test tests/contract/canonicalize.test.mjs
 * (also via `pnpm test:hash`).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  assertJsonValue,
  canonicalByteSize,
  canonicalizeJson,
  canonicalizeUtf8,
  MAX_CANONICALIZE_DEPTH,
} from "../../src/core/canonicalize.ts";

const VECTORS = JSON.parse(
  readFileSync(new URL("./jcs-vectors.json", import.meta.url), "utf8"),
);

test("RFC 8785 vectors: canonicalizeJson matches the hand-derived expected string", () => {
  assert.ok(Array.isArray(VECTORS.vectors), "vectors file must have a vectors array");
  assert.ok(VECTORS.vectors.length >= 10, "vectors file must hold the RFC 8785 set");
  for (const vector of VECTORS.vectors) {
    assert.equal(
      canonicalizeJson(vector.input),
      vector.expected,
      `vector ${vector.id}: ${vector.note ?? ""}`,
    );
  }
});

test("property order does not change the canonical form", () => {
  const a = { b: 1, a: { d: 4, c: 3 } };
  const b = { a: { c: 3, d: 4 }, b: 1 };
  assert.equal(canonicalizeJson(a), canonicalizeJson(b));
  assert.equal(canonicalizeJson(a), '{"a":{"c":3,"d":4},"b":1}');
});

test("same JSON with different property order produces the same row digest", async () => {
  const { rowSha256 } = await import("../../src/core/hash.ts");
  const first = { id: "x", name: "alpha", value: 10 };
  const reordered = { value: 10, name: "alpha", id: "x" };
  assert.equal(rowSha256(first), rowSha256(reordered));
});

test("canonicalizeUtf8 returns UTF-8 bytes of the canonical form", () => {
  const bytes = canonicalizeUtf8({ π: 3.141592653589793 });
  assert.equal(
    new TextDecoder("utf-8").decode(bytes),
    '{"π":3.141592653589793}',
  );
});

test("canonicalByteSize counts UTF-8 bytes, not UTF-16 code units", () => {
  // '€' is 3 bytes in UTF-8, 1 UTF-16 code unit.
  assert.equal(canonicalByteSize({ s: "€" }), '{"s":"€"}'.length + 2);
  assert.equal(canonicalByteSize({}), 2);
  assert.equal(canonicalByteSize([1, 2, 3]), 7);
});

test("assertJsonValue rejects non-JSON input (fail-closed)", () => {
  for (const bad of [
    undefined,
    () => 1,
    Symbol("x"),
    10n,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ]) {
    assert.throws(() => assertJsonValue(bad), TypeError);
  }
  // -0 is a valid JSON number and canonicalizes to 0.
  assert.doesNotThrow(() => assertJsonValue(-0));
  assert.equal(canonicalizeJson({ n: -0 }), '{"n":0}');
});

test("assertJsonValue rejects cyclic structures and non-plain objects", () => {
  const cyclic = { a: 1 };
  cyclic.self = cyclic;
  assert.throws(() => assertJsonValue(cyclic), TypeError);
  assert.throws(() => assertJsonValue(new Date(0)), TypeError);
  assert.throws(() => assertJsonValue(new Map()), TypeError);
  assert.throws(() => assertJsonValue(new Uint8Array(1)), TypeError);
  // Plain objects and arrays pass, including nested ones.
  assert.doesNotThrow(() => assertJsonValue({ a: [1, { b: null }] }));
});

test("canonicalizeJson rejects undefined/function/symbol members", () => {
  // The pinned canonicalize library silently drops these; the wrapper must not.
  assert.throws(() => canonicalizeJson({ a: undefined }), TypeError);
  assert.throws(() => canonicalizeJson([undefined]), TypeError);
  assert.throws(() => canonicalizeJson({ a: () => 1 }), TypeError);
  assert.throws(() => canonicalizeJson({ a: Symbol("s") }), TypeError);
});

test("canonicalizeJson rejects input deeper than MAX_CANONICALIZE_DEPTH", () => {
  let deep = {};
  let cursor = deep;
  for (let i = 0; i < MAX_CANONICALIZE_DEPTH + 5; i++) {
    cursor.next = {};
    cursor = cursor.next;
  }
  assert.throws(() => canonicalizeJson(deep), TypeError);
});
