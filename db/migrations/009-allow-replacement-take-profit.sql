-- A take-profit that Bybit cancels on its own (CancelByReduceOnly) is placed
-- again as a new plan with the same tp_index, so only one *active* plan per
-- TP level is unique now, as 004 did for stop-losses.
ALTER TABLE account_exit_plans
  DROP CONSTRAINT account_exit_plans_account_order_id_kind_tp_index_key;

CREATE UNIQUE INDEX account_exit_plans_one_active_tp_per_level
  ON account_exit_plans (account_order_id, tp_index)
  WHERE kind = 'tp' AND status IN ('pending', 'placed');
