# Phone Miner

An **honest** Bitcoin-mining demo that runs in the browser:

- **Real SHA-256d**, midstate-optimised, inside Web Workers.
- **Demo chain** — mines a synthetic chain so you can watch the actual algorithm work offline. The "3.125 BTC" rewards are fake.
- **Live pool mode** — speaks real Stratum through a tiny Cloudflare Worker that relays WebSocket ⇄ TCP to an allow-listed pool.

> **Reality check.** Bitcoin's network difficulty is ~10¹⁴, i.e. roughly 4.8×10²³ hashes per block. A phone does ~10⁶ H/s. A real solo block is billions of years away, and pool payouts at that hashrate are fractions of a cent per year — less than the electricity. This project exists to *show how mining works* and to be a literal lottery ticket, not to make money.

---

## Two parts

```
docs/                 static site (GitHub Pages)
  index.html
  app.js              UI, demo chain, Stratum client
  miner-worker.js     nonce grinding loop
  sha256.js           SHA-256d + midstate hashing + target math
  styles.css

src/index.js          Cloudflare Worker: static assets + /ws relay
wrangler.jsonc        Worker config (assets = ./docs)
test/genesis.test.mjs unit tests against the genesis block
.github/workflows/    CI + Cloudflare deploy
```

GitHub Pages can only serve static files, so **demo mode works there immediately**. Browsers cannot open raw TCP sockets, so **live mode needs the Worker relay** deployed on Cloudflare.

---

## Deploy

### 1. GitHub Pages (preview / demo)

Settings → **Pages** → *Build and deployment* → **Deploy from a branch** → branch `main`, folder **`/docs`**.

The site appears at `https://<user>.github.io/<repo>/`. Demo mode is fully functional there.

### 2. Cloudflare Worker (live pool relay)

1. Create a Cloudflare API token from the **"Edit Cloudflare Workers"** template.
2. Copy your **Account ID** from the Cloudflare dashboard.
3. In the GitHub repo: **Settings → Secrets and variables → Actions**, add:
   - `CLOUDFLARE_API_TOKEN`
   - `CLOUDFLARE_ACCOUNT_ID`
4. Push to `main` (or run the *build-and-deploy* workflow manually). It runs the tests, then `wrangler deploy`.
5. Note the deployed URL, e.g. `https://phone-miner.<subdomain>.workers.dev`.
6. Open the site, switch to **Pool · live**, and set:
   - **Relay WebSocket URL**: `wss://phone-miner.<subdomain>.workers.dev/ws`
   - **BTC address**: used only as the pool username (e.g. `bc1q…` or `1…`)
   - **Worker**: any label, e.g. `phone`
   - **Pool**: defaults to `solo.ckpool.org:3333`

The relay is **not** an open proxy: only `host:port` pairs in `ALLOWED_POOLS` can be reached (see `wrangler.jsonc`). You can add more pools there and redeploy.

---

## How it works

A miner guesses a 4-byte `nonce` until `SHA256(SHA256(80-byte header))` is numerically below the target.

```
version(4) | prev hash(32) | merkle root(32) | time(4) | bits(4) | nonce(4)
```

Because bytes 0–63 never change while the nonce rolls, they are hashed once into a **midstate**. Each attempt then costs two compression functions: the second header block, then the final 32-byte digest.

### Stratum byte order (the part everyone gets wrong)

| Field | Wire format | Header bytes |
| --- | --- | --- |
| `version` | big-endian hex | reverse 4 bytes |
| `prevhash` | big-endian, per-word swapped | reverse bytes **inside each 4-byte word** |
| `merkle_branch[]` | big-endian hex | use as-is |
| `ntime` | big-endian hex | reverse 4 bytes |
| `nbits` | big-endian hex | reverse 4 bytes |
| `nonce` (submit) | big-endian hex | little-endian in the header |

Merkle root: `sha256d(coinbase)` then `sha256d(root ‖ branch)` for each branch. The coinbase is `coinb1 ‖ extranonce1 ‖ extranonce2 ‖ coinb2`.

### Share vs block

Pools send a **share target** much easier than the network target. Every hash below it is a share; a hash below the *network* target is a real block. The pool handles block submission — the browser only ever submits shares.

---

## Local development

Requires Node 20+.

```bash
npm install
npm run dev      # http://localhost:8787 (Worker + assets + /ws relay)
npm test         # genesis-block hash tests
npm run check    # syntax check
```

Static-only preview (demo mode, no relay):

```bash
npx serve docs
```

---

## Security / etiquette

- Mining in visitors' browsers without their consent is **cryptojacking**. This app never auto-mines: you press start, and the warning is visible.
- The relay pins the upstream to an allow-list and enforces an idle timeout and message size limits.
- Set `ALLOWED_ORIGINS` (comma-separated) in `wrangler.jsonc` if you want to restrict which sites may use your relay.
- No cookies, no analytics, no tracking in the frontend.

---

## License

MIT — see [LICENSE](LICENSE). Built for learning, not profit.
