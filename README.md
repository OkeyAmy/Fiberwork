# FiberPay

FiberPay helps small shops accept instant crypto payments and cash out to a CKB wallet or a Nigerian bank account.

Here is how a shop uses it:

1. **Connect a wallet.** Open the app in a browser with MetaMask (or inside a mobile wallet browser), sign a one-time verification message, and enter your shop name. No account forms or custodial keys.
2. **Put up your Store QR.** FiberPay creates a permanent, open-amount QR link (`/s/<slug>`) and a printable counter card (`/print/<slug>`).
3. **Get paid in seconds.** A customer scans the QR, types what they owe in Naira, and pays over the Nervos Fiber Network (`0%` collection fee) or Bitcoin Lightning (`0.4%` default swap spread).
4. **Withdraw when ready.** Send earnings directly to your connected CKB wallet on Layer 1, or withdraw to a Nigerian bank account (enter bank + 10-digit account number at payout time, with NRS Circular 2026/21 1.5% stamp duty and 0% VAT calculated automatically).

Companies use the same wallet to pay the freelancers they hire: open a freelancer's payment link, pay over Fiber or Lightning, and keep a record of every payment and payee. One wallet can do both. The dashboard switches between a **Paying freelancers** workspace and a **Getting paid** workspace.

> **Note:** `packages/web/` is the product web app (landing page, wallet sign-up and login, dashboard, checkout). `packages/api/public/` is the older reference UI kept for testing the REST + SSE API. The mobile app is still pending on top of the same backend.

---

## Vision Fit: Where FiberPay Sits

FiberPay is a **managed merchant-payment product built on Fiber's open payment and swap primitives**, not a replacement for the Fiber network or CKB itself.

- **Layered verification:** Payments settle off-chain in Fiber channels, while ownership of merchant withdrawal destinations stays on CKB lock scripts. FiberPay's append-only ledger records state only after verifying a real Fiber invoice; it is an application record backed by CKB/Fiber state.
- **Payment and swap as the two primitives:** A Fiber checkout is a pure payment (`0%` collection fee). A Lightning checkout is a cross-chain swap (shared-hash LND hold invoice + Fiber hold invoice) and is the only place FiberPay earns a spread (`0.3%`–`0.5%`, default `0.4%`).
- **Multi-asset settlement:** Assets are identified by CKB UDT `type_script` (`CKB`, `RUSD`, `USDI`, or any UDT an operator whitelists via `POST /api/assets`). A diaspora buyer can pay in Bitcoin Lightning while the merchant is credited in `RUSD`.
- **Replaceable infrastructure:** `fiber-hub` is a standard `fnn` node. An operator can self-host it and point FiberPay at it via `FIBER_RPC_URL`; merchants sign in with their own wallets and the server never holds merchant withdrawal keys.

**Honest boundary:** today FiberPay runs a single operator hub and swap coordinator — a managed deployment on Fiber, not a permissionless multi-operator routing or swap market. Upstream Fiber's native CCH currently demonstrates 1:1 wrapped-BTC swaps, so the active Lightning rail uses the shared-hash LND hold-invoice + Fiber hold-invoice flow instead of `FNN_CCH`. Multi-operator routing, native multi-asset CCH negotiation, RGB++ swap negotiation, a production mobile UI, and a live VASP off-ramp remain roadmap items (see [Known Limitations & Roadmap](#known-limitations--roadmap)).

---

## How FiberPay Uses Fiber

FiberPay runs on top of the Nervos Fiber Network (`nervos/fiber:0.11.0-rc2`) and treats Fiber as the real payment rail:

- **Merchant settlement node (`fiber-hub`):** When a buyer starts checkout, the API calls `new_invoice` on `fiber-hub` with the order's payment hash, expiry, and whitelisted asset script (`CKB`, `RUSD`, or another whitelisted UDT such as `USDI`).
- **Strict verification before crediting:** The ledger never trusts the browser. Before crediting a shop's balance in PostgreSQL, `StrictOrderVerifier` checks `get_invoice` on `fiber-hub` and verifies the invoice is `Paid`, matches the exact asset `type_script`, matches the exact base-unit amount, has not expired, and belongs to `fiber-hub`.
- **Append-only ledger:** PostgreSQL `ledger_entries` blocks `UPDATE` and `DELETE` via database triggers and enforces a unique payment hash so an invoice can only be credited once.
- **Optional Bitcoin Lightning bridge:** When an LND node (`LND_HUB_REST_URL`) and a funded Fiber settlement node (`FIBER_PAYER_RPC_URL`) are configured, `CrossChainSwapHub` links a Lightning hold invoice and a Fiber hold invoice under the same SHA-256 hash. When the buyer pays in BTC Lightning, both sides settle atomically and the shop receives `RUSD` or `CKB`.
- **Browser WASM inspector (`@nervosnetwork/fiber-js@0.11.0-rc2`):** The API serves `COOP`/`COEP` headers so `@nervosnetwork/fiber-js` can run WebAssembly workers over `SharedArrayBuffer` directly in the browser to inspect Fiber invoices.
- **Wallet-verified ownership:** Every sign-in calls `POST /api/auth/challenge` for a single-use 5-minute nonce. The wallet signs that message (`personal_sign` for EVM OmniLock wallets, or CKB secp256k1 `signMessage` for signing CKB wallets), and the server verifies the signature before opening a session.

