-- Existing Bitget rows remain unchanged. This migration is additive for new Bybit accounts.
ALTER TABLE exchange_accounts
  DROP CONSTRAINT IF EXISTS exchange_accounts_exchange_check;

ALTER TABLE exchange_accounts
  ADD CONSTRAINT exchange_accounts_exchange_check
  CHECK (exchange IN ('bitget', 'bybit'));

ALTER TABLE exchange_accounts
  ALTER COLUMN passphrase_ciphertext DROP NOT NULL,
  ALTER COLUMN passphrase_iv DROP NOT NULL,
  ALTER COLUMN passphrase_auth_tag DROP NOT NULL;
