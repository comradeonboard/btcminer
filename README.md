# btcminer

A real Bitcoin miner that runs in your browser.

It does actual SHA-256d work in Web Workers and submits actual shares to an
actual Stratum pool. There is no simulated chain, no fake blocks, and no
pretend rewards. If the pool accepts a share, the pool accepted a hash your
phone computed.

- Live preview: https://comradeonboard.github.io/btcminer/

## What this is, and what it is not

**Is:** a working, readable implementation of solo or pooled Bitcoin mining,
from the 80-byte block header up to the Stratum `mining.submit` call.

**Is not:** an income. A phone does on the order of 1 MH/s. The Bitcoin network
does on the order of 10^21 H/s. You are roughly one ten-trillionth of the
network. Expected solo time to a block is measured in millions of years, and
pool payouts are far below the cost of the electricity. Run it because you want
to understand and watch real mining, not because it will pay.

Only run this on hardware you own, with the owner's consent. Mining on other
people's devices without permission is abuse.

## How it works

```
browser (Web Workers, SHA-256d)
   |  WebSocket, newline-delimited Stratum JSON
   v
Cloudflare Worker  /ws   <--- this is the part you have to deploy
   |  outbound TCP, cloudflare:sockets
   v
Stratum pool (solo.ckpool.org:3333, ...)
```

Browsers cannot open raw TCP sockets, and Stratum is a TCP protocol. The Worker
in `src/index.js` opens one outbound TCP connection to a fixed, allow-listed
pool and shuttles bytes between it and a browser WebSocket. It is deliberately
not a general TCP proxy: only the host:port pairs in `ALLOWED_POOLS` work.

The page never auto-starts. Mining begins only when you press **Start mining**.

## Quick start

### 1. Deploy the relay to Cloudflare (about 5 minutes)

1. Create a free account at https://dash.cloudflare.com
2. Open **Workers & Pages** and pick a `workers.dev` subdomain.
3. Copy your **Account ID** from the Workers & Pages overview.
4. Create an API token: **My Profile -> API Tokens -> Create Token ->
   Edit Cloudflare Workers**.
5. In this GitHub repo: **Settings -> Secrets and variables -> Actions**, add
   - `CLOUDFLARE_API_TOKEN`
   - `CLOUDFLARE_ACCOUNT_ID`
6. Run the **build-and-deploy** workflow (Actions tab -> Run workflow).
7. Check `https://btcminer.YOUR-SUBDOMAIN.workers.dev/healthz`. It should say `ok`.

The Worker serves these same static files at `/` and the relay at `/ws`, so on
the Worker URL the site configures itself automatically.

### 2. Configure the page

On https://comradeonboard.github.io/btcminer/ fill in:

- **Relay WebSocket URL**: `wss://btcminer.YOUR-SUBDOMAIN.workers.dev/ws`
- **Pool**: `solo.ckpool.org:3333` (solo) or `stratum.ckpool.org:3333` (PPLNS)
- **BTC address**: an address whose private key you control. It is used only as
  the pool username.
- **Worker name**: any label, for example `phone`.
- **Pool password**: usually `x`.

Press **Start mining**. The log will show `subscribed`, `authorized as ...`, and
eventually `share accepted` or `share rejected`.

### Notes for ckpool

- Solo mode pays the full block reward to the address in the username if the
  pool ever finds a block with your share. That is the lottery ticket.
- At phone hashrates a share can take a very long time. Idle logs are normal.

## Local development

```sh
npm install
npm run check     # syntax check
npm test          # hashing unit tests
npm run dev       # wrangler dev, serves docs/ + /ws locally
```

There is no build step. `docs/` is plain HTML, CSS and ES modules, and is also
served directly by GitHub Pages.

Tests include the Bitcoin genesis block, so a green run means the midstate
optimisation, byte order and target comparison all reproduce a real block hash.

## Files

| Path | Purpose |
| --- | --- |
| `docs/index.html` | page markup |
| `docs/app.js` | UI, job assembly, Stratum client, nonce ranges |
| `docs/miner-worker.js` | nonce grinding loop |
| `docs/sha256.js` | SHA-256d, midstate hasher, target math |
| `src/index.js` | Worker: static assets + `/ws` Stratum relay |
| `wrangler.jsonc` | Worker config, pool allowlist |
| `test/genesis.test.mjs` | genesis block and target tests |

## License

MIT. See `LICENSE`.
