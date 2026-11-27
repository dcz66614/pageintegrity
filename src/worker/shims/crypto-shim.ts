/**
 * Browser shim for `node:crypto` (P034-T011).
 *
 * The frozen core (`src/core/hash.ts`) imports `createHash` from
 * `node:crypto`, which does not exist in a browser worker. This shim
 * provides the exact subset the core uses — `createHash("sha256")`
 * with `.update(string | Uint8Array)` and `.digest("hex")` — as a
 * self-contained synchronous SHA-256 (FIPS 180-4). No verdict, JCS or
 * validation logic lives here: the shim only replaces the hash
 * primitive, exactly as a bundler polyfill would. Its output is
 * verified byte-for-byte against Node's `crypto` in `tests/web/`
 * (`crypto-shim.test.ts`, NIST vectors + random buffers + the T002
 * JCS hash vectors).
 *
 * Only erasable TypeScript syntax is used.
 */

const K: ReadonlyArray<number> = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

const H0: ReadonlyArray<number> = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
  0x1f83d9ab, 0x5be0cd19,
];

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

/** Synchronous SHA-256 over whole input buffers (no streaming state). */
export function sha256Sync(data: Uint8Array): Uint8Array {
  const bitLen = data.length * 8;
  // Padding: 0x80, zeroes, 64-bit big-endian length. Total length is a
  // multiple of 64 bytes.
  const paddedLen = (((data.length + 9 + 63) >> 6) << 6) as number;
  const padded = new Uint8Array(paddedLen);
  padded.set(data, 0);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  // 64-bit length: high 32 bits then low 32 bits (inputs here are far
  // below 2^32 bits, so the high word is 0).
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = H0[0] as number;
  let h1 = H0[1] as number;
  let h2 = H0[2] as number;
  let h3 = H0[3] as number;
  let h4 = H0[4] as number;
  let h5 = H0[5] as number;
  let h6 = H0[6] as number;
  let h7 = H0[7] as number;
  const w = new Array<number>(64);

  for (let off = 0; off < paddedLen; off += 64) {
    for (let t = 0; t < 16; t++) {
      w[t] = view.getUint32(off + t * 4, false) as number;
    }
    for (let t = 16; t < 64; t++) {
      const s0 = rotr(w[t - 15] as number, 7) ^ rotr(w[t - 15] as number, 18) ^ ((w[t - 15] as number) >>> 3);
      const s1 = rotr(w[t - 2] as number, 17) ^ rotr(w[t - 2] as number, 19) ^ ((w[t - 2] as number) >>> 10);
      w[t] = (((w[t - 16] as number) + s0 + (w[t - 7] as number) + s1) | 0) as number;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let t = 0; t < 64; t++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + (K[t] as number) + (w[t] as number)) | 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) | 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) | 0;
    }
    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
    h5 = (h5 + f) | 0;
    h6 = (h6 + g) | 0;
    h7 = (h7 + h) | 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  const hs = [h0, h1, h2, h3, h4, h5, h6, h7];
  for (let i = 0; i < 8; i++) {
    outView.setUint32(i * 4, hs[i] as number, false);
  }
  return out;
}

function toHex(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) {
    s += (bytes[i] as number).toString(16).padStart(2, "0");
  }
  return s;
}

function toBytes(data: string | Uint8Array): Uint8Array {
  return typeof data === "string" ? new TextEncoder().encode(data) : data;
}

/** Minimal `Hash` subset: `update` + `digest("hex")`. */
export interface BrowserHash {
  update(data: string | Uint8Array): BrowserHash;
  digest(encoding?: "hex"): string | Uint8Array;
}

/**
 * `createHash` for the browser worker. Only `sha256` is supported —
 * the core uses nothing else. `update` accumulates; `digest` is
 * final (a second `digest` call throws, matching Node's behaviour of
 * refusing reuse after finalisation in practice for this subset).
 */
export function createHash(algorithm: string): BrowserHash {
  if (algorithm !== "sha256") {
    throw new Error(
      `browser crypto shim: unsupported algorithm "${algorithm}" (only sha256)`,
    );
  }
  const chunks: Array<Uint8Array> = [];
  let done = false;
  const hash: BrowserHash = {
    update(data: string | Uint8Array): BrowserHash {
      if (done) {
        throw new Error("browser crypto shim: update after digest");
      }
      chunks.push(toBytes(data));
      return hash;
    },
    digest(encoding?: "hex"): string | Uint8Array {
      if (done) {
        throw new Error("browser crypto shim: digest called twice");
      }
      done = true;
      let total = 0;
      for (const c of chunks) total += c.length;
      const all = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        all.set(c, off);
        off += c.length;
      }
      const out = sha256Sync(all);
      if (encoding === undefined) return out;
      if (encoding === "hex") return toHex(out);
      throw new Error(
        `browser crypto shim: unsupported digest encoding "${encoding}"`,
      );
    },
  };
  return hash;
}
