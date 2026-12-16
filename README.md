# FiberPay

FiberPay is a merchant payment rail built on the Nervos Fiber Network (`RUSD` and `CKB`), paired with a cross-chain Bitcoin Lightning swap coordinator (`0.3%` to `0.5%` spread, default `0.4%`), a PostgreSQL append-only ledger, external wallet payouts (MetaMask via CKB OmniLock or native CKB addresses), and Nigerian bank off-ramp accounting under NRS Circular 2026/21.

Merchants get a web Counter POS, permanent open-amount Store Counter QR stands (`/s/<slug>` and `/print/<slug>`), hosted payment links, and a TypeScript SDK (`@fiberpay/checkout-sdk`). The mobile client stays pending on top of the same REST and SSE API.

> **Note:** The included web UI (`packages/api/public/`) is a sample/reference interface used to exercise the REST + SSE API. It is not the production merchant UI.

## Vision Fit: Where FiberPay Sits

FiberPay is a **managed merchant-payment product built on Fiber's open payment/swap primitives**, not a replacement for the Fiber network or the Fiber protocol itself.

- **Layered verification:** Payments execute off-chain in Fiber channels (the generation layer), while ownership of merchants' withdrawal destinations stays on CKB lock scripts. FiberPay's append-only ledger only records state after verifying a real Fiber invoice; it is an application record backed by CKB/Fiber state, not a claim to be CKB.
- **Payment and swap as the two primitives:** A Fiber checkout is a pure payment (`0%` collection fee). A Lightning checkout is a cross-chain swap (SHA-256 hash-locked LND hold invoice ↔ Fiber hold invoice) and is the only place FiberPay earns a spread (`0.3%`–`0.5%`). This matches Fiber's thesis that payment and swap are the two foundational finance primitives.
- **Multi-asset settlement:** Assets are identified by CKB UDT `type_script` (`CKB`, `RUSD`, or any UDT an operator whitelists via `POST /api/assets`). The payer does not need to hold the merchant's settlement asset: a diaspora buyer can pay in Bitcoin Lightning while the merchant is credited in `RUSD`.
- **Replaceable infrastructure:** `fiber-hub` is a standard `fnn` node. Any operator can self-host it and point FiberPay at it via `FIBER_RPC_URL`; merchants sign in with their own wallets and the server never holds merchant withdrawal keys.

