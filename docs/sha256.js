/*
 * SHA-256d core + midstate-accelerated header hashing.
 *
 * A block header is 80 bytes. The first 64 bytes (version, prevhash, first 28
 * bytes of the merkle root) never change while a miner rolls the nonce, so we
 * hash that block once and keep the resulting "midstate". Each nonce attempt
 * then costs exactly two compression functions instead of three.
 */

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const IV = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const DIFF1 = 0xffffn << 208n; // 0x00000000ffff0000... (pool difficulty 1)
const TWO256 = 1n << 256n;

export const HEX = '0123456789abcdef';

export function bswap32(x) {
  x >>>= 0;
  return (((x & 0xff) << 24) | ((x & 0xff00) << 8) | ((x >>> 8) & 0xff00) | (x >>> 24)) >>> 0;
}

/** Reverse the bytes inside a 32-bit word (used for display order). */
export const rev32 = bswap32;

function expand(W) {
  for (let t = 16; t < 64; t++) {
    const w15 = W[t - 15];
    const w2 = W[t - 2];
    const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
    const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
    W[t] = (W[t - 16] + s0 + W[t - 7] + s1) | 0;
  }
}

function compress(st, W) {
  let a = st[0], b = st[1], c = st[2], d = st[3];
  let e = st[4], f = st[5], g = st[6], h = st[7];
  for (let t = 0; t < 64; t++) {
    const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
    const ch = (e & f) ^ (~e & g);
    const t1 = (h + S1 + ch + K[t] + W[t]) | 0;
    const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
    const maj = (a & b) ^ (a & c) ^ (b & c);
    const t2 = (S0 + maj) | 0;
    h = g; g = f; f = e; e = (d + t1) | 0;
    d = c; c = b; b = a; a = (t1 + t2) | 0;
  }
  st[0] = (st[0] + a) | 0; st[1] = (st[1] + b) | 0;
  st[2] = (st[2] + c) | 0; st[3] = (st[3] + d) | 0;
  st[4] = (st[4] + e) | 0; st[5] = (st[5] + f) | 0;
  st[6] = (st[6] + g) | 0; st[7] = (st[7] + h) | 0;
}

/** Double SHA-256 of an arbitrary byte array. Returns 32 bytes (digest order). */
export function sha256d(bytes) {
  const len = bytes.length;
  const total = (len + 9 + 63) & ~63;
  const m = new Uint8Array(total);
  m.set(bytes);
  m[len] = 0x80;
  const bits = len * 8;
  const dv = new DataView(m.buffer);
  dv.setUint32(total - 4, bits >>> 0);
  dv.setUint32(total - 8, Math.floor(bits / 4294967296) >>> 0);

  const st = new Uint32Array(IV);
  const W = new Uint32Array(64);
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(off + i * 4);
    expand(W);
    compress(st, W);
  }

  const w2 = new Uint32Array(64);
  for (let i = 0; i < 8; i++) w2[i] = st[i];
  w2[8] = 0x80000000;
  w2[15] = 256;
  expand(w2);
  const s2 = new Uint32Array(IV);
  compress(s2, w2);

  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) odv.setUint32(i * 4, s2[i]);
  return out;
}

/** Midstate after the first (constant) 64 bytes of an 80-byte header. */
export function headerMidstate(h64) {
  const W = new Uint32Array(64);
  for (let i = 0; i < 16; i++) {
    const o = i * 4;
    W[i] = ((h64[o] << 24) | (h64[o + 1] << 16) | (h64[o + 2] << 8) | h64[o + 3]) | 0;
  }
  expand(W);
  const st = new Uint32Array(IV);
  compress(st, W);
  return st;
}

export function hexToBytes(hex) {
  const n = hex.length >> 1;
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

export function bytesToHex(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += HEX[bytes[i] >> 4] + HEX[bytes[i] & 15];
  return s;
}

/** Display (big-endian, block-explorer) hex from a 32-byte digest. */
export function displayHex(digest) {
  let s = '';
  for (let i = 31; i >= 0; i--) s += HEX[digest[i] >> 4] + HEX[digest[i] & 15];
  return s;
}

/** Display hex directly from the 8 digest words produced by the hot loop. */
export function wordsToDisplayHex(st) {
  let s = '';
  for (let i = 7; i >= 0; i--) s += (rev32(st[i]) >>> 0).toString(16).padStart(8, '0');
  return s;
}

export function targetFromDifficulty(diff) {
  if (!(diff > 0)) diff = 1;
  const scale = 1n << 32n;
  const d = BigInt(Math.max(1, Math.round(diff * 4294967296)));
  let t = (DIFF1 * scale) / d;
  if (t >= TWO256) t = TWO256 - 1n;
  return t;
}

/** 256-bit target -> 8 display-order words (most significant first). */
export function targetWordsFromBigInt(t) {
  const w = new Uint32Array(8);
  for (let i = 0; i < 8; i++) {
    w[i] = Number((t >> BigInt(8 * (28 - 4 * i))) & 0xffffffffn) >>> 0;
  }
  return w;
}

/** Difficulty of a hash given as a display-order hex string. */
export function difficultyOfHash(displayHashHex) {
  const h = BigInt('0x' + displayHashHex);
  if (h === 0n) return Infinity;
  return Number((DIFF1 * (1n << 32n)) / h) / 4294967296;
}

/**
 * Reusable per-worker hasher. One instance mines one job at a time.
 */
export class Hasher {
  constructor() {
    this.mid = new Uint32Array(8);
    this.w = new Uint32Array(64);
    this.st = new Uint32Array(8);
    this.w2 = new Uint32Array(64);
    this.st2 = new Uint32Array(8);
    this.target = new Uint32Array(8);
    this.found = new Uint32Array(8);
  }

  /**
   * @param {Uint32Array} mid    midstate of header bytes 0..63
   * @param {Uint8Array} tail16  header bytes 64..79, nonce slot zeroed
   * @param {Uint32Array} target 8 display-order target words
   */
  setJob(mid, tail16, target) {
    this.mid.set(mid);
    const W = this.w;
    for (let i = 0; i < 4; i++) {
      const o = i * 4;
      W[i] = ((tail16[o] << 24) | (tail16[o + 1] << 16) | (tail16[o + 2] << 8) | tail16[o + 3]) | 0;
    }
    W[4] = 0x80000000;
    for (let i = 5; i < 15; i++) W[i] = 0;
    W[15] = 640;
    this.target.set(target);
  }

  /** Mine nonces [start, end). Returns the winning nonce, or -1. */
  mine(start, end) {
    const W = this.w, st = this.st, w2 = this.w2, st2 = this.st2;
    const T = this.target, mid = this.mid;
    for (let n = start; n < end; n++) {
      W[3] = bswap32(n);
      expand(W);

      st.set(mid);
      compress(st, W);

      for (let i = 0; i < 8; i++) w2[i] = st[i];
      w2[8] = 0x80000000;
      for (let i = 9; i < 15; i++) w2[i] = 0;
      w2[15] = 256;
      expand(w2);

      st2.set(IV);
      compress(st2, w2);

      const d0 = rev32(st2[7]);
      if (d0 < T[0]) {
        this.found.set(st2);
        return n;
      }
      if (d0 === T[0] && this._rest(st2)) {
        this.found.set(st2);
        return n;
      }
    }
    return -1;
  }

  _rest(st2) {
    const T = this.target;
    for (let i = 1; i < 8; i++) {
      const d = rev32(st2[7 - i]);
      if (d < T[i]) return true;
      if (d > T[i]) return false;
    }
    return true;
  }
}
