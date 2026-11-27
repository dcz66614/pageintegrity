/**
 * Tests for src/core/hash.ts (P034-T002, PROJECT_BOOK §0.2, §8.1).
 *
 * Ground truth: the T001 fixture digests in tests/contract/jcs-vectors.json
 * (computed by the T001 fixture generator and independently reproduced in
 * Python by the T001 reviewer). The same digests are re-checked by the
 * independent Python implementation in scripts/jcs_parity.py.
 *
 * Run with: node --test tests/contract/hash.test.mjs
 * (also via `pnpm test:hash`).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  computePageSha256,
  isLowercaseSha256Hex,
  pageSha256,
  rowSha256,
  sha256Hex,
  SHA256_HEX_PATTERN,
} from "../../src/core/hash.ts";

const VECTORS = JSON.parse(
  readFileSync(new URL("./jcs-vectors.json", import.meta.url), "utf8"),
);

test("sha256Hex matches the known empty-string digest", () => {
  assert.equal(
    sha256Hex(""),
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  );
  assert.equal(
    sha256Hex(new TextEncoder().encode("abc")),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
});

test("isLowercaseSha256Hex accepts only lowercase 64-hex", () => {
  assert.equal(isLowercaseSha256Hex("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"), true);
  assert.equal(isLowercaseSha256Hex("E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855"), false);
  assert.equal(isLowercaseSha256Hex("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b85"), false);
  assert.equal(isLowercaseSha256Hex("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b85g"), false);
  assert.equal(isLowercaseSha256Hex(""), false);
  assert.equal(isLowercaseSha256Hex(123), false);
  assert.equal(isLowercaseSha256Hex(null), false);
  assert.match("a".repeat(64), SHA256_HEX_PATTERN);
});

test("rowSha256 and pageSha256 reproduce the T001 fixture digests", () => {
  const { rawRecords, expected } = VECTORS.fixtureDigests;
  for (const pageName of ["page0", "page1"]) {
    const records = rawRecords[pageName];
    const pairs = records.map((record) => {
      const digest = rowSha256(record);
      assert.equal(
        digest,
        expected[pageName].rowSha256[record.id],
        `${pageName} rowSha256(${record.id})`,
      );
      assert.match(digest, SHA256_HEX_PATTERN);
      return { key: record.id, rowSha256: digest };
    });
    const pageDigest = pageSha256(pairs);
    assert.equal(pageDigest, expected[pageName].pageSha256, `${pageName} pageSha256`);
    assert.match(pageDigest, SHA256_HEX_PATTERN);
  }
});

test("computePageSha256 recomputes a page's digest from its own records", () => {
  const fixture = JSON.parse(
    readFileSync(
      new URL("../../fixtures/contract/valid/valid-minimal.json", import.meta.url),
      "utf8",
    ),
  );
  for (const page of fixture.pages) {
    assert.equal(computePageSha256(page), page.pageSha256);
  }
});

test("pageSha256 is order-sensitive and uses objects, not tuples", () => {
  const a = pageSha256([
    { key: "id-001", rowSha256: "0".repeat(64) },
    { key: "id-002", rowSha256: "1".repeat(64) },
  ]);
  const swapped = pageSha256([
    { key: "id-002", rowSha256: "1".repeat(64) },
    { key: "id-001", rowSha256: "0".repeat(64) },
  ]);
  assert.notEqual(a, swapped, "page order must change the digest");
  // The encoding is JCS of [{key,rowSha256},...]; a tuple encoding would differ.
  assert.equal(
    a,
    sha256Hex(
      '[{"key":"id-001","rowSha256":"' +
        "0".repeat(64) +
        '"},{"key":"id-002","rowSha256":"' +
        "1".repeat(64) +
        '"}]',
    ),
  );
});

test("digest comparison is exact string equality: case matters", () => {
  const digest = rowSha256({ id: "x" });
  assert.notEqual(digest, digest.toUpperCase());
  assert.equal(digest, digest.toLowerCase());
});
