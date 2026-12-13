# btcminer

A real Bitcoin miner that runs in your browser.

It does actual SHA-256d work in Web Workers and submits actual shares to an
actual Stratum pool. There is no simulated chain, no fake blocks, and no
pretend rewards. If the pool accepts a share, the pool accepted a hash your
phone computed.

- Live site: https://comradeonboard.github.io/btcminer/
- Process notes page: https://comradeonboard.github.io/btcminer/process.html
- Relay (Cloudflare Worker): https://btcminer.comradeonboard.workers.dev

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

## Architecture

```
browser (Web Workers, SHA-256d)
   |  POST /auth/login  -> short-lived HMAC session token
   |  WebSocket /ws?pool=...&token=...  (token required)
   v
Cloudflare Worker  /auth + /ws   <--- this is the part you have to deploy
   |  outbound TCP, cloudflare:sockets
   v
Stratum pool (solo.ckpool.org:3333, ...)
```

Browsers cannot open raw TCP sockets, and Stratum is a TCP protocol. The Worker
in `src/index.js` opens one outbound TCP connection to a fixed, allow-listed
pool and shuttles bytes between it and a browser WebSocket. It is deliberately
not a general TCP proxy: only the host:port pairs in `ALLOWED_POOLS` work.

The relay is admin-only. The Worker checks the login password held in Worker
secrets, issues a two-hour HMAC token, and rejects any `/ws` upgrade without a
valid token. The page never auto-starts, and mining begins only when you press
**Start mining** after unlocking.

## Repository layout

| Path | Purpose |
| --- | --- |
| `docs/index.html` | page markup and the admin lock screen |
| `docs/app.js` | UI, job assembly, Stratum client, nonce ranges |
| `docs/auth.js` | login, session restore, logout |
| `docs/miner-worker.js` | nonce grinding loop |
| `docs/sha256.js` | SHA-256d, midstate hasher, target math |
| `docs/process.html` | the build and deploy process, readable on the site |
| `src/index.js` | Worker: static assets + `/ws` Stratum relay |
| `wrangler.jsonc` | Worker config and pool allowlist |
| `test/genesis.test.mjs` | genesis block and target tests |
| `.github/workflows/deploy.yml` | test job + guarded Cloudflare deploy |

`docs/` is plain HTML, CSS and ES modules. There is no build step. The same
directory is served by GitHub Pages and is uploaded as the Worker's static
assets, so the Worker URL can serve the page and relay at once.

## Mining flow

1. **Unlock.** The page sends the admin password to `POST /auth/login`. The
   Worker compares it with `ADMIN_PASSWORD` in its secrets and returns a
   two-hour HMAC token signed with `SESSION_SECRET`.
2. **Subscribe.** The page opens
   `wss://<worker>/ws?pool=<host:port>&token=<token>`. The Worker verifies the
   token, opens TCP to that pool, and forwards `mining.subscribe` and
   `mining.authorize`.
3. **Assemble 80 bytes.** `version` (4) + previous block hash (32) + merkle
   root (32) + `ntime` (4) + `nbits` (4) + `nonce` (4). Prevhash words are
   byte-reversed per 4-byte word as Stratum requires; merkle branches are
   hashed in the order the pool sends them.
4. **Hash.** `SHA256(SHA256(header))`. The result is compared as a
   little-endian 256-bit number against the pool share target. Anything below
   the target is submitted with `mining.submit`.
5. **Submit.** The nonce is sent as 8 hex characters, big-endian. The pool
   replies with `true` (accepted) or an error, which the page shows.

Solo mode is the default (`solo.ckpool.org`). If the pool ever finds a block,
the full reward goes to the address in the username. That is the lottery
ticket, not a plan.

## Deploy the relay to Cloudflare

### Option A: GitHub Actions (recommended)

1. Create a free account at https://dash.cloudflare.com
2. Open **Workers & Pages** and note your `workers.dev` subdomain and
   **Account ID**.
3. Create an API token at **My Profile -> API Tokens -> Create Token**.
   The **Edit Cloudflare Workers** template is enough. A custom token needs:
   - Account -> Workers Scripts -> Edit
   - Account -> Account Settings -> Read
   - User -> User Details -> Read (optional)
   - Account resources: include the account that owns the Worker
   - No zone, DNS, Pages, R2, KV or D1 permissions