---

## What Is Required

- **Node.js** `>= 20`
- **pnpm** (`corepack enable` or `npm i -g pnpm`) or **bun** (`bun install` works with the same workspaces; `bun.lock` is committed)
- **Docker** and **Docker Compose** (for PostgreSQL 17, CKB devnet, Fiber `v0.11.0-rc2`, bitcoind, and LND)
- **A browser wallet** (MetaMask, Rabby, OKX, Coinbase Wallet, or a mobile wallet dApp browser) to sign in through the web UI

---

## Run the Local Demo (Step by Step)

### 1. Clone and configure

```bash
git clone https://github.com/OkeyAmy/Fiberwork.git
cd Fiberwork
cp .env.example .env
```

### 2. Start the local devnet stack

This starts PostgreSQL 17, `ckb-devnet`, `fiber-hub` (`v0.11.0-rc2`), `fiber-payer` (`v0.11.0-rc2`), `bitcoind` (regtest), `lnd-hub`, and `lnd-customer`:

```bash
docker compose -f infra/docker-compose.yml up -d
```

### 3. Install, migrate, and open channels

```bash
pnpm install
pnpm db:migrate
npx tsx infra/scripts/bootstrap-devnet.ts
./infra/scripts/bootstrap-lightning.sh
```

`bootstrap-devnet.ts` funds the local CKB and RUSD devnet accounts, writes `infra/devnet-state.json`, and opens V2 Fiber channels between `fiber-hub` and `fiber-payer`. `bootstrap-lightning.sh` opens a regtest Lightning channel between `lnd-hub` and `lnd-customer`.

### 4. Build and run tests (optional sanity check)

```bash
pnpm build
pnpm typecheck
pnpm test
```

### 5. Start the API and web demo

```bash
pnpm --filter @fiberpay/api start
```

Open `http://localhost:3001` in your browser (do not open `packages/api/public/index.html` directly via `file://`).

To use the new web app instead, start it in a second terminal. It has no build step and proxies `/api/*` and `/print/*` to the API:

```bash
bun run packages/web/server.mjs          # or: node packages/web/server.mjs
```

Open `http://localhost:5173`. Set `FIBERPAY_API_URL` if the API is not on `http://127.0.0.1:3001`. See [`packages/web/README.md`](packages/web/README.md) for the pages and files.

**No Docker?** Run PostgreSQL yourself (for example in WSL), set `DATABASE_URL`, and point the API at CKB testnet (`FIBER_NETWORK=testnet`, `CKB_NETWORK=testnet`, `CKB_RPC_URL=https://testnet.ckb.dev/rpc`, `FIBER_CURRENCY=Fibt`). Sign-in, links, the dashboard and the checkout page all work; creating an invoice needs a reachable Fiber node (`FIBER_RPC_URL`).

### 6. Try the flow in the browser

With the web app (`http://localhost:5173`):

1. Click **Get started**, pick **I hire freelancers** (`CUSTOMER`), **I'm a freelancer** (`MERCHANT`) or **Both** (`BOTH`), and sign with your wallet. Your dashboard defaults to the matching workspace.
2. As a freelancer, open **Payment links** and create a fixed-price or open-amount link with any enabled receive asset, optional custom `/s/<slug>`, and optional return URL (`successUrl`). Copy the link, embed HTML, or QR, edit it, or turn it off from the table.
3. Open the link (`/s/<slug>`) as the company. Signed in, the payment is recorded under **Paying freelancers**. Choose Fiber or Lightning (live fee copy from `/api/v1/rates`); checkout sends a per-submission `Idempotency-Key`, streams live status over SSE (`GET /api/orders/:id/events`), shows verification logs/notices, and redirects to `successUrl` (with cancelable countdown) once `PAID`.
4. Switch workspaces from the account button at the top of the sidebar. **Payments** supports cancelling `PENDING` invoices (`POST /api/orders/:id/cancel`) and **Load more** pagination; **Freelancers** lists everyone you've paid, with **Pay again**; **Overview → Network** surfaces live Fiber hub channels/peers from `GET /api/fiber/status`.
5. In **Payouts**, track balances, withdrawals, and the filterable **Ledger** (`GET /api/merchants/:id/ledger`). In **Settings**, manage payout details (bank and CKB wallet), **Receive assets** (default receive asset + optional Admin API UDT registration), and **Developers & Store API** (generate/rotate Store API keys + copyable `curl` snippet).

