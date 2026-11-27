/**
 * Redaction tests (P034-T011, PROJECT_BOOK §7.3).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  buildFingerprintMap,
  displayKey,
  fingerprintLabel,
  maskCursor,
  maskKey,
  sha256HexText,
} from "../../src/web/redact.ts";

describe("redact", () => {
  it("masks keys keeping head and tail only", () => {
    assert.equal(maskKey("id-002"), "•••");
    assert.equal(maskKey("customer-123456789"), "cus•••789");
    assert.equal(maskKey(""), "•••");
  });

  it("labels fingerprints as short sha256: prefixes", () => {
    assert.equal(fingerprintLabel(""), "");
    assert.equal(fingerprintLabel("abcdef0123456789"), "sha256:abcdef012345…");
  });

  it("shows SHA256 cursors as-is and masks PLAIN cursors", () => {
    const digest = "a".repeat(64);
    assert.equal(maskCursor(digest, "SHA256"), digest);
    assert.equal(maskCursor("offset:123456", "PLAIN"), "off•••456");
  });

  it("displayKey follows the redaction mode", () => {
    const fp = "f".repeat(64);
    assert.equal(displayKey("id-002", fp, "retain"), "id-002");
    assert.equal(displayKey("id-002", fp, "mask"), "•••");
    assert.equal(displayKey("customer-123456789", fp, "mask"), "cus•••789");
    assert.equal(displayKey("id-002", fp, "hash"), `sha256:${"f".repeat(12)}…`);
    // Unknown key (not in the trace): only the fingerprint can show.
    assert.equal(displayKey(null, fp, "retain"), `sha256:${"f".repeat(12)}…`);
    assert.equal(displayKey(null, "", "hash"), "");
  });

  it("sha256HexText matches Node crypto, and the fingerprint map resolves keys", async () => {
    const fp = await sha256HexText("id-002");
    assert.equal(fp, createHash("sha256").update("id-002").digest("hex"));
    const map = await buildFingerprintMap(["id-002", "id-003", "id-002"]);
    assert.equal(map.size, 2);
    assert.equal(map.get(fp), "id-002");
  });
});
