ALTER TABLE account_exit_plans
  ADD COLUMN filled_quantity numeric NOT NULL DEFAULT 0,
  ADD COLUMN last_event_id text;
