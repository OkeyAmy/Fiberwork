-- FiberPay Schema v2: Dual-Sided Users & Auto-Wallets, Payment Links, Store Checkout SDK Keys & Idempotency
-- Additive migration preserving 001_initial_schema.sql checksum.

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL UNIQUE CHECK (char_length(trim(email)) > 3),
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'BOTH' CHECK (role IN ('CUSTOMER', 'MERCHANT', 'BOTH')),
  display_name TEXT,
  wallet_address TEXT NOT NULL UNIQUE,
  wallet_pubkey TEXT NOT NULL,
  encrypted_wallet_key TEXT NOT NULL,
  wallet_type TEXT NOT NULL DEFAULT 'EMBEDDED_EMAIL' CHECK (wallet_type IN ('EMBEDDED_EMAIL', 'CONNECTED_EXTERNAL')),
  wallet_connected BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id
  ON sessions (user_id);

ALTER TABLE merchants
  ADD COLUMN IF NOT EXISTS owner_user_id UUID REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS store_key_prefix TEXT,
  ADD COLUMN IF NOT EXISTS store_key_hash TEXT UNIQUE,
  ADD COLUMN IF NOT EXISTS success_url TEXT,
  ADD COLUMN IF NOT EXISTS cancel_url TEXT;

CREATE INDEX IF NOT EXISTS idx_merchants_owner_user
  ON merchants (owner_user_id);

CREATE TABLE IF NOT EXISTS payment_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  slug TEXT NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{2,63}$'),
  title TEXT NOT NULL CHECK (char_length(trim(title)) > 0),
  description TEXT,
  amount_ngn_kobo BIGINT CHECK (amount_ngn_kobo IS NULL OR amount_ngn_kobo > 0),
  asset_symbol TEXT NOT NULL REFERENCES assets_whitelist(symbol),
  default_rail TEXT NOT NULL DEFAULT 'FIBER' CHECK (default_rail IN ('FIBER', 'LIGHTNING')),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  success_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payment_links_merchant
  ON payment_links (merchant_id, created_at DESC);

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS payment_link_id UUID REFERENCES payment_links(id),
  ADD COLUMN IF NOT EXISTS payer_user_id UUID REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS external_order_ref TEXT,
  ADD COLUMN IF NOT EXISTS success_url TEXT,
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_merchant_idempotency
  ON orders (merchant_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_orders_payer_user
  ON orders (payer_user_id, created_at DESC)
  WHERE payer_user_id IS NOT NULL;
