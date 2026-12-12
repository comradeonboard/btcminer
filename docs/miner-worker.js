/*
 * Mining worker.
 *
 * Receives a prepared job (midstate + tail + target + a disjoint nonce range)
 * from the page and grinds nonces in short time slices so it can react to new
 * jobs and stop requests. Reports hashrate samples and any nonce whose
 * double-SHA256 beats the target.
 */

import {
  Hasher,
  headerMidstate,
  targetWordsFromBigInt,
  wordsToDisplayHex,
} from './sha256.js';

const SLICE_MS = 80;
const NONCES_PER_CHUNK = 12000;
const MAX_NONCE = 0x100000000;

const hasher = new Hasher();

let running = false;
let job = null;
let generation = 0;
let nonce = 0;
let limit = MAX_NONCE;
let pendingHashes = 0;
let lastReport = 0;
let loopTimer = null;

function schedule() {
  if (loopTimer === null) loopTimer = setTimeout(tick, 0);
}

function stopLoop() {
  running = false;
  if (loopTimer !== null) {
    clearTimeout(loopTimer);
    loopTimer = null;
  }
}

function flushStats(force) {
  const now = performance.now();
  if (force || now - lastReport >= 400) {
    if (pendingHashes > 0) {
      postMessage({ type: 'hashrate', hashes: pendingHashes, elapsed: now - lastReport, nonce });
      pendingHashes = 0;
    }
    lastReport = now;
  }
}

function tick() {
  loopTimer = null;
  if (!running || !job) return;

  const gen = generation;
  const started = performance.now();

  while (performance.now() - started < SLICE_MS) {
    if (generation !== gen) {
      // A new job arrived while we were busy.
      flushStats(false);
      schedule();
      return;
    }
    const start = nonce;
    const end = Math.min(start + NONCES_PER_CHUNK, limit);
    if (start >= end) break;

    const found = hasher.mine(start, end);
    const done = found >= 0 ? found - start + 1 : end - start;
    pendingHashes += done;

    if (found >= 0) {
      nonce = found + 1;
      postMessage({
        type: 'share',
        nonce: found,
        hash: wordsToDisplayHex(hasher.found),
        jobId: job.jobId,
        extranonce2: job.extranonce2,
        ntime: job.ntime,
        difficulty: job.difficulty,
      });
      if (nonce >= limit) break;
    } else {
      nonce = end;
    }

    if (nonce >= limit) break;
  }

  flushStats(false);

  if (nonce >= limit) {
    running = false;
    postMessage({ type: 'exhausted', jobId: job.jobId, workerIndex: job.workerIndex });
    return;
  }

  if (running) schedule();
  else flushStats(true);
}

self.onmessage = (ev) => {
  const msg = ev.data || {};

  if (msg.type === 'job') {
    const header64 = new Uint8Array(msg.header64);
    const tail16 = new Uint8Array(msg.tail16);
    const target = targetWordsFromBigInt(BigInt(msg.target));

    job = {
      jobId: msg.jobId,
      extranonce2: msg.extranonce2,
      ntime: msg.ntime,
      difficulty: msg.difficulty,
      workerIndex: msg.workerIndex,
    };
    hasher.setJob(headerMidstate(header64), tail16, target);
    generation++;
    nonce = Number.isFinite(msg.nonceStart) ? msg.nonceStart : 0;
    limit = Number.isFinite(msg.nonceEnd) ? msg.nonceEnd : MAX_NONCE;
    running = true;
    lastReport = performance.now();
    flushStats(true);
    schedule();
    return;
  }

  if (msg.type === 'stop') {
    flushStats(true);
    stopLoop();
    return;
  }

  if (msg.type === 'reset') {
    generation++;
    nonce = 0;
  }
};
