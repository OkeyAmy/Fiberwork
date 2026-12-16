# FiberPay

FiberPay is a merchant payment rail built on the Nervos Fiber Network (`RUSD` and `CKB`), paired with a cross-chain Bitcoin Lightning swap coordinator (`0.3%` to `0.5%` spread, default `0.4%`), a PostgreSQL append-only ledger, external wallet payouts (MetaMask via CKB OmniLock or native CKB addresses), and Nigerian bank off-ramp accounting under NRS Circular 2026/21.

Merchants get a web Counter POS, permanent open-amount Store Counter QR stands (`/s/<slug>` and `/print/<slug>`), hosted payment links, and a TypeScript SDK (`@fiberpay/checkout-sdk`). The mobile client stays pending on top of the same REST and SSE API.

## How the Fiber Node Runs the System

1. **Merchant settlement hub (`fiber-hub`):** A long-running `fnn` node (`nervos/fiber:0.11.0-rc2`) holds the shop liquidity channels and exposes JSON-RPC to `@fiberpay/api`. When a customer pays at the counter or opens `/s/<slug>`, the API calls `new_invoice` on `fiber-hub` bound to the order payment hash, expiration, and whitelisted asset script (`CKB` or `RUSD`).
2. **Strict invoice verification (`StrictOrderVerifier`):** Before crediting any merchant ledger balance, the verifier polls `get_invoice` on `fiber-hub` (and receives push wakeups via `OrderBackgroundPoller` + SSE), confirming invoice status `Paid`, expected asset `type_script`, exact base-unit amount, expiry, and `fiber-hub` pubkey inside a PostgreSQL transaction.
3. **Cross-chain Lightning swaps (optional):** When LND nodes (`LND_HUB_REST_URL`, `LND_CUSTOMER_REST_URL`) are configured, `CrossChainSwapHub` links a Bitcoin Lightning hold invoice (`addholdinvoice`) and a Fiber TLC under the same SHA-256 preimage hash so incoming Lightning payments settle atomically into merchant `RUSD` balances.
4. **Customer test node (`fiber-payer`, devnet only):** Devnet includes a funded `fnn` customer node (`send_payment`) for automated multi-node testing. In `testnet` or `mainnet` deployments, customers scan or pay invoices with any external Fiber or Lightning wallet and `fiber-payer` stays disabled.
5. **Browser WASM inspector (`@nervosnetwork/fiber-js@0.11.0-rc2`):** The checkout UI serves COOP/COEP headers (`same-origin` / `require-corp`) so `@nervosnetwork/fiber-js` initializes WebAssembly workers over `SharedArrayBuffer` right inside the browser.

## Fiber `v0.11.0-rc2` Migration Notes

FiberPay targets and runs live tests against `nervos/fiber:0.11.0-rc2` and `@nervosnetwork/fiber-js@0.11.0-rc2`:

- **V2-only channels:** V1 channels and V1 P2P messages are removed upstream; peers negotiate `CHANNEL_V2_REQUIRED`.
- **Storage upgrade prompt:** Starting `v0.11.0-rc2` against a `v0.10.x` database moves the storage epoch (`20261113000001` / `20261121000001`) and aborts if legacy V1 channels remain open. Back up node state and close V1 channels before upgrading existing testnet nodes (devnet re-bootstraps clean V2 channels directly).
- **Pre-GA status:** Upstream ships `v0.11.0-rc2` for devnet and testnet evaluation only. Do not point `nervos/fiber:0.11.0-rc2` at mainnet funds until upstream promotes `v0.11.0` GA (override `FIBER_IMAGE` in `docker-compose.deploy.yml` when deploying mainnet GA).

## Wallet-First Sign-In and Payout Flow

- **Connect wallet directly (no email required):** Users sign in on Screen 1 via MetaMask or EIP-6963 browser wallets (mapped to a deterministic CKB OmniLock address with optional EIP-191 personal signature verification via `POST /api/auth/wallet-login`) or any native CKB address. The server never generates or stores custodial user private keys.
- **Optional email login without custody wallets:** Email signup (`POST /api/auth/signup`) creates no CKB wallet (`walletAddress: null`, `walletConnected: false`) until the owner connects MetaMask or links a CKB address.
- **Open-amount Store Counter QR on day one:** Creating a shop creates a unique slug and an active open-amount link (`/s/<slug>`, printable card `/print/<slug>`) so customers scan once and pay any amount with zero preset balance needed.
- **On-demand withdrawal:** Connected owners choose direct CKB Layer-1 settlement (`LIVE`) or bank transfer at payout time by entering a 10-digit Nigerian bank account number and selecting a bank (`POST /api/withdrawals`). `VASP_API_URL` and `VASP_API_KEY` enable live HTTP bank settlement; otherwise payouts run in sandbox mode (`SIMULATED`).

## Workspace Packages

- `@fiberpay/db` (`packages/db`): PostgreSQL pool, migrations `001` through `004`, `uint128` asset balances, trigger-locked `ledger_entries`, and repositories.
- `@fiberpay/fiber-client` (`packages/fiber-client`): Typed JSON-RPC client for Fiber `v0.11.0-rc2`, UDT `typeScript` registry, and `@ckb-ccc/core` CKB Layer-1 payout builder.
- `@fiberpay/core` (`packages/core`): Strict verifier, integer FX/spread quote engine, wallet-first & email session auth, EVM OmniLock resolution, payment links, LND swap coordinator, and NRS tax withdrawal service.
- `@fiberpay/checkout-sdk` (`packages/checkout-sdk`): Zero-dependency store client using `fp_dev_` or `fp_live_` Store API keys.
- `@fiberpay/api` (`packages/api`): Dual-stack Fastify server (`HOST=::`), COOP/COEP headers, SSE order updates, and responsive web app in `packages/api/public/`.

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

## Key API Endpoints

| Endpoint | Purpose |
| --- | --- |
| `POST /api/auth/wallet-login` | Sign in with MetaMask OmniLock or native CKB address (optional shop + Store QR creation) |
| `POST /api/auth/signup` | Email signup without server wallets + optional shop and open-amount Store QR |
| `POST /api/auth/connect-wallet` | Bind MetaMask (`evmAddress` OmniLock + optional EIP-191 signature) or CKB address to existing user |
| `POST /api/auth/disconnect-wallet` | Unlink external wallet from user and owned shops |
| `POST /api/wallet/resolve-evm` | Derive CKB OmniLock address from EVM address and verify EIP-191 signature |
| `POST /api/payment-links` | Create an open-amount Store QR or fixed-price `/s/<slug>` link |
| `GET /print/:slug` | Print-ready counter QR stand card (`Scan & Enter Any Amount`) |
| `POST /api/payment-links/:slug/checkout` | Create checkout invoice from `/s/<slug>` with custom purchase amount |
| `POST /api/v1/checkout/sessions` | Store backend checkout creation with `fp_dev_` / `fp_live_` key |
| `GET /api/orders/:id/events` | SSE live order and swap state stream |
| `POST /api/withdrawals` | Execute CKB L1 (`LIVE`) or bank payout (`LIVE` VASP or `SIMULATED`) |
| `GET /api/health` | Node health checks, runtime capabilities, and Fiber version (`0.11.0-rc2`) |
