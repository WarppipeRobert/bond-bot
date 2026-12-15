CREATE TABLE webhooks (
  id uuid PRIMARY KEY,
  received_at timestamptz NOT NULL,
  source_ip inet NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL,
  error_message text
);
