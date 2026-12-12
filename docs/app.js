import {
  sha256d,
  hexToBytes,
  bytesToHex,
  difficultyOfHash,
  targetFromDifficulty,
} from './sha256.js';

const $ = (sel) => document.querySelector(sel);

const MAX_NONCE = 0x100000000;
const DIFFICULTY_EXP = (v) => Math.pow(10, Number(v));

const state = {
  mode: 'demo',
  running: false,
  workers: [],
  threadCount: Math.min(4, navigator.hardwareConcurrency || 2),
  startedAt: 0,
  totalHashes: 0,
  sessions: 0,
  rejected: 0,
  bestShare: 0,
  rate: 0,
  samples: [],
  nonce: 0,
  header: null,
  job: null,
  lastDispatch: null,
  pool: {
    en1: null,
    en2Size: 4,
    en2Counter: 0,
    difficulty: 1,
    lastNotify: null,
  },
  demo: {
    height: 840000,
    lastHash: '00'.repeat(32),
    difficulty: 0.0005,
    blocks: [],
    jobCounter: 0,
    found: 0,
  },
};

const demo = state.demo;
const pool = state.pool;

/* ------------------------------------------------------------------ */
/* Header construction                                                 */
/* ------------------------------------------------------------------ */

/** Write 4 bytes of an 8-char big-endian hex word in little-endian order. */
function writeWordLE(out, offset, hex) {
  for (let i = 0; i < 4; i++) {
    out[offset + i] = parseInt(hex.substr(2 * (3 - i), 2), 16);
  }
}

/** Reverse the bytes of each 4-byte word (stratum prevhash -> header order). */
function prevhashToHeader(hex) {
  const src = hexToBytes(hex);
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i += 4) {
    out[i] = src[i + 3];
    out[i + 1] = src[i + 2];
    out[i + 2] = src[i + 1];
    out[i + 3] = src[i];
  }
  return out;
}

/**
 * Encode a 256-bit target as Bitcoin "compact bits" (the header field), so the
 * demo header stays internally consistent with the target we actually test.
 */
function compactBits(target) {
  const hex = target.toString(16);
  let i = 0;
  while (i < hex.length - 1 && hex[i] === '0') i++;
  const exponentStart = Math.ceil((hex.length - i) / 2);
  let exponent = exponentStart;
  let mant = parseInt((hex.slice(i, i + 6) + '000000').slice(0, 6), 16) >>> 0;
  if (parseInt(hex[i + 6] || '0', 16) >= 8) mant = (mant + 1) >>> 0;
  if (mant > 0xffffff) { mant >>>= 8; exponent += 1; }
  if (mant & 0x800000) { mant >>>= 8; exponent += 1; }
  return (((exponent & 0xff) << 24) | (mant & 0xffffff)) >>> 0;
}

function merkleRoot(coinbaseHex, branches) {
  let root = sha256d(hexToBytes(coinbaseHex));
  for (const branch of branches) {
    const joined = new Uint8Array(64);
    joined.set(root, 0);
    joined.set(hexToBytes(branch), 32);
    root = sha256d(joined);
  }
  return root;
}

/* ------------------------------------------------------------------ */
/* Workers                                                             */
/* ------------------------------------------------------------------ */

function stopWorkers() {
  for (const w of state.workers) {
    try { w.postMessage({ type: 'stop' }); } catch {}
    w.terminate();
  }
  state.workers = [];
}

