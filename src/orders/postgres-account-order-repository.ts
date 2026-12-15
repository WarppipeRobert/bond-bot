import type { Pool } from 'pg';
import type {
  AccountExitPlan,
  AccountExitPlanStatus,
  AccountOrder,
  AccountOrderRepository,
  AccountOrderStatus,
  CreateAccountExitPlan,
  CreateAccountOrder,
  UpdateAccountExitPlanFromExchangeEvent
} from './account-order-repository.js';

interface AccountOrderRow {
  id: string;
  exchange_account_id: string;
  signal_id: string;
  client_oid: string;
  entry_order_id: string | null;
  market: string;
  direction: 'long' | 'short';
  requested_quantity: string;
  filled_quantity: string | null;
  status: AccountOrderStatus;
  error_message: string | null;
}

interface AccountExitPlanRow {
  id: string;
  account_order_id: string;
  kind: 'tp' | 'sl';
  tp_index: number | null;
  client_oid: string;
  plan_order_id: string | null;
  trigger_price: string;
  planned_quantity: string;
  filled_quantity: string;
  last_event_id: string | null;
  status: AccountExitPlanStatus;
  error_message: string | null;
}

const accountOrderColumns = `id, exchange_account_id, signal_id, client_oid,
  entry_order_id, market, direction, requested_quantity, filled_quantity,
  status, error_message`;

const accountExitPlanColumns = `id, account_order_id, kind, tp_index, client_oid,
  plan_order_id, trigger_price, planned_quantity, filled_quantity, last_event_id,
  status, error_message`;

export class PostgresAccountOrderRepository implements AccountOrderRepository {
  public constructor(private readonly pool: Pool) {}

  public async createOrder(order: CreateAccountOrder): Promise<AccountOrder> {
    const result = await this.pool.query<AccountOrderRow>(
      `INSERT INTO account_orders (
        exchange_account_id, signal_id, client_oid, market, direction, requested_quantity, status
      ) VALUES ($1, $2, $3, $4, $5, $6, 'pending')
      RETURNING ${accountOrderColumns}`,
      [
        order.exchangeAccountId, order.signalId, order.clientOid, order.market,
        order.direction, order.requestedQuantity
      ]
    );
    return toAccountOrder(result.rows[0]);
  }

  public async markOrderPlaced(id: string, entryOrderId: string, filledQuantity: string): Promise<void> {
    await this.pool.query(
      `UPDATE account_orders
       SET entry_order_id = $2, filled_quantity = $3, status = 'placed', error_message = NULL, updated_at = now()
       WHERE id = $1`,
      [id, entryOrderId, filledQuantity]
    );
  }

  public async markOrderAccepted(id: string, entryOrderId: string): Promise<void> {
    await this.pool.query(
      `UPDATE account_orders
       SET entry_order_id = $2, updated_at = now()
       WHERE id = $1`,
      [id, entryOrderId]
    );
  }

  public async markOrderFailed(id: string, errorMessage: string): Promise<void> {
    await this.pool.query(
      `UPDATE account_orders
       SET status = 'failed', error_message = $2, updated_at = now()
       WHERE id = $1`,
      [id, errorMessage]
    );
  }

  public async createExitPlan(plan: CreateAccountExitPlan): Promise<AccountExitPlan> {
    const result = await this.pool.query<AccountExitPlanRow>(
      `INSERT INTO account_exit_plans (
        account_order_id, kind, tp_index, client_oid, trigger_price, planned_quantity, status
      ) VALUES ($1, $2, $3, $4, $5, $6, 'pending')
      RETURNING ${accountExitPlanColumns}`,
      [
        plan.accountOrderId, plan.kind, plan.tpIndex ?? null, plan.clientOid,
        plan.triggerPrice, plan.plannedQuantity
      ]
    );
    return toAccountExitPlan(result.rows[0]);
  }

  public async markExitPlanPlaced(id: string, planOrderId: string): Promise<void> {
    await this.pool.query(
      `UPDATE account_exit_plans
       SET plan_order_id = $2, status = 'placed', error_message = NULL, updated_at = now()
       WHERE id = $1`,
      [id, planOrderId]
    );
  }

