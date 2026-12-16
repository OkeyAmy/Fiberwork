-- FiberPay Initial Schema (Postgres 17)
-- Strict invariants:
--   * Naira amounts stored as integer kobo (BIGINT)
--   * CKB/UDT base units stored as uint128 (NUMERIC(39,0))
--   * Append-only ledger_entries protected by BEFORE UPDATE OR DELETE trigger
--   * Single-credit anti-replay enforced via partial unique indexes on payment_hash & order_id

CREATE TABLE IF NOT EXISTS merchants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_name TEXT NOT NULL CHECK (char_length(trim(business_name)) > 0),
  category TEXT NOT NULL CHECK (char_length(trim(category)) > 0),
  bank_code TEXT,
  bank_account_number TEXT,
  bank_account_name TEXT,
  bank_details_ref JSONB,
  wallet_address TEXT,
  kyb_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (kyb_status IN ('PENDING', 'VERIFIED', 'REJECTED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS assets_whitelist (
  symbol TEXT PRIMARY KEY CHECK (char_length(trim(symbol)) > 0),
  name TEXT NOT NULL CHECK (char_length(trim(name)) > 0),
  decimals INTEGER NOT NULL CHECK (decimals >= 0 AND decimals <= 18),
  type_script JSONB,
  type_script_molecule_hex TEXT CHECK (type_script_molecule_hex IS NULL OR type_script_molecule_hex ~ '^0x[0-9a-f]+$'),
  cell_deps JSONB,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO assets_whitelist (symbol, name, decimals, type_script, type_script_molecule_hex, cell_deps, enabled)
VALUES
  (
    'CKB',
    'Nervos CKB',
    8,
    NULL,
    NULL,
    NULL,
    TRUE
  ),
  (
    'RUSD',
    'Stable++ RUSD (Testnet)',
    8,
    '{"code_hash":"0x1142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a","hash_type":"type","args":"0x878fcc6f1f08d48e87bb1c3b3d5083f23f8a39c5d5c764f253b55b998526439b"}'::jsonb,
    '0x550000001000000030000000310000001142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a0120000000878fcc6f1f08d48e87bb1c3b3d5083f23f8a39c5d5c764f253b55b998526439b',
    '[{"type_id":{"code_hash":"0x00000000000000000000000000000000000000000000000000545950455f4944","hash_type":"type","args":"0x97d30b723c0b2c66e9cb8d4d0df4ab5d7222cbb00d4a9a2055ce2e5d7f0d8b0f"}}]'::jsonb,
    TRUE
  )
ON CONFLICT (symbol) DO NOTHING;

CREATE TABLE IF NOT EXISTS orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id UUID NOT NULL REFERENCES merchants(id),
  channel TEXT NOT NULL CHECK (channel IN ('QR', 'LINK')),
  amount_ngn_kobo BIGINT NOT NULL CHECK (amount_ngn_kobo > 0),
  asset_symbol TEXT NOT NULL REFERENCES assets_whitelist(symbol),
  expected_asset_script JSONB,
  expected_asset_script_molecule_hex TEXT CHECK (expected_asset_script_molecule_hex IS NULL OR expected_asset_script_molecule_hex ~ '^0x[0-9a-f]+$'),
  expected_amount NUMERIC(39,0) NOT NULL CHECK (
    expected_amount > 0
    AND expected_amount <= 340282366920938463463374607431768211455::numeric(39,0)
  ),
  payment_hash TEXT UNIQUE CHECK (payment_hash IS NULL OR payment_hash ~ '^0x[0-9a-f]{64}$'),
  invoice_address TEXT,
  lightning_invoice TEXT,
  rail TEXT NOT NULL DEFAULT 'FIBER' CHECK (rail IN ('FIBER', 'LIGHTNING')),
  swap_spread_bps INTEGER NOT NULL DEFAULT 0 CHECK (swap_spread_bps >= 0 AND swap_spread_bps <= 500),
  fx_rate_ngn_per_unit NUMERIC(24,8) CHECK (fx_rate_ngn_per_unit IS NULL OR fx_rate_ngn_per_unit > 0),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PAID', 'UNDER_REVIEW', 'EXPIRED', 'CANCELLED')),
  anomaly_reason TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  settled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_orders_merchant_created
  ON orders (merchant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_orders_status_expires
  ON orders (status, expires_at);

CREATE TABLE IF NOT EXISTS ledger_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id UUID NOT NULL REFERENCES merchants(id),
  order_id UUID REFERENCES orders(id),
  withdrawal_id UUID,
  payment_hash TEXT CHECK (payment_hash IS NULL OR payment_hash ~ '^0x[0-9a-f]{64}$'),
  type TEXT NOT NULL CHECK (type IN ('CREDIT', 'WITHDRAWAL')),
  asset_symbol TEXT NOT NULL REFERENCES assets_whitelist(symbol),
  asset_script JSONB,
  amount NUMERIC(39,0) NOT NULL CHECK (
    amount > 0
    AND amount <= 340282366920938463463374607431768211455::numeric(39,0)
  ),
  swap_fee NUMERIC(39,0) NOT NULL DEFAULT 0 CHECK (
    swap_fee >= 0
    AND swap_fee <= 340282366920938463463374607431768211455::numeric(39,0)
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_ledger_credit_payment_hash
  ON ledger_entries (payment_hash)
  WHERE type = 'CREDIT' AND payment_hash IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_ledger_credit_order_id
  ON ledger_entries (order_id)
  WHERE type = 'CREDIT' AND order_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_ledger_withdrawal_id
  ON ledger_entries (withdrawal_id)
  WHERE type = 'WITHDRAWAL' AND withdrawal_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ledger_entries_merchant_asset
  ON ledger_entries (merchant_id, asset_symbol, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ledger_entries_order_id
  ON ledger_entries (order_id);

CREATE OR REPLACE FUNCTION prevent_ledger_entry_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'ledger_entries is append-only: % operations are forbidden', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_prevent_ledger_entry_mutation ON ledger_entries;
CREATE TRIGGER trg_prevent_ledger_entry_mutation
  BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW
  EXECUTE FUNCTION prevent_ledger_entry_mutation();

CREATE TABLE IF NOT EXISTS withdrawals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id UUID NOT NULL REFERENCES merchants(id),
  destination_type TEXT NOT NULL CHECK (destination_type IN ('BANK', 'WALLET')),
  asset_symbol TEXT NOT NULL REFERENCES assets_whitelist(symbol),
  amount_asset NUMERIC(39,0) NOT NULL CHECK (
    amount_asset > 0
    AND amount_asset <= 340282366920938463463374607431768211455::numeric(39,0)
  ),
  amount_ngn_kobo BIGINT CHECK (amount_ngn_kobo IS NULL OR amount_ngn_kobo >= 0),
  stamp_duty_ngn_kobo BIGINT NOT NULL DEFAULT 0 CHECK (stamp_duty_ngn_kobo >= 0),
  vat_ngn_kobo BIGINT NOT NULL DEFAULT 0 CHECK (vat_ngn_kobo = 0),
  net_amount_ngn_kobo BIGINT CHECK (net_amount_ngn_kobo IS NULL OR net_amount_ngn_kobo >= 0),
  destination_ref JSONB,
  provider_ref TEXT,
  l1_tx_hash TEXT,
  execution_mode TEXT NOT NULL DEFAULT 'SIMULATED' CHECK (execution_mode IN ('LIVE', 'SIMULATED', 'DRY_RUN')),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED')),
  failure_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_withdrawals_merchant_created
  ON withdrawals (merchant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS swap_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL UNIQUE REFERENCES orders(id),
  mode TEXT NOT NULL CHECK (mode IN ('FNN_CCH', 'HOLD_INVOICE_LND', 'HOLD_INVOICE_SIMULATED')),
  payment_hash TEXT NOT NULL UNIQUE CHECK (payment_hash ~ '^0x[0-9a-f]{64}$'),
  encrypted_preimage TEXT,
  lightning_invoice TEXT,
  fiber_invoice TEXT,
  amount_sats BIGINT NOT NULL CHECK (amount_sats > 0),
  fee_sats BIGINT NOT NULL DEFAULT 0 CHECK (fee_sats >= 0),
  spread_bps INTEGER NOT NULL CHECK (spread_bps BETWEEN 30 AND 50),
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'LIGHTNING_ACCEPTED', 'FIBER_HELD', 'SETTLED', 'CANCELLED', 'EXPIRED', 'FAILED')),
  lnd_ref TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS verification_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(id),
  payment_hash TEXT,
  observed_status TEXT,
  verdict TEXT NOT NULL CHECK (verdict IN ('PENDING', 'CREDITED', 'ALREADY_CREDITED', 'ANOMALY', 'EXPIRED', 'CANCELLED', 'ERROR')),
  reason TEXT,
  raw_invoice JSONB,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_verification_events_order_checked
  ON verification_events (order_id, checked_at DESC);
