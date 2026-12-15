CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE exchange_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  telegram_user_id bigint NOT NULL,
  name text NOT NULL,
  exchange text NOT NULL DEFAULT 'bitget' CHECK (exchange IN ('bitget', 'bybit')),
  api_key_ciphertext text NOT NULL,
  api_key_iv text NOT NULL,
  api_key_auth_tag text NOT NULL,
  api_secret_ciphertext text NOT NULL,
  api_secret_iv text NOT NULL,
  api_secret_auth_tag text NOT NULL,
  passphrase_ciphertext text,
  passphrase_iv text,
  passphrase_auth_tag text,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (telegram_user_id, name)
);

CREATE TABLE account_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  exchange_account_id uuid NOT NULL REFERENCES exchange_accounts(id) ON DELETE CASCADE,
  signal_id uuid NOT NULL REFERENCES webhooks(id),
  client_oid text NOT NULL UNIQUE,
  entry_order_id text,
  market text NOT NULL,
  direction text NOT NULL,
  requested_quantity numeric NOT NULL,
  filled_quantity numeric,
  status text NOT NULL CHECK (status IN ('pending', 'placed', 'failed')),
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (exchange_account_id, signal_id)
);

CREATE TABLE account_exit_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_order_id uuid NOT NULL REFERENCES account_orders(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('tp', 'sl')),
  tp_index integer,
  client_oid text NOT NULL UNIQUE,
  plan_order_id text,
  trigger_price numeric NOT NULL,
  planned_quantity numeric NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'placed', 'cancelled', 'filled', 'failed')),
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'tp' AND tp_index IS NOT NULL) OR (kind = 'sl' AND tp_index IS NULL)),
  UNIQUE (account_order_id, kind, tp_index)
);

CREATE UNIQUE INDEX account_exit_plans_one_sl_per_order
  ON account_exit_plans (account_order_id)
  WHERE kind = 'sl';