function spawnWorkers(count) {
  stopWorkers();
  for (let i = 0; i < count; i++) {
    const worker = new Worker(new URL('./miner-worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = onWorkerMessage;
    worker.onerror = (e) => log(`worker error: ${e.message || 'unknown'}`, 'err');
    state.workers.push(worker);
  }
  state.threadCount = count;
}

function onWorkerMessage(ev) {
  const msg = ev.data || {};

  if (msg.type === 'hashrate') {
    const now = performance.now();
    state.totalHashes += msg.hashes;
    state.nonce = msg.nonce;
    state.samples.push({ t: now, total: state.totalHashes });
    while (state.samples.length > 2 && now - state.samples[0].t > 6000) state.samples.shift();
    return;
  }

  if (msg.type === 'share') {
    handleShare(msg);
    return;
  }

  if (msg.type === 'exhausted') {
    // All workers finish near-simultaneously; only act once.
    const now = Date.now();
    if (now - (state.lastExhaust || 0) < 1500) return;
    state.lastExhaust = now;

    if (state.mode === 'demo') {
      dispatchDemoJob();
    } else if (state.mode === 'pool' && pool.lastNotify) {
      // Roll extranonce2 to open a fresh search space.
      const max = 256 ** pool.en2Size;
      pool.en2Counter = (pool.en2Counter + 1) % max;
      buildPoolJob(pool.lastNotify);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Job dispatch                                                        */
/* ------------------------------------------------------------------ */

function dispatchJob({ header, target, jobId, extranonce2, ntime, difficulty }) {
  state.header = header.slice();
  state.job = { jobId, extranonce2, ntime, difficulty };
  state.nonce = 0;

  const header64 = Array.from(header.slice(0, 64));
  const tail16 = Array.from(header.slice(64, 80));
  tail16[12] = tail16[13] = tail16[14] = tail16[15] = 0;

  const message = {
    type: 'job',
    header64,
    tail16,
    target: target.toString(),
    jobId,
    extranonce2,
    ntime,
    difficulty,
  };

  state.lastDispatch = message;
  state.rate = state.rate || 0;

  sendJobs();
  renderHeader();
}

/**
 * Give every worker a disjoint slice of the 32-bit nonce space, otherwise
 * all threads would grind the exact same nonces.
 */
function sendJobs() {
  const payload = state.lastDispatch;
  if (!payload) return;
  const count = state.workers.length || 1;
  const span = Math.floor(MAX_NONCE / count);
  state.workers.forEach((worker, index) => {
    const start = index * span;
    const end = index === count - 1 ? MAX_NONCE : start + span;
    worker.postMessage({ ...payload, workerIndex: index, nonceStart: start, nonceEnd: end });
  });
}

function redispatch() {
  sendJobs();
}

function dispatchDemoJob() {
  const target = targetFromDifficulty(demo.difficulty);
  const ntime = (Math.floor(Date.now() / 1000) >>> 0).toString(16).padStart(8, '0');
  const bits = compactBits(target).toString(16).padStart(8, '0');

  const header = new Uint8Array(80);
  writeWordLE(header, 0, '20000000');
  header.set(hexToBytes(demo.lastHash).reverse(), 4);
  header.set(sha256d(randomBytes(40)), 36);
  writeWordLE(header, 68, ntime);
  writeWordLE(header, 72, bits);

  dispatchJob({
    header,
    target,
    jobId: 'demo-' + (++state.demo.jobCounter),
    extranonce2: '00000000',
    ntime,
    difficulty: demo.difficulty,
  });
}

function buildPoolJob(notify) {
  const [, prevhash, coinb1, coinb2, branches, version, nbits, ntime] = notify;
  if (!pool.en1) return;

  const en2 = pool.en2Counter.toString(16).padStart(pool.en2Size * 2, '0');
  const coinbase = coinb1 + pool.en1 + en2 + coinb2;
  const root = merkleRoot(coinbase, branches);

  const header = new Uint8Array(80);
  writeWordLE(header, 0, version);
  header.set(prevhashToHeader(prevhash), 4);
  header.set(root, 36);
  writeWordLE(header, 68, ntime);
  writeWordLE(header, 72, nbits);

  dispatchJob({
    header,
    target: targetFromDifficulty(pool.difficulty),
    jobId: notify[0],
    extranonce2: en2,
    ntime,
    difficulty: pool.difficulty,
  });
}

function randomBytes(n) {
  const out = new Uint8Array(n);
  crypto.getRandomValues(out);
  return out;
}

/* ------------------------------------------------------------------ */
/* Share handling                                                      */
/* ------------------------------------------------------------------ */

function handleShare(msg) {
  const diff = difficultyOfHash(msg.hash);
  if (diff > state.bestShare) state.bestShare = diff;

  if (state.mode === 'demo') {
    foundDemoBlock(msg, diff);
    return;
  }

  state.sessions++;
  if (stratum) {
    stratum.submit(msg);
  }
  log(`share submitted · ${msg.hash.slice(0, 24)}… · diff ${fmtDiff(diff)}`, 'share');
}

function foundDemoBlock(msg, diff) {
  demo.height += 1;
  demo.found += 1;
  const block = {
    height: demo.height,
    hash: msg.hash,
    nonce: msg.nonce,
    difficulty: demo.difficulty,
    time: Date.now(),
  };
  demo.blocks.unshift(block);
  demo.blocks = demo.blocks.slice(0, 24);
  demo.lastHash = msg.hash;

  log(`⛏ block ${demo.height} · ${msg.hash.slice(0, 28)}… · nonce ${msg.nonce}`, 'block');
  renderBlocks();
  dispatchDemoJob();
}

/* ------------------------------------------------------------------ */
/* Stratum client                                                      */
/* ------------------------------------------------------------------ */

class Stratum {
  constructor({ url, username }) {
    this.url = url;
    this.username = username;
    this.ws = null;
    this.buffer = '';
    this.nextId = 1;
    this.pending = new Map();
    this.retries = 0;
    this.retryTimer = null;
    this.alive = false;
  }

  connect() {
    this.alive = true;
    pool.en1 = null;
    pool.lastNotify = null;
    pool.en2Counter = 0;
    setStatus('connecting', 'warn');
    log(`connecting to relay ${this.url}`, 'info');

    let ws;
    try {
      ws = new WebSocket(this.url);
    } catch (e) {
      log(`websocket error: ${e.message}`, 'err');
      this.retry();
      return;
    }
    this.ws = ws;
    ws.binaryType = 'arraybuffer';

    ws.onopen = () => {
      this.retries = 0;
      log('relay connected, subscribing…', 'ok');
      this.request('mining.subscribe', ['phone-miner/1.0']);
    };

    ws.onmessage = (ev) => this.onData(ev.data);

    ws.onerror = () => {
      log('relay socket error', 'err');
    };

    ws.onclose = (ev) => {
      log(`relay closed (${ev.code}${ev.reason ? ' ' + ev.reason : ''})`, 'warn');
      setStatus('disconnected', 'err');
      if (this.alive) this.retry();
    };
  }

  retry() {
    if (!this.alive) return;
    this.retries += 1;
    const delay = Math.min(30000, 1000 * 2 ** Math.min(this.retries, 5));
    log(`reconnecting in ${(delay / 1000).toFixed(0)}s…`, 'warn');
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }

  close() {
    this.alive = false;
    clearTimeout(this.retryTimer);
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
  }

  request(method, params) {
    const id = this.nextId++;
    this.pending.set(id, method);
    this.send({ id, method, params });
    return id;
  }

  send(obj) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(obj) + '\n');
  }

  onData(data) {
    if (typeof data !== 'string') {
      try {
        data = new TextDecoder().decode(data instanceof ArrayBuffer ? data : new Uint8Array(data));
      } catch {
        return;
      }
    }
    this.buffer += data;
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { log(`bad pool JSON: ${line.slice(0, 80)}`, 'err'); continue; }
      this.handle(msg);
    }
  }

  handle(msg) {
    // Responses carry an id and no method; pool-initiated requests carry both.
    if (msg.id !== undefined && msg.id !== null && !msg.method) {
      const method = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (method === 'mining.subscribe') {
        this.onSubscribe(msg);
      } else if (method === 'mining.authorize') {
        if (msg.result === true || msg.result === 'true' || (msg.result === null && !msg.error)) {
          this.authorized();
        } else {
          log(`authorize rejected: ${JSON.stringify(msg.error)}`, 'err');
          setStatus('authorize failed', 'err');
        }
      } else if (method === 'mining.submit') {
        if (msg.error) {
          state.rejected++;
          log(`share rejected: ${JSON.stringify(msg.error)}`, 'err');
        } else {
          log('share accepted ✓', 'ok');
        }
      } else if (msg.error) {
        log(`${method} error: ${JSON.stringify(msg.error)}`, 'err');
      }
      return;
    }

    if (!msg.method) return;
    const params = msg.params || [];

    switch (msg.method) {
      case 'mining.set_difficulty':
        pool.difficulty = Number(params[0]) || 1;
        log(`pool difficulty set to ${fmtDiff(pool.difficulty)}`, 'info');
        if (pool.lastNotify) buildPoolJob(pool.lastNotify);
        break;
      case 'mining.notify':
        pool.lastNotify = params;
        if (!pool.en1) log('job arrived before subscribe completed', 'warn');
        buildPoolJob(params);
        break;
      case 'mining.set_extranonce':
        pool.en1 = params[0];
        pool.en2Size = Number(params[1]) || 4;
        pool.en2Counter = 0;
        log(`extranonce1 = ${pool.en1} (${pool.en2Size} byte extranonce2)`, 'info');
        if (pool.lastNotify) buildPoolJob(pool.lastNotify);
        break;
      case 'client.get_version':
        if (msg.id !== undefined) this.send({ id: msg.id, result: 'phone-miner/1.0', error: null });
        break;
      case 'client.show_message':
        log(`pool: ${params[0]}`, 'info');
        break;
      case 'mining.ping':
        if (msg.id !== undefined && msg.id !== null) this.send({ id: msg.id, result: 'pong', error: null });
        break;
      default:
        // Answer unknown requests so the pool does not stall the session.
        if (msg.id !== undefined && msg.id !== null) this.send({ id: msg.id, result: null, error: null });
        break;
    }
  }

  onSubscribe(msg) {
    if (msg.error) {
      log(`subscribe failed: ${JSON.stringify(msg.error)}`, 'err');
      setStatus('subscribe failed', 'err');
      return;
    }
    const r = msg.result || [];
    let en1 = null;
    let size = 4;
    if (typeof r[1] === 'string') {
      en1 = r[1];
      size = Number(r[2]) || 4;
    } else if (typeof r[0] === 'string') {
      en1 = r[0];
      size = Number(r[1]) || 4;
    }
    if (!en1) {
      log(`unexpected subscribe result: ${JSON.stringify(r)}`, 'err');
      return;
    }
    pool.en1 = en1;
    pool.en2Size = size;
    pool.en2Counter = 0;
    log(`subscribed · extranonce1 ${en1} · extranonce2 ${size} bytes`, 'ok');
    // A notify can race ahead of the subscribe response; build it now.
    if (pool.lastNotify) buildPoolJob(pool.lastNotify);
    this.request('mining.authorize', [this.username, 'x']);
  }

  authorized() {
    setStatus('mining', 'ok');
    log(`authorized as ${this.username}`, 'ok');
  }

  submit(share) {
    this.request('mining.submit', [
      this.username,
      share.jobId,
      share.extranonce2,
      share.ntime,
      (share.nonce >>> 0).toString(16).padStart(8, '0'),
    ]);
  }
}

let stratum = null;

/* ------------------------------------------------------------------ */
/* Start / stop                                                        */
/* ------------------------------------------------------------------ */

function start() {
  if (state.running) return;
  state.running = true;
  state.startedAt = Date.now();
  state.samples = [];
  state.totalHashes = 0;
  state.bestShare = 0;
  state.rejected = 0;
  state.sessions = 0;
  state.rate = 0;

  spawnWorkers(state.threadCount);
  log(`starting ${state.threadCount} worker thread${state.threadCount > 1 ? 's' : ''}`, 'info');

  if (state.mode === 'demo') {
    dispatchDemoJob();
    setStatus('demo mining', 'ok');
  } else {
    const cfg = poolConfig();
    if (!cfg) {
      stop();
      return;
    }
    stratum = new Stratum(cfg);
    stratum.connect();
  }
  renderControls();
}

function stop() {
  state.running = false;
  stopWorkers();
  if (stratum) {
    stratum.close();
    stratum = null;
  }
  setStatus('idle', 'muted');
  renderControls();
  log('stopped', 'info');
}

function toggle() {
  state.running ? stop() : start();
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

const fmtInt = (n) => Math.round(n).toLocaleString('en-US');
const fmtDiff = (d) => {
  if (!isFinite(d)) return '∞';
  if (d >= 1e6) return d.toExponential(2);
  if (d >= 1) return d.toFixed(2);
  if (d >= 0.001) return d.toFixed(4);
  return d.toExponential(2);
};
const fmtRate = (r) => {
  if (r >= 1e9) return [ (r / 1e9).toFixed(2), 'GH/s' ];
  if (r >= 1e6) return [ (r / 1e6).toFixed(2), 'MH/s' ];
  if (r >= 1e3) return [ (r / 1e3).toFixed(2), 'kH/s' ];
  return [ r.toFixed(1), 'H/s' ];
};

function setStatus(text, tone) {
  const el = $('#status');
  el.textContent = text;
  const dot = $('#dot');
  dot.className = 'dot ' + (tone || 'muted');
}

function log(text, kind = 'info') {
  const box = $('#log');
  const line = document.createElement('div');
  line.className = 'line ' + kind;
  const t = new Date().toLocaleTimeString('en-GB', { hour12: false });
  line.innerHTML = `<span class="t">${t}</span> <span class="m">${escapeHtml(text)}</span>`;
  box.prepend(line);
  while (box.childElementCount > 160) box.lastElementChild.remove();
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderHeader() {
  const h = state.header;
  if (!h) return;
  const fields = [
    ['version', 0, 4],
    ['prev', 4, 32],
    ['merkle', 36, 32],
    ['time', 68, 4],
    ['bits', 72, 4],
    ['nonce', 76, 4],
  ];
  for (const [name, off, len] of fields) {
    const el = $(`#f-${name}`);
    if (!el) continue;
    let bytes = h.slice(off, off + len);
    if (name === 'nonce') {
      const n = state.nonce >>> 0;
      bytes = new Uint8Array([n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255]);
    }
    el.textContent = bytesToHex(bytes);
  }
  if (state.job) {
    const target = state.lastDispatch ? BigInt(state.lastDispatch.target) : 0n;
    const hex = target.toString(16).padStart(64, '0');
    $('#target-hex').textContent = hex.slice(0, 16) + '…' + hex.slice(-16);
    const bits = target.toString(2).length;
    const lz = Math.max(0, 256 - bits);
    $('#bar-fill').style.width = `${(lz / 256) * 100}%`;
    $('#bar-note').textContent = `${lz} leading zero bits`;
    $('#target-bits').textContent = `2^${bits}`;
  }
}

function renderStats() {
  const [rate, unit] = fmtRate(state.running ? state.rate : 0);
  $('#hashrate').textContent = rate;
  $('#hashrate-unit').textContent = unit;

  $('#total-hashes').textContent = state.totalHashes >= 1e6
    ? state.totalHashes.toExponential(3)
    : fmtInt(state.totalHashes);

  if (state.mode === 'demo') {
    $('#found-label').textContent = 'Blocks found';
    $('#found-count').textContent = fmtInt(demo.found);
  } else {
    $('#found-label').textContent = 'Shares found';
    $('#found-count').textContent = fmtInt(state.sessions) + (state.rejected ? ` (${state.rejected} rej)` : '');
  }

  $('#best-share').textContent = state.bestShare ? fmtDiff(state.bestShare) : '—';

  const secs = state.running ? Math.floor((Date.now() - state.startedAt) / 1000) : 0;
  $('#uptime').textContent = [Math.floor(secs / 3600), Math.floor(secs / 60) % 60, secs % 60]
    .map((v) => String(v).padStart(2, '0')).join(':');
}

function renderBlocks() {
  const box = $('#blocks');
  if (state.mode !== 'demo') {
    box.innerHTML = '<p class="empty">Live pool mode submits shares instead of whole blocks. Check the log for accepted shares.</p>';
    return;
  }
  if (!demo.blocks.length) {
    box.innerHTML = '<p class="empty">No blocks yet. Hit start — the demo target is easy.</p>';
    return;
  }
  box.innerHTML = demo.blocks.map((b) => `
    <article class="block">
      <div class="bh"><span class="height">#${b.height}</span><span class="reward">3.125 BTC</span></div>
      <code class="hash">${b.hash}</code>
      <div class="meta">nonce ${b.nonce} · target diff ${fmtDiff(b.difficulty)} · ${new Date(b.time).toLocaleTimeString('en-GB')}</div>
    </article>`).join('');
}

function renderControls() {
  const btn = $('#toggle');
  btn.textContent = state.running ? '■ Stop' : '▶ Start mining';
  btn.classList.toggle('stop', state.running);
}

function renderMode() {
  const isDemo = state.mode === 'demo';
  $('#tab-demo').classList.toggle('active', isDemo);
  $('#tab-pool').classList.toggle('active', !isDemo);
  $('#demo-warn').classList.toggle('hidden', !isDemo);
  $('#pool-warn').classList.toggle('hidden', isDemo);
  $('#diff-ctl').classList.toggle('hidden', !isDemo);
  $('#pool-form').classList.toggle('hidden', isDemo);
  $('#blocks-note').textContent = isDemo ? 'demo' : 'live shares';
  $('#mode-badge').textContent = isDemo ? 'DEMO' : 'LIVE';
  renderBlocks();
  renderStats();
}

function updateRate() {
  const s = state.samples;
  if (s.length < 2) return;
  const now = performance.now();
  const first = s[0];
  const dt = (now - first.t) / 1000;
  if (dt <= 0) return;
  const target = s[s.length - 1].total - first.total;
  const inst = target / dt;
  state.rate = state.rate ? state.rate * 0.6 + inst * 0.4 : inst;
}

/* ------------------------------------------------------------------ */
/* Pool settings                                                       */
/* ------------------------------------------------------------------ */

function poolConfig() {
  const relay = $('#relay').value.trim();
  const address = $('#address').value.trim();
  const worker = $('#worker').value.trim() || 'phone';
  if (!relay || !/^wss?:\/\//.test(relay)) {
    log('set a valid relay WebSocket URL (wss://…)', 'err');
    return null;
  }
  if (!address) {
    log('set your BTC address (it is only used as the pool username)', 'err');
    return null;
  }
  const url = new URL(relay);
  url.searchParams.set('pool', $('#pool').value.trim() || 'solo.ckpool.org:3333');
  return { url: url.toString(), username: `${address}.${worker}` };
}

function saveSettings() {
  try {
    localStorage.setItem('pm.settings', JSON.stringify({
      relay: $('#relay').value,
      address: $('#address').value,
      worker: $('#worker').value,
      pool: $('#pool').value,
      threads: $('#threads').value,
      difficulty: $('#difficulty').value,
      mode: state.mode,
    }));
  } catch {}
}

function loadSettings() {
  let s = null;
  try { s = JSON.parse(localStorage.getItem('pm.settings') || 'null'); } catch {}
  if (!s) return;
  if (s.relay) $('#relay').value = s.relay;
  if (s.address) $('#address').value = s.address;
  if (s.worker) $('#worker').value = s.worker;
  if (s.pool) $('#pool').value = s.pool;
  if (s.threads) {
    const n = Math.max(1, Math.min(8, Number(s.threads) || state.threadCount));
    $('#threads').value = n;
    state.threadCount = n;
  }
  if (s.difficulty) $('#difficulty').value = s.difficulty;
  if (s.mode === 'pool') state.mode = 'pool';
}

/* ------------------------------------------------------------------ */
/* Wiring                                                              */
/* ------------------------------------------------------------------ */

function init() {
  loadSettings();
  $('#threads-out').textContent = state.threadCount;
  $('#threads').value = state.threadCount;

  demo.difficulty = DIFFICULTY_EXP($('#difficulty').value);
  $('#diff-out').textContent = fmtDiff(demo.difficulty);

  $('#toggle').addEventListener('click', toggle);

  $('#pool-form').addEventListener('submit', (e) => e.preventDefault());

  $('#tab-demo').addEventListener('click', () => switchMode('demo'));
  $('#tab-pool').addEventListener('click', () => switchMode('pool'));

  $('#threads').addEventListener('input', (e) => {
    const n = Number(e.target.value);
    $('#threads-out').textContent = n;
    state.threadCount = n;
    saveSettings();
    if (state.running) {
      spawnWorkers(n);
      redispatch();
    }
  });

  $('#difficulty').addEventListener('input', (e) => {
    demo.difficulty = DIFFICULTY_EXP(e.target.value);
    $('#diff-out').textContent = fmtDiff(demo.difficulty);
    saveSettings();
    if (state.running && state.mode === 'demo') dispatchDemoJob();
  });

  for (const id of ['relay', 'address', 'worker', 'pool']) {
    $('#' + id).addEventListener('change', saveSettings);
  }

  $('#clear-log').addEventListener('click', () => { $('#log').innerHTML = ''; });
  $('#reset-chain').addEventListener('click', () => {
    demo.height = 840000;
    demo.lastHash = '00'.repeat(32);
    demo.blocks = [];
    demo.found = 0;
    renderBlocks();
    if (state.running && state.mode === 'demo') dispatchDemoJob();
    log('demo chain reset', 'info');
  });

  renderMode();
  renderStats();
  renderBlocks();
  renderControls();
  setInterval(() => { updateRate(); renderStats(); }, 250);
  setInterval(renderHeader, 500);
  log('ready. demo mode works offline; live mode needs the Cloudflare relay.', 'info');
}

function switchMode(mode) {
  if (mode === state.mode) return;
  if (state.running) stop();
  state.mode = mode;
  saveSettings();
  renderMode();
  log(`switched to ${mode === 'demo' ? 'demo chain' : 'live pool'} mode`, 'info');
}

init();
