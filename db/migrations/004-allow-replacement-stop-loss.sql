DROP INDEX account_exit_plans_one_sl_per_order;

CREATE UNIQUE INDEX account_exit_plans_one_active_sl_per_order
  ON account_exit_plans (account_order_id)
  WHERE kind = 'sl' AND status IN ('pending', 'placed');
