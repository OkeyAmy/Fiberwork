-- FiberPay Schema v4: Wallet-first authentication (email optional) & clean external wallet types

UPDATE users
SET wallet_type = 'CKB_NATIVE'
WHERE wallet_type = 'EMBEDDED_EMAIL';

ALTER TABLE users
  ALTER COLUMN email DROP NOT NULL,
  ALTER COLUMN password_hash DROP NOT NULL;

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_email_check;
ALTER TABLE users
  ADD CONSTRAINT users_email_check
  CHECK (email IS NULL OR char_length(trim(email)) > 3);

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_wallet_type_check;
ALTER TABLE users
  ADD CONSTRAINT users_wallet_type_check
  CHECK (
    wallet_type IS NULL
    OR wallet_type IN ('CONNECTED_EXTERNAL', 'EVM_OMNILOCK', 'CKB_NATIVE')
  );

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_auth_identity_check;
ALTER TABLE users
  ADD CONSTRAINT users_auth_identity_check
  CHECK (email IS NOT NULL OR wallet_address IS NOT NULL);