**Honest boundary:** today FiberPay runs a single operator hub + swap coordinator (a managed deployment on Fiber), not a permissionless multi-operator routing or swap market. Upstream Fiber's native CCH currently swaps BTC against a configured wrapped-BTC UDT at a 1:1 unit ratio; FiberPay's active Lightning rail therefore uses the proven shared-hash LND hold-invoice + Fiber hold-invoice flow instead of `FNN_CCH`. Multi-asset CCH negotiation, RGB++-specific flows, mobile client, and live VASP off-ramp remain roadmap items (see [Live Today vs. Roadmap](#live-today-vs-roadmap)).

## How the Fiber Node Runs the System

1. **Merchant settlement hub (`fiber-hub`):** A long-running `fnn` node (`nervos/fiber:0.11.0-rc2`) holds the shop liquidity channels and exposes JSON-RPC to `@fiberpay/api`. When a customer pays at the counter or opens `/s/<slug>`, the API calls `new_invoice` on `fiber-hub` bound to the order payment hash, expiration, and whitelisted asset script (`CKB` or `RUSD`).
2. **Strict invoice verification (`StrictOrderVerifier`):** Before crediting any merchant ledger balance, the verifier polls `get_invoice` on `fiber-hub` (and receives push wakeups via `OrderBackgroundPoller` + SSE), confirming invoice status `Paid`, expected asset `type_script`, exact base-unit amount, expiry, and `fiber-hub` pubkey inside a PostgreSQL transaction.
3. **Cross-chain Lightning swaps (optional):** When an LND hub (`LND_HUB_REST_URL`, `LND_MACAROON_HEX`) and a funded Fiber settlement/treasury node (`FIBER_PAYER_RPC_URL`) are configured, `CrossChainSwapHub` links a Bitcoin Lightning hold invoice (`addholdinvoice`) and a Fiber TLC under the same SHA-256 preimage hash so incoming Lightning payments settle atomically into merchant `RUSD` balances. `LND_CUSTOMER_REST_URL` is only the devnet demo Lightning wallet.
4. **Fiber settlement / devnet payer node (`fiber-payer`):** Devnet includes a funded `fnn` node that acts as the swap hub's Fiber settlement leg and as the demo customer wallet for automated multi-node tests (`POST /api/customer-wallet/fiber/pay`, devnet-only). In `testnet` or `mainnet` deployments, customers scan or pay invoices with any external Fiber or Lightning wallet; to enable Lightning swaps there, point `FIBER_PAYER_RPC_URL` at an operator-funded Fiber node with the required `RUSD`/`CKB` channel liquidity. The devnet customer-wallet payment routes stay disabled outside devnet.
5. **Browser WASM inspector (`@nervosnetwork/fiber-js@0.11.0-rc2`):** The checkout UI serves COOP/COEP headers (`same-origin` / `require-corp`) so `@nervosnetwork/fiber-js` initializes WebAssembly workers over `SharedArrayBuffer` right inside the browser.

## Fiber `v0.11.0-rc2` Migration Notes

FiberPay targets and runs live tests against `nervos/fiber:0.11.0-rc2` and `@nervosnetwork/fiber-js@0.11.0-rc2`:

- **V2-only channels:** V1 channels and V1 P2P messages are removed upstream; peers negotiate `CHANNEL_V2_REQUIRED`.
- **Storage upgrade prompt:** Starting `v0.11.0-rc2` against a `v0.10.x` database moves the storage epoch (`20261113000001` / `20261121000001`) and aborts if legacy V1 channels remain open. Back up node state and close V1 channels before upgrading existing testnet nodes (devnet re-bootstraps clean V2 channels directly).
- **Pre-GA status:** Upstream ships `v0.11.0-rc2` for devnet and testnet evaluation only. Do not point `nervos/fiber:0.11.0-rc2` at mainnet funds until upstream promotes `v0.11.0` GA (override `FIBER_IMAGE` in `docker-compose.deploy.yml` when deploying mainnet GA).

## Wallet-First Sign-In and Payout Flow

- **Connect wallet directly:** Users sign in on Screen 1 via MetaMask or EIP-6963 browser wallets (mapped to a deterministic CKB OmniLock address with optional EIP-191 personal signature verification via `POST /api/auth/wallet-login`) or any native CKB address. The server never generates or stores custodial user private keys.
- **Open-amount Store Counter QR on day one:** Creating a shop creates a unique slug and an active open-amount link (`/s/<slug>`, printable card `/print/<slug>`) so customers scan once and pay any amount with zero preset balance needed.
- **On-demand withdrawal:** Connected owners choose direct CKB Layer-1 settlement (`LIVE`) or bank transfer at payout time by entering a 10-digit Nigerian bank account number and selecting a bank (`POST /api/withdrawals`). `VASP_API_URL` and `VASP_API_KEY` enable live HTTP bank settlement; otherwise payouts run in sandbox mode (`SIMULATED`).

## Workspace Packages

- `@fiberpay/db` (`packages/db`): PostgreSQL pool, migrations `001` through `004`, `uint128` asset balances, trigger-locked `ledger_entries`, and repositories.
- `@fiberpay/fiber-client` (`packages/fiber-client`): Typed JSON-RPC client for Fiber `v0.11.0-rc2`, UDT `typeScript` registry, and `@ckb-ccc/core` CKB Layer-1 payout builder.
- `@fiberpay/core` (`packages/core`): Strict verifier, integer FX/spread quote engine, wallet-first session auth, EVM OmniLock resolution, payment links, LND swap coordinator, and NRS tax withdrawal service.
- `@fiberpay/checkout-sdk` (`packages/checkout-sdk`): Zero-dependency store client using `fp_dev_` or `fp_live_` Store API keys.
- `@fiberpay/api` (`packages/api`): Dual-stack Fastify server (`HOST=::`), COOP/COEP headers, SSE order updates, and the sample web UI in `packages/api/public/`.

## Local Quickstart (Devnet Stack)

Requires Node.js >= 20, `pnpm`, and Docker Compose.

```bash
cp .env.example .env

# 1. Start PostgreSQL 17, ckb-devnet, fiber-hub (v0.11.0-rc2), fiber-payer (v0.11.0-rc2), bitcoind, lnd-hub, lnd-customer
docker compose -f infra/docker-compose.yml up -d

# 2. Install dependencies, run migrations, and open V2 devnet channels
pnpm install
pnpm db:migrate
npx tsx infra/scripts/bootstrap-devnet.ts
./infra/scripts/bootstrap-lightning.sh

# 3. Build, typecheck, and run the integration test suite
pnpm build
pnpm typecheck
pnpm test

# 4. Start the web app and API server (listens on http://localhost:3001 on both ::1 and 127.0.0.1)
pnpm --filter @fiberpay/api start
```

Open `http://localhost:3001` in your browser (do not open `packages/api/public/index.html` over `file://`).

## Cloud and Docker Deployment (`testnet` / `mainnet`)

Deploy Postgres 17, `fiber-hub`, and `fiberpay-api` without devnet payer or Lightning containers:

```bash
docker compose -f docker-compose.deploy.yml up -d --build
```

Key environment variables:

- `HOST=::` and `PORT=3001`: Dual-stack bind for IPv6 and IPv4 proxies.
- `APP_ORIGIN=https://pay.example.com` and `TRUST_PROXY=true`: Sets public HTTPS origins inside generated Store QR URLs.
- `DATABASE_URL` and `DATABASE_SSL=true`: Enables TLS for managed cloud PostgreSQL providers.
- `CKB_NETWORK=testnet` (`FIBER_CURRENCY=Fibt`) or `mainnet` (`Fibb`): Disables optional devnet payer and LND containers unless explicitly configured.
- `FIBER_RPC_URL`: Point at any operator's `fnn` node (the included `fiber-hub` or a self-hosted node) to make the hub replaceable.
- `LND_HUB_REST_URL`, `LND_MACAROON_HEX`, `FIBER_PAYER_RPC_URL`, `SWAP_PREIMAGE_SECRET`: Enable the optional Lightning ↔ Fiber swap hub. `FIBER_PAYER_RPC_URL` must point to a funded Fiber settlement/treasury node with the required asset-channel liquidity.
- `POST /api/assets` (with `ADMIN_API_KEY`): Whitelist additional CKB UDT / RGB++ assets without changing the ledger or checkout flow.

## Live Today vs. Roadmap

| Area | Live today | Not yet / roadmap |
| --- | --- | --- |
| Fiber payments | `fnn v0.11.0-rc2` devnet/testnet, V2 channels, MPP, trampoline routing, watchtower config | Mainnet only after upstream GA promotion |
| Assets | Native `CKB` and testnet `RUSD`; DB/admin-whitelisted UDT type scripts | Mainnet stablecoin whitelist, RGB++-specific asset integration and swap negotiation |
| Cross-chain swap | Live devnet/regtest LND hold invoice ↔ Fiber hold invoice atomic swap (SHA-256 preimage, bilateral cancel); optional `FNN_CCH` code path | Permissionless multi-operator swap market; native CCH for non-wrapped-BTC assets (upstream CCH is wrapped-BTC 1:1 today) |
| Merchant ledger | Strict fail-closed Fiber invoice verifier, PostgreSQL append-only `ledger_entries`, double-credit prevention | External indexer / L1 deposit scanner (not required for the current incoming-invoice flow) |
| Payouts | Live CKB Layer-1 payout via `@ckb-ccc/core`; bank off-ramp adapter for NRS Circular 2026/21 (1.5% stamp duty, 0% VAT) | Live CBN-licensed VASP credentials (`VASP_API_URL` / `VASP_API_KEY`); otherwise bank payout runs in clearly labelled `SIMULATED` sandbox mode |
| Clients | Wallet-first sample web UI (Counter POS, Store QR, checkout, ledger), checkout SDK, REST/SSE API | Production merchant UI, mobile app, agent/MCP payment tooling |
| Network role | Managed operator deployment on Fiber's open rails; hub is replaceable via `FIBER_RPC_URL` | Open multi-operator routing fabric |

## Key API Endpoints

| Endpoint | Purpose |
| --- | --- |
| `POST /api/auth/wallet-login` | Sign in with MetaMask OmniLock or native CKB address (optional shop + Store QR creation) |
| `POST /api/auth/connect-wallet` | Bind MetaMask (`evmAddress` OmniLock + optional EIP-191 signature) or CKB address to existing user |
| `POST /api/auth/disconnect-wallet` | Unlink external wallet from user and owned shops |
| `POST /api/wallet/resolve-evm` | Derive CKB OmniLock address from EVM address and verify EIP-191 signature |
| `POST /api/payment-links` | Create an open-amount Store QR or fixed-price `/s/<slug>` link |
| `GET /print/:slug` | Print-ready counter QR stand card (`Scan & Enter Any Amount`) |
| `POST /api/payment-links/:slug/checkout` | Create checkout invoice from `/s/<slug>` with custom purchase amount |
| `POST /api/v1/checkout/sessions` | Store backend checkout creation with `fp_dev_` / `fp_live_` key |
| `POST /api/assets` | Whitelist a CKB UDT (`typeScript`, `cellDeps`, decimals) for invoices and payouts (admin key required) |
| `GET /api/orders/:id/events` | SSE live order and swap state stream |
| `POST /api/withdrawals` | Execute CKB L1 (`LIVE`) or bank payout (`LIVE` VASP or `SIMULATED`) |
| `GET /api/health` | Node health checks, runtime capabilities, and Fiber version (`0.11.0-rc2`) |