With the reference UI (`http://localhost:3001`):

1. Enter a shop name on the start screen and click **Connect Wallet**.
2. Pick MetaMask (or your injected wallet) and approve the one-time signature prompt.
3. Open the **Store QR & Links** tab to see your auto-created open-amount Store QR (`/s/<slug>`) and printable stand card (`/print/<slug>`).
4. Open the store link, type any Naira amount (for example `1600`), and click **Pay with Devnet Fiber Wallet** (or switch to Bitcoin Lightning).
5. Watch the status flip to `PAID` live over SSE.
6. Go to **Ledger & Withdrawals** to withdraw to your connected CKB wallet (live devnet Layer-1 tx) or to a Nigerian bank account (sandbox VASP simulation).

---

## Configuration Examples

### Local devnet (`.env`)

```env
HOST=::
PORT=3001
TRUST_PROXY=true

CKB_NETWORK=devnet
FIBER_NETWORK=devnet
FIBER_CURRENCY=Fibd

DATABASE_URL=postgres://fiberpay:fiberpay@127.0.0.1:5432/fiberpay
DATABASE_SSL=false

CKB_RPC_URL=http://127.0.0.1:8114
FIBER_RPC_URL=http://127.0.0.1:8227
FIBER_PAYER_RPC_URL=http://127.0.0.1:8237
CKB_PAYOUT_PRIVATE_KEY=0x...

# Optional: enable Lightning <-> Fiber atomic swaps
LND_HUB_REST_URL=http://127.0.0.1:18080
LND_CUSTOMER_REST_URL=http://127.0.0.1:18082
LND_MACAROON_HEX=...
LIGHTNING_SWAP_SPREAD_BPS=40
SWAP_PREIMAGE_SECRET=replace-with-32-char-random-secret

# Optional: bank off-ramp (leave empty for SIMULATED sandbox mode)
VASP_API_URL=
VASP_API_KEY=

# Optional: protect POST /api/assets (leave empty to keep asset writes disabled)
ADMIN_API_KEY=

# Optional: devnet demo wallet & legacy API UI flags
ENABLE_DEVNET_CUSTOMER_WALLET=true
SERVE_LEGACY_UI=true

# Optional: FX rate overrides (micro-USD, where 1 USD = 1000000)
NGN_PER_USD=1600
CKB_USD_MICRO=10000
RUSD_USD_MICRO=1000000
USDI_USD_MICRO=1000000
ASSET_USD_MICRO_JSON=
```

### Cloud deployment (`testnet` or `mainnet`)

Deploy PostgreSQL 17, `fiber-hub`, and `fiberpay-api` without devnet payer or Lightning containers:

```bash
docker compose -f docker-compose.deploy.yml up -d --build
```

Typical cloud `.env` settings:

```env
HOST=::
PORT=3001
APP_ORIGIN=https://pay.yourdomain.com
TRUST_PROXY=true

CKB_NETWORK=testnet
FIBER_NETWORK=testnet
FIBER_CURRENCY=Fibt

DATABASE_URL=postgres://user:pass@db-host:5432/fiberpay
DATABASE_SSL=true

CKB_RPC_URL=https://testnet.ckb.dev/rpc
FIBER_RPC_URL=http://fiber-hub:8227
FIBER_RPC_TOKEN=your-rpc-token
CKB_PAYOUT_PRIVATE_KEY=0x...
ADMIN_API_KEY=your-long-random-admin-secret
```

Outside `devnet`:
- Devnet customer-wallet endpoints (`/api/customer-wallet/*/pay`) are disabled and return `403` (and can also be explicitly disabled on public devnets with `ENABLE_DEVNET_CUSTOMER_WALLET=false`).
- Legacy UI serving (`packages/api/public/`) defaults to off on `mainnet` (`SERVE_LEGACY_UI=false`); serve `packages/web` as the public frontend.
- Customers pay invoices with any external Fiber or Bitcoin Lightning wallet.
- To enable Lightning swaps on testnet/mainnet, also set `LND_HUB_REST_URL`, `LND_MACAROON_HEX`, `SWAP_PREIMAGE_SECRET`, and point `FIBER_PAYER_RPC_URL` at an operator-funded Fiber settlement node.

---

## Workspace Layout