4. In this repo: **Settings -> Secrets and variables -> Actions** and add:
   - `CLOUDFLARE_API_TOKEN`
   - `CLOUDFLARE_ACCOUNT_ID`
5. Add the four Worker secrets once. These are not GitHub Actions secrets and
   are not in the repository:
   - `ADMIN_USER` = the admin username
   - `ADMIN_PASSWORD` = the admin password (a long random value is best)
   - `SESSION_SECRET` = 32 random bytes as hex
   - `CF_API_TOKEN` = a Cloudflare token with Workers Scripts edit, used only
     by `/auth/reset` to write a new `ADMIN_PASSWORD`
   With Wrangler:
   `npx wrangler secret put ADMIN_USER`, then `ADMIN_PASSWORD`,
   `SESSION_SECRET`, and `CF_API_TOKEN`. The Worker also needs plain-text
   `CF_ACCOUNT_ID` and `WORKER_NAME` bindings; both are in `wrangler.jsonc`.
   If a secret is missing, login returns 503 and `/ws` stays closed.
6. Run **Actions -> build-and-deploy -> Run workflow**. The test job must pass;
   the deploy job is skipped automatically when the token secret is empty.
7. Check `https://btcminer.YOUR-SUBDOMAIN.workers.dev/healthz`. It should
   return `ok`.

### Option B: direct API call

The deploy script used during development is a small `curl` wrapper around:

```
PUT https://api.cloudflare.com/client/v4/accounts/<account>/workers/scripts/btcminer
  metadata = {"main_module":"index.js","compatibility_date":"...",
              "bindings":[{"type":"plain_text","name":"DEFAULT_POOL",...},
                          {"type":"plain_text","name":"ALLOWED_POOLS",...},
                          {"type":"plain_text","name":"AUTH_ORIGINS",...},
                          {"type":"plain_text","name":"ALLOWED_ORIGINS",...}]}
  index.js = <src/index.js>
PUT .../workers/scripts/btcminer/secrets   {"name":"ADMIN_USER",...}
PUT .../workers/scripts/btcminer/secrets   {"name":"ADMIN_PASSWORD",...}
PUT .../workers/scripts/btcminer/secrets   {"name":"SESSION_SECRET",...}
POST .../workers/scripts/btcminer/subdomain   {"enabled":true}
```

The script upload is a multipart form. This keeps the Worker in sync without a
local Node or Wrangler install. Secrets are separate from the script upload and
are never written into the repository.

### Configure the page

On https://comradeonboard.github.io/btcminer/ the relay is already built in
(`wss://btcminer.comradeonboard.workers.dev/ws`), so there is no URL to copy and
no server to start. Just:

- Unlock with the admin username and password.
- **BTC receiving address**: an address whose private key you control. It is
  used only as the pool username.

The pool is fixed to `solo.ckpool.org:3333` and hidden. Press **Start mining**.
The log shows `subscribed`, `authorized as ...`, and eventually
`share accepted` or `share rejected`.

Forking the repo? Change `RELAY_URL` near the "Pool settings" block in
`docs/app.js` to your own Worker URL. When the page is served by the Worker
itself, it uses the same origin automatically.

## GitHub Pages

Pages is enabled with **legacy** build type, branch `main`, folder `/docs`.
That means a push to `main` republishes the site directly, with no separate
Pages workflow and no build artifacts.

If Pages ever needs to be re-enabled through the API:

```
POST /repos/comradeonboard/btcminer/pages
{"build_type":"legacy","source":{"branch":"main","path":"/docs"}}
```

## Local development

```sh
npm install
npm run check     # syntax check
npm test          # hashing unit tests
npm run dev       # wrangler dev, serves docs/ and /ws locally
```

Tests include the Bitcoin genesis block, so a green run means the midstate
optimisation, byte order and target comparison reproduce a real block hash.
The CI runner is GitHub Actions; no test runner is expected on the phone.

## Credentials and rotating them

- Secrets live outside the repo, in a local `.env` with mode `600`, and are
  also stored as GitHub encrypted secrets for Actions where needed.
