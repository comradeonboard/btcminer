import test from 'node:test';
import assert from 'node:assert/strict';

import {
  sha256d,
  headerMidstate,
  hexToBytes,
  displayHex,
  wordsToDisplayHex,
  Hasher,
  targetFromDifficulty,
  targetWordsFromBigInt,
  difficultyOfHash,
} from '../docs/sha256.js';

const GENESIS_HEADER =
  '01000000' +
  '00'.repeat(32) +
  '3ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a' +
  '29ab5f49' +
  'ffff001d' +
  '1dac2b7c';

const GENESIS_HASH = '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f';
const GENESIS_NONCE = 0x7c2bac1d;

test('sha256d of the genesis header matches the genesis block hash', () => {
  const header = hexToBytes(GENESIS_HEADER);
  assert.equal(header.length, 80);
  assert.equal(displayHex(sha256d(header)), GENESIS_HASH);
});

test('midstate fast path reproduces the same hash', () => {
  const header = hexToBytes(GENESIS_HEADER);
  const mid = headerMidstate(header.slice(0, 64));

  const hasher = new Hasher();
  // An all-ones target makes the first candidate a "share", so we can inspect it.
  const anyTarget = new Uint32Array(8).fill(0xffffffff);
  hasher.setJob(mid, header.slice(64, 80), anyTarget);

  const nonce = hasher.mine(GENESIS_NONCE, GENESIS_NONCE + 1);
  assert.equal(nonce, GENESIS_NONCE);
  assert.equal(wordsToDisplayHex(hasher.found), GENESIS_HASH);
});

test('difficulty 1 target is the classic diff1 target', () => {
  const t = targetFromDifficulty(1);
  assert.equal(t.toString(16), 'ffff' + '0'.repeat(52));
});

test('hash equal to the target is accepted', () => {
  const header = hexToBytes(GENESIS_HEADER);
  const mid = headerMidstate(header.slice(0, 64));
  const hasher = new Hasher();
  const genesisHash = BigInt('0x' + GENESIS_HASH);
  hasher.setJob(mid, header.slice(64, 80), targetWordsFromBigInt(genesisHash));
  assert.equal(hasher.mine(GENESIS_NONCE, GENESIS_NONCE + 1), GENESIS_NONCE);
});

test('hash above the target is rejected', () => {
  const header = hexToBytes(GENESIS_HEADER);
  const mid = headerMidstate(header.slice(0, 64));
  const hasher = new Hasher();
  const justBelow = BigInt('0x' + GENESIS_HASH) - 1n;
  hasher.setJob(mid, header.slice(64, 80), targetWordsFromBigInt(justBelow));
  assert.equal(hasher.mine(GENESIS_NONCE, GENESIS_NONCE + 1), -1);
});

test('difficultyOfHash round-trips with targetFromDifficulty', () => {
  const diff = 4096;
  const target = targetFromDifficulty(diff);
  const hex = target.toString(16).padStart(64, '0');
  const back = difficultyOfHash(hex);
  assert.ok(Math.abs(back - diff) / diff < 1e-6, `expected ~${diff}, got ${back}`);
});
