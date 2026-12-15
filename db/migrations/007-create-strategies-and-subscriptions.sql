-- Strategies admins register with /add_strategy, and which of them each
-- exchange account trades. An alert belongs to the strategy whose name equals
-- its "strategy" field (case-insensitive). An account with no rows trades nothing.
CREATE TABLE IF NOT EXISTS strategies (
  id serial PRIMARY KEY,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  created_at timestamptz NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS strategies_name_key ON strategies (lower(name));

CREATE TABLE IF NOT EXISTS account_strategy_subscriptions (
  exchange_account_id uuid NOT NULL REFERENCES exchange_accounts(id) ON DELETE CASCADE,
  strategy_id integer NOT NULL REFERENCES strategies(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  PRIMARY KEY (exchange_account_id, strategy_id)
);

CREATE INDEX IF NOT EXISTS account_strategy_subscriptions_strategy_idx
  ON account_strategy_subscriptions (strategy_id);