- The admin login is enforced by the Worker. `ADMIN_USER`, `ADMIN_PASSWORD` and
  `SESSION_SECRET` are Cloudflare Worker secrets, never repository files.
- The page never stores the password in `localStorage`, `sessionStorage`, a
  cookie, or the DOM after login. It keeps only the short-lived HMAC session
  token in `sessionStorage`.
- Browsers cannot set an `Authorization` header on a WebSocket, so the session
  token is passed in the `/ws` query string. It expires after two hours and is
  not the password. Do not log it or share it. The page removes it from the
  relay URL before writing the URL to the log.
- `.env`, `.wrangler/`, `node_modules/` and `dist/` are listed in `.gitignore`.
- Never commit a token or a password, and never paste one into the page source.

A token cannot be duplicated. To replace an exposed one:

1. Create a new token with the same permissions.
2. Update the local `.env` and the GitHub repository secret.
3. Delete the old token in the provider dashboard.
4. Re-run the deploy workflow to confirm the new token works.

GitHub tokens: **Settings -> Developer settings -> Personal access tokens**.
Cloudflare tokens: **My Profile -> API Tokens**.

To rotate the admin password, update `ADMIN_PASSWORD` with
`npx wrangler secret put ADMIN_PASSWORD` and in the local `.env`. Existing
sessions stay valid until they expire. To invalidate every session immediately,
also rotate `SESSION_SECRET`.

### Reset the admin password from the page

The lock screen has a **Reset password** button. It asks for the current
password and a new one, then calls `POST /auth/reset`. The Worker checks the
current password, rate limits failures, and writes the new value to the
`ADMIN_PASSWORD` Worker secret through the Cloudflare API.

`CF_API_TOKEN` must have Workers Scripts edit on this account. After a reset,
allow a few seconds for the new secret to reach every Worker isolate, then sign
in again. The local `.env` is not updated by the page, so update it yourself if
you keep a copy.

## Pages

The site is one document with page URLs and a menu button: `#/miner`, `#/header`,
`#/shares`, `#/log`, and `#/about`. Switching pages shows a different section
but does not stop mining or clear the log and shares.

## Verifying a deployment

```sh
curl https://btcminer.YOUR-SUBDOMAIN.workers.dev/healthz
# ok

read -r -s ADMIN_PASSWORD
TOKEN=$(curl -sS -X POST \
  -H 'content-type: application/json' \
  --data "{\"username\":\"comradeonboard\",\"password\":\"$ADMIN_PASSWORD\"}" \
  https://btcminer.YOUR-SUBDOMAIN.workers.dev/auth/login \
  | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')

curl -i -H "Connection: Upgrade" -H "Upgrade: websocket" \
  -H "Sec-WebSocket-Version: 13" \
  -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" \
  "https://btcminer.YOUR-SUBDOMAIN.workers.dev/ws?pool=solo.ckpool.org:3333&token=$TOKEN"
# HTTP/1.1 101 Switching Protocols, then Stratum lines
```

A `101` plus a pool `mining.set_difficulty` or `mining.notify` line means the
outbound TCP socket works. The same request without `token` must return `401`.
A `502` or `530` means the Worker cannot reach the pool from that Cloudflare
location.

## Troubleshooting

- **Login returns 503**: `ADMIN_USER`, `ADMIN_PASSWORD` or `SESSION_SECRET` is
  missing from the Worker secrets.
- **Login returns 429**: five failed attempts from the same IP in ten minutes.
  Wait fifteen minutes. The counter is best-effort and lives in Worker memory.
- **`/ws` returns 401**: the session token is missing, expired, or signed with a
  different `SESSION_SECRET`. Unlock again.
- **`/ws` returns 502 or hangs without data**: the pool is down, blocking the
  Cloudflare egress IP, or the pool name is not in `ALLOWED_POOLS`.
- **Pool sends `mining.notify` but no shares**: normal at phone hashrates. A
  share can take hours or days depending on the pool target.
- **`share rejected` with "low difficulty"**: the share target is stricter than
  what the phone is producing quickly. Lower the pool difficulty if the pool
  allows it, or just wait.
- **GitHub Pages 404**: Pages source must be branch `main`, folder `/docs`.

## License

MIT. See `LICENSE`.
