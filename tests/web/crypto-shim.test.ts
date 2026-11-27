/**
 * Crypto-shim tests (P034-T011): the browser SHA-256 shim must agree
 * byte-for-byte with Node's `crypto`, because the worker runs the
 * frozen core with it (every row/page digest flows through it).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createHash as shimCreateHash, sha256Sync } from "../../src/worker/shims/crypto-shim.ts";
import { canonicalizeJson } from "../../src/core/canonicalize.ts";

function nodeHex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

describe("crypto shim", () => {
  it("matches Node on NIST vectors", () => {
    const vectors: Array<[string, string]> = [
      ["", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
      ["abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
      [
        "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
        "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
      ],
      ["a".repeat(1_000_000), "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"],
    ];
    for (const [input, expected] of vectors) {
      assert.equal(shimCreateHash("sha256").update(input).digest("hex"), expected);
      assert.equal(nodeHex(input), expected);
    }
  });

  it("matches Node on random buffers, including multi-update", () => {
    for (let i = 0; i < 25; i++) {
      const len = Math.floor(Math.random() * 5000);
      const buf = randomBytes(len);
      assert.equal(shimCreateHash("sha256").update(buf).digest("hex"), nodeHex(buf));
      // Split updates must give the same digest.
      const mid = Math.floor(len / 2);
      const split = shimCreateHash("sha256")
        .update(buf.subarray(0, mid))
        .update(buf.subarray(mid))
        .digest("hex");
      assert.equal(split, nodeHex(buf));
      // Raw digest bytes agree too.
      const raw = shimCreateHash("sha256").update(buf).digest();
      assert.deepEqual(Buffer.from(raw as Uint8Array), createHash("sha256").update(buf).digest());
    }
  });

  it("matches Node on the T002 JCS hash vectors", () => {
    const doc = JSON.parse(
      readFileSync(new URL("../../tests/contract/jcs-vectors.json", import.meta.url), "utf8"),
    ) as { vectors: Array<{ input: unknown; expected: string }> };
    const vectors = doc.vectors;
    assert.ok(vectors.length >= 18, `expected >= 18 JCS vectors, got ${vectors.length}`);
    for (const v of vectors) {
      const canonical = canonicalizeJson(v.input);
      assert.equal(canonical, v.expected);
      assert.equal(sha256Sync(new TextEncoder().encode(canonical)).length, 32);
      assert.equal(
        shimCreateHash("sha256").update(canonical).digest("hex"),
        nodeHex(canonical),
      );
    }
  });

  it("rejects unsupported algorithms and double digest", () => {
    assert.throws(() => shimCreateHash("md5"), /only sha256/);
    const h = shimCreateHash("sha256").update("x");
    h.digest("hex");
    assert.throws(() => h.digest("hex"), /digest called twice/);
    assert.throws(() => h.update("y"), /update after digest/);
  });
});