- `packages/db` (`@fiberpay/db`): PostgreSQL pool, migrations `001` through `005`, `uint128` balances, append-only `ledger_entries`, and single-use `auth_challenges`.
- `packages/fiber-client` (`@fiberpay/fiber-client`): Fiber `v0.11.0-rc2` JSON-RPC client, UDT `typeScript` registry, and `@ckb-ccc/core` Layer-1 payout builder.
- `packages/core` (`@fiberpay/core`): Strict invoice verifier, integer FX quote engine (`CKB`, `RUSD`, `USDI`, `USDT`, `USDC`, plus custom UDTs), signed wallet auth, payment links, Lightning swap hub, and NRS withdrawal service.
- `packages/checkout-sdk` (`@fiberpay/checkout-sdk`): Small TypeScript client for websites using `fp_dev_` or `fp_live_` Store API keys.
- `packages/api` (`@fiberpay/api`): Dual-stack Fastify server, owner-checked REST API, SSE order stream, and the reference web UI in `packages/api/public/`.
- `packages/web` (`@fiberpay/web`): Product web app in plain HTML/CSS/ES modules with a zero-dependency server: landing page, wallet sign-up and login, the two-workspace dashboard (links, payments, payouts, freelancers, settings), and the customer checkout at `/s/<slug>` and `/pay/<orderId>`.

## Key API Endpoints

| Endpoint | What it does |
| --- | --- |
| `POST /api/auth/challenge` | Issues a single-use 5-minute nonce message for wallet signing |
| `POST /api/auth/wallet-login` | Verifies the wallet signature, creates a session, and optionally creates a shop + Store QR |
| `POST /api/payment-links` | Creates an open-amount Store QR or fixed-price `/s/<slug>` link (owner auth required) |
| `GET /print/:slug` | Printable counter QR card (`Scan & Enter Any Amount`) |
| `POST /api/payment-links/:slug/checkout` | Creates a live invoice on `/s/<slug>` (supports `Idempotency-Key`, rate-limited) |
| `POST /api/v1/checkout/sessions` | Server-to-server checkout creation using a Store API key (`fp_dev_` / `fp_live_`) |
| `GET /api/v1/rates` | Returns live FX quotes, Fiber/Lightning fee bps, NRS stamp duty/VAT, and enabled assets |
| `GET /api/orders/:id/events` | Real-time SSE stream for order and swap status updates (CORS allowlist enforced) |
| `POST /api/orders/:id/cancel` | Cancels a `PENDING` order's Fiber invoice and Lightning swap (owner auth required) |
| `GET /api/payer/orders` | Payments the signed-in wallet has made, each with the payee's public profile (session auth required) |
| `GET /api/merchants/:id/ledger` | Paginated, filterable (`assetSymbol`, `type`) immutable merchant ledger (owner auth required) |
| `POST /api/merchants/:id/store-key` | Issues or rotates a merchant's Store API key (`fp_dev_` / `fp_live_`, owner auth required) |
| `POST /api/withdrawals` | Executes a CKB Layer-1 payout (`LIVE`) or bank transfer (`LIVE` VASP or `SIMULATED`) (owner auth required) |
| `GET /api/assets` / `POST /api/assets` | Lists whitelisted assets / whitelists a new CKB UDT (`ADMIN_API_KEY` required for `POST`) |
| `GET /api/health` | Returns live Postgres, CKB, Fiber (`0.11.0-rc2`), and LND health checks |
| `GET /api/fiber/status` | Returns live Fiber hub/payer and LND node info, peer counts, and open channels |

---

## Known Limitations & Roadmap

- **Fiber `v0.11.0-rc2` is pre-GA:** Upstream marks `v0.11.0-rc2` for devnet and testnet evaluation only (V2 channels only; V1 channels are removed). Do not use `rc2` with mainnet funds until upstream releases `v0.11.0` GA (then set `FIBER_IMAGE` in `docker-compose.deploy.yml`).
- **Bank payouts default to `SIMULATED`:** Without live Nigerian VASP credentials (`VASP_API_URL` and `VASP_API_KEY`), bank withdrawals run in clearly labelled sandbox mode. CKB Layer-1 withdrawals are live on the configured CKB network.
- **Single-operator hub today:** FiberPay currently runs one operator Fiber hub and swap coordinator (replaceable via `FIBER_RPC_URL`). A permissionless multi-operator routing and swap market is protocol-level work on the roadmap.
- **Upstream CCH and RGB++:** Upstream Fiber CCH currently handles 1:1 wrapped-BTC swaps only, so FiberPay uses the shared-hash LND hold-invoice + Fiber hold-invoice swap flow today. Native multi-asset CCH negotiation and RGB++ swap negotiation remain roadmap items.
- **Lightning Taproot Assets:** The Lightning bridge handles standard BTC (sats) invoices via LND; Taproot Assets (`tapd`) are not wired.
- **Clients:** `packages/web` is the product web app; the mobile app is still on the roadmap.
- **Company features:** Invoices and receipts sent by email, company teams with roles, batch or scheduled payouts, and webhooks are not built yet.
