-- Each account trades on its own Bybit environment. Accounts that existed
-- before this column ran on the bot-wide BYBIT_ENV, which was always demo.
ALTER TABLE exchange_accounts
  ADD COLUMN IF NOT EXISTS environment text NOT NULL DEFAULT 'demo'
  CHECK (environment IN ('mainnet', 'demo', 'testnet'));

-- New rows must say where they trade; never fall back silently.
ALTER TABLE exchange_accounts ALTER COLUMN environment DROP DEFAULT;
