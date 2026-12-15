CREATE TABLE IF NOT EXISTS authorized_telegram_users (
  telegram_user_id TEXT PRIMARY KEY,
  username TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
