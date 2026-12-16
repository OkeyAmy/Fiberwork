# FiberPay Architecture

FiberPay separates protocol RPC handling, PostgreSQL persistence, core business logic, store SDK integration, and the dual-stack Fastify server across five workspace packages.

## 1. Runtime Stack & Live Topology

In full devnet mode (`infra/docker-compose.yml`), seven containers run live:

- **PostgreSQL 17:** Stores whitelisted assets, merchant profiles, wallet-first and email user sessions, open-amount payment links, orders, cross-chain swaps, immutable ledger entries, and withdrawal records.
- **CKB Node (`ckb-devnet` / `testnet` / `mainnet`):** JSON-RPC endpoint for tip queries, UDT/capacity verification, and CKB Layer-1 merchant payouts.
- **Fiber Hub (`fiber-hub`, `nervos/fiber:0.11.0-rc2`):** Primary `fnn` node generating merchant invoices (`new_invoice`) verified by `StrictOrderVerifier` (`get_invoice`, `Paid` state, preimage/payment hash, amount, asset script, expiry, and hub pubkey). Configured with `CHANNEL_V2_REQUIRED` (`0.11.0-rc2` V2-only channels, database epoch `20261113000001` / `20261121000001`). Note: `v0.11.0-rc2` adds optional multi-tenant `lsp` RPCs and external channel signing for future mobile client hosting (`config.testnet.yml`).
- **Fiber Payer (`fiber-payer`, devnet only):** Funded customer `fnn` node for automated end-to-end channel payments during testing.
- **Bitcoin Regtest & LND Nodes (`bitcoind`, `lnd-hub`, `lnd-customer`, optional outside devnet):** Runs BOLT11 hold invoices (`addholdinvoice`, `settleinvoice`, `cancelinvoice`) hash-locked to Fiber TLCs.

In cloud deployments (`docker-compose.deploy.yml`), only PostgreSQL, CKB RPC, and `fiber-hub` are required; `fiber-payer` and LND containers stay disabled when omitted from environment variables.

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
  - `004_wallet_first_auth.sql`: Drops NOT NULL on `users.email` and `users.password_hash`, normalizes legacy wallet types, and enforces `email IS NOT NULL OR wallet_address IS NOT NULL`.

### `@fiberpay/core` (`packages/core/`)

- **Integer FX & Quote Engine (`fx-quote.ts`):** Pure `BigInt` rounding converting NGN kobo to base asset units and Lightning satoshis (`30` to `50` bps swap spread).
- **`AuthService` (`auth.ts`):** Zero custody keys anywhere in the codebase. Supports `signInWithWallet` (`POST /api/auth/wallet-login`) using MetaMask (`deriveOmniLockFromEvmAddress` + EIP-191 `verifyEvmWalletOwnership` via `@ckb-ccc/core`) or native CKB addresses with one-step optional shop and Store QR creation, plus optional email login/signup (`walletAddress: null`), `connectWallet`, and `disconnectWallet`.
- **`StrictOrderVerifier` (`verifier.ts`):** Transactional advisory-locked verification of Fiber hub invoices before writing immutable ledger credits.
- **`CrossChainSwapHub` (`swap-hub.ts`):** AES-256-GCM encrypted SHA-256 preimages coordinating Lightning hold invoices with Fiber settlement.
- **`WithdrawalService` & `NigeriaOffRampAdapter` (`services.ts`, `offramp.ts`):** Wallet gate check, NRS Circular 2026/21 stamp duty (`150` bps, `0%` VAT), balance debit, and live CKB L1 or bank transfer dispatch.

### `@fiberpay/checkout-sdk` (`packages/checkout-sdk/`)

- Zero-dependency TypeScript client wrapping `POST /api/v1/checkout/sessions`, `GET /api/v1/checkout/sessions/:id`, and `GET /api/v1/rates`.

### `@fiberpay/api` & Web UI (`packages/api/`)

- Dual-stack Fastify server (`HOST=::`, `APP_ORIGIN`, `TRUST_PROXY`) emitting COOP/COEP headers on `/` , `/pay/:orderId`, `/s/:slug`, `/link/:slug`, and `/vendor/fiber-js/` for `@nervosnetwork/fiber-js@0.11.0-rc2`.
- Wallet-first web UI leading with MetaMask (EIP-6963 / `window.ethereum`) + CKB address sign-in, permanent open-amount Store Counter QR stands, Counter POS, customer checkout, and inline bank/L1 withdrawals.
