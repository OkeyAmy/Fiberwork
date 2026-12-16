-- 005_auth_challenges.sql
-- Single-use, expiring wallet ownership challenge nonces for cryptographic sign-in.

CREATE TABLE IF NOT EXISTS auth_challenges (
  nonce           TEXT PRIMARY KEY,
  wallet_address  TEXT NOT NULL,
  wallet_type     TEXT NOT NULL CHECK (wallet_type IN ('EVM_OMNILOCK', 'CKB_NATIVE')),
  message         TEXT NOT NULL,
  origin          TEXT,
  expires_at      TIMESTAMPTZ NOT NULL,
  consumed_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_auth_challenges_expires_at
  ON auth_challenges (expires_at);

CREATE INDEX IF NOT EXISTS idx_auth_challenges_wallet_address
  ON auth_challenges (wallet_address);
