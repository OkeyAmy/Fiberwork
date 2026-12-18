# FiberPay Architecture

FiberPay separates protocol RPC handling, PostgreSQL persistence, core business logic, store SDK integration, the dual-stack Fastify API server, and the product web app across six workspace packages.

## 1. Runtime Stack & Live Topology

In full devnet mode (`infra/docker-compose.yml`), seven containers run live:

- **PostgreSQL 17:** Stores whitelisted assets, merchant profiles, wallet-authenticated user sessions, open-amount payment links, orders, cross-chain swaps, immutable ledger entries, and withdrawal records.
- **CKB Node (`ckb-devnet` / `testnet` / `mainnet`):** JSON-RPC endpoint for tip queries, UDT/capacity verification, and CKB Layer-1 merchant payouts.
- **Fiber Hub (`fiber-hub`, `nervos/fiber:0.11.0-rc2`):** Primary `fnn` node generating merchant invoices (`new_invoice`) verified by `StrictOrderVerifier` (`get_invoice`, `Paid` state, preimage/payment hash, amount, asset script, expiry, and hub pubkey). Configured with `CHANNEL_V2_REQUIRED` (`0.11.0-rc2` V2-only channels, database epoch `20261113000001` / `20261121000001`). Note: `v0.11.0-rc2` adds optional multi-tenant `lsp` RPCs and external channel signing for future mobile client hosting (`config.testnet.yml`).
- **Fiber settlement / payer node (`fiber-payer`):** Funded `fnn` node that supplies the Fiber leg of the atomic Lightning swap (`send_payment` into `fiber-hub`'s hold invoice). On devnet it also serves as the demo customer wallet for automated end-to-end tests; on testnet/mainnet `FIBER_PAYER_RPC_URL` points at an operator-funded treasury node, while devnet customer-wallet routes remain disabled.
- **Bitcoin Regtest & LND Nodes (`bitcoind`, `lnd-hub`, `lnd-customer`, optional outside devnet):** Runs BOLT11 hold invoices (`addholdinvoice`, `settleinvoice`, `cancelinvoice`) hash-locked to Fiber TLCs.

In cloud deployments (`docker-compose.deploy.yml`), only PostgreSQL, CKB RPC, and `fiber-hub` are required; `fiber-payer` and LND containers stay disabled when omitted from environment variables.

### Vision boundary

FiberPay is a managed merchant application on Fiber's open rails. It relies on CKB as the verification/custody root and Fiber channels as the off-chain generation layer, combines Fiber's two core primitives (payment and swap), and keeps assets native via CKB UDT type scripts. The current deployment has one operator hub and one swap coordinator; the hub is replaceable via `FIBER_RPC_URL`, but multi-operator routing and swap markets are not implemented. Lightning swaps today use the LND hold-invoice ↔ Fiber hold-invoice shared-preimage flow; upstream `fnn`'s native CCH is currently a wrapped-BTC 1:1 demonstrator, so `FNN_CCH` is not the active production swap mode.

## 2. Package Breakdown

### `@fiberpay/fiber-client` (`packages/fiber-client/`)

- Typed JSON-RPC client targeting `fnn v0.11.0-rc2` (`node_info` including `synced_to_graph`, `new_invoice` with `trampoline_route_hint`, `get_invoice` / `get_payment` with optional `tenant_id`, `settle_invoice`, `cancel_invoice`, `send_payment`, `list_channels`).
- Dynamic UDT asset registry caching Molecule-encoded Type Script hashes from `assets_whitelist`.
- `@ckb-ccc/core` L1 payout client validating CKB addresses and submitting CKB / xUDT transfers.

### `@fiberpay/db` (`packages/db/`)

- Sequential SQL migrations:
  - `001_initial_schema.sql`: Merchants, whitelisted assets, orders, swaps, immutable `ledger_entries` (update/delete triggers and double-credit unique indexes), and withdrawals.
  - `002_users_wallets_checkout.sql`: Auth sessions, store ownership, hashed Store API keys, idempotent orders (`uq_orders_merchant_idempotency`), and reusable payment links.
  - `003_external_wallets_and_store_slug.sql`: Drops wallet custody columns NOT NULL, adds `EVM_OMNILOCK` and `CKB_NATIVE`, stores `evm_address` & `wallet_provider`, and adds `merchants.slug`.
  - `004_wallet_first_auth.sql`: Drops NOT NULL on legacy columns, normalizes legacy wallet types, and preserves wallet-only auth rows cleanly.
  - `005_auth_challenges.sql`: Single-use 5-minute wallet authentication challenge nonces.

### `@fiberpay/core` (`packages/core/`)

- **Integer FX & Quote Engine (`fx-quote.ts`):** Pure `BigInt` rounding converting NGN kobo to base asset units and Lightning satoshis (`30` to `50` bps swap spread).
- **`AuthService` (`auth.ts`):** Zero custody keys anywhere in the codebase. Supports wallet-only `signInWithWallet` (`POST /api/auth/wallet-login`) using MetaMask (`deriveOmniLockFromEvmAddress` + EIP-191 `verifyEvmWalletOwnership` via `@ckb-ccc/core`) or native CKB addresses with one-step optional shop and Store QR creation, `connectWallet`, and `disconnectWallet`.
- **`StrictOrderVerifier` (`verifier.ts`):** Transactional advisory-locked verification of Fiber hub invoices before writing immutable ledger credits.
- **`CrossChainSwapHub` (`swap-hub.ts`):** AES-256-GCM encrypted SHA-256 preimages coordinating Lightning hold invoices with Fiber settlement.
- **`WithdrawalService` & `NigeriaOffRampAdapter` (`services.ts`, `offramp.ts`):** Wallet gate check, NRS Circular 2026/21 stamp duty (`150` bps, `0%` VAT), balance debit, and live CKB L1 or bank transfer dispatch.

### `@fiberpay/checkout-sdk` (`packages/checkout-sdk/`)

- Zero-dependency TypeScript client wrapping `POST /api/v1/checkout/sessions`, `GET /api/v1/checkout/sessions/:id`, and `GET /api/v1/rates`.

### `@fiberpay/api` (`packages/api/`)

- Dual-stack Fastify server (`HOST=::`, `APP_ORIGIN`, `TRUST_PROXY`) emitting COOP/COEP headers on `/`, `/pay/:orderId`, `/s/:slug`, `/link/:slug`, and `/vendor/fiber-js/` for `@nervosnetwork/fiber-js@0.11.0-rc2`.
- **Security & rate limiting:** Shared `isOriginAllowed` CORS allowlist enforced on both REST and the SSE order stream (`GET /api/orders/:id/events`, with `Vary: Origin`, no wildcard `*`). Per-IP rate-limit buckets cover `/api/auth/*`, `POST /api/withdrawals`, `POST /api/payment-links/:slug/checkout`, `POST /api/orders/:id/verify`, `POST /api/customer-wallet/*/pay`, and `POST /api/wallet/resolve-evm`.
- **Feature gates:** `ENABLE_DEVNET_CUSTOMER_WALLET` gates devnet demo-payer endpoints; `SERVE_LEGACY_UI` gates serving the legacy reference UI in `packages/api/public/` (off on `mainnet` by default). `GET /api/fiber/status` exposes live Fiber/LND node and channel telemetry.

### `@fiberpay/web` (`packages/web/`)

- Zero-build static HTML/CSS/ES-module web app (`server.mjs` proxies `/api/*` REST+SSE and `/print/*` to `@fiberpay/api`).
- Role-aware two-workspace dashboard (**Paying freelancers** and **Getting paid**), dynamic `/api/v1/rates` fee copy, idempotent checkout (`Idempotency-Key`), live SSE status + verification timeline, custom slugs + `successUrl` redirect + embed HTML, filterable ledger, `PENDING` order cancellation, pagination, receive-asset selector + Admin UDT registration, and Store API key management.
