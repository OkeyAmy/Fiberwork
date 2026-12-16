-- FiberPay Schema v3: External Wallet Connections (MetaMask/OmniLock/CKB Native) & Merchant Store Slugs
-- Additive migration preserving 001 and 002 checksums.

ALTER TABLE users
  ALTER COLUMN wallet_address DROP NOT NULL,
  ALTER COLUMN wallet_pubkey DROP NOT NULL,
  ALTER COLUMN encrypted_wallet_key DROP NOT NULL,
  ALTER COLUMN wallet_type DROP NOT NULL,
  ALTER COLUMN wallet_type DROP DEFAULT,
  ADD COLUMN IF NOT EXISTS evm_address TEXT,
  ADD COLUMN IF NOT EXISTS wallet_provider TEXT;

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_wallet_type_check;
ALTER TABLE users
  ADD CONSTRAINT users_wallet_type_check
  CHECK (
    wallet_type IS NULL
    OR wallet_type IN ('EMBEDDED_EMAIL', 'CONNECTED_EXTERNAL', 'EVM_OMNILOCK', 'CKB_NATIVE')
  );

ALTER TABLE merchants
  ADD COLUMN IF NOT EXISTS slug TEXT UNIQUE CHECK (slug IS NULL OR slug ~ '^[a-z0-9][a-z0-9-]{2,63}$');