  public async markExitPlanFailed(id: string, errorMessage: string): Promise<void> {
    await this.pool.query(
      `UPDATE account_exit_plans
       SET status = 'failed', error_message = $2, updated_at = now()
       WHERE id = $1`,
      [id, errorMessage]
    );
  }

  public async markExitPlanCancelled(id: string): Promise<void> {
    await this.pool.query(
      `UPDATE account_exit_plans
       SET status = 'cancelled', error_message = NULL, updated_at = now()
       WHERE id = $1 AND status IN ('pending', 'placed')`,
      [id]
    );
  }

  public async findOrderById(id: string): Promise<AccountOrder | undefined> {
    const result = await this.pool.query<AccountOrderRow>(
      `SELECT ${accountOrderColumns}
       FROM account_orders
       WHERE id = $1`,
      [id]
    );
    const row = result.rows[0];
    return row === undefined ? undefined : toAccountOrder(row);
  }

  public async findExitPlanByClientOid(clientOid: string): Promise<AccountExitPlan | undefined> {
    const result = await this.pool.query<AccountExitPlanRow>(
      `SELECT ${accountExitPlanColumns}
       FROM account_exit_plans
       WHERE client_oid = $1`,
      [clientOid]
    );
    const row = result.rows[0];
    return row === undefined ? undefined : toAccountExitPlan(row);
  }

  public async findExitPlansByAccountOrderId(
    accountOrderId: string
  ): Promise<readonly AccountExitPlan[]> {
    const result = await this.pool.query<AccountExitPlanRow>(
      `SELECT ${accountExitPlanColumns}
       FROM account_exit_plans
       WHERE account_order_id = $1
       ORDER BY created_at, id`,
      [accountOrderId]
    );
    return result.rows.map(toAccountExitPlan);
  }

  public async updateExitPlanFromExchangeEvent(
    update: UpdateAccountExitPlanFromExchangeEvent
  ): Promise<boolean> {
    const result = await this.pool.query<{ id: string }>(
      `UPDATE account_exit_plans
       SET plan_order_id = COALESCE(plan_order_id, $2),
           last_event_id = $3,
           filled_quantity = $4,
           status = $5,
           error_message = NULL,
           updated_at = now()
       WHERE id = $1
         AND (plan_order_id IS NULL OR plan_order_id = $2)
         AND status NOT IN ('filled', 'cancelled')
         AND filled_quantity <= $4
         AND (last_event_id IS NULL OR last_event_id <> $3)
       RETURNING id`,
      [
        update.id,
        update.planOrderId,
        update.lastEventId,
        update.filledQuantity,
        update.status
      ]
    );
    return result.rows.length === 1;
  }
}

function toAccountOrder(row: AccountOrderRow | undefined): AccountOrder {
  if (row === undefined) throw new Error('Expected account order row');
  return {
    id: row.id,
    exchangeAccountId: row.exchange_account_id,
    signalId: row.signal_id,
    clientOid: row.client_oid,
    entryOrderId: row.entry_order_id ?? undefined,
    market: row.market,
    direction: row.direction,
    requestedQuantity: row.requested_quantity,
    filledQuantity: row.filled_quantity ?? undefined,
    status: row.status,
    errorMessage: row.error_message ?? undefined
  };
}

function toAccountExitPlan(row: AccountExitPlanRow | undefined): AccountExitPlan {
  if (row === undefined) throw new Error('Expected account exit plan row');
  return {
    id: row.id,
    accountOrderId: row.account_order_id,
    kind: row.kind,
    tpIndex: row.tp_index ?? undefined,
    clientOid: row.client_oid,
    planOrderId: row.plan_order_id ?? undefined,
    triggerPrice: row.trigger_price,
    plannedQuantity: row.planned_quantity,
    filledQuantity: row.filled_quantity,
    lastEventId: row.last_event_id ?? undefined,
    status: row.status,
    errorMessage: row.error_message ?? undefined
  };
}
