import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { PostgresAccountOrderRepository } from '../src/orders/postgres-account-order-repository.js';

interface QueryCall {
  text: string;
  values?: readonly unknown[];
}

class FakePool {
  readonly queries: QueryCall[] = [];
  nextRows: unknown[] = [];

  async query<Row>(text: string, values?: readonly unknown[]): Promise<{ rows: Row[] }> {
    this.queries.push({ text, values });
    return { rows: this.nextRows as Row[] };
  }
}

describe('exit plan reconciliation migration', () => {
  it('adds exactly one latest event ID and a zero-default cumulative filled quantity', async () => {
    const migration = await readFile(
      new URL('../db/migrations/003-add-exit-plan-reconciliation.sql', import.meta.url),
      'utf8'
    );

    expect(migration).toMatch(/ADD COLUMN filled_quantity numeric NOT NULL DEFAULT 0/);
    expect(migration).toMatch(/ADD COLUMN last_event_id text/);
    expect(migration).not.toMatch(/CREATE TABLE .*event/i);
  });

  it('replaces all-time SL uniqueness with uniqueness for active SL plans only', async () => {
    const migration = await readFile(
      new URL('../db/migrations/004-allow-replacement-stop-loss.sql', import.meta.url),
      'utf8'
    );

    expect(migration).toMatch(/DROP INDEX account_exit_plans_one_sl_per_order/);
    expect(migration).toMatch(/CREATE UNIQUE INDEX account_exit_plans_one_active_sl_per_order/);
    expect(migration).toMatch(/WHERE kind = 'sl' AND status IN \('pending', 'placed'\)/);
  });
});

describe('PostgresAccountOrderRepository exit plan reconciliation', () => {
  it('loads the owning account order by ID', async () => {
    const pool = new FakePool();
    pool.nextRows = [accountOrderRow()];
    const repository = new PostgresAccountOrderRepository(pool as unknown as Pool);

    await expect(repository.findOrderById('order-1')).resolves.toMatchObject({
      id: 'order-1', market: 'ETHUSDT', direction: 'short', filledQuantity: '8'
    });
    expect(pool.queries[0]).toMatchObject({ values: ['order-1'] });
    expect(pool.queries[0]?.text).toMatch(/FROM account_orders\s+WHERE id = \$1/);
  });

  it('loads all exit plans for one account order', async () => {
    const pool = new FakePool();
    pool.nextRows = [exitPlanRow()];
    const repository = new PostgresAccountOrderRepository(pool as unknown as Pool);

    await expect(repository.findExitPlansByAccountOrderId('order-1')).resolves.toHaveLength(1);
    expect(pool.queries[0]).toMatchObject({ values: ['order-1'] });
    expect(pool.queries[0]?.text).toMatch(/WHERE account_order_id = \$1/);
  });

  it('records a locally requested cancellation without deleting the plan', async () => {
    const pool = new FakePool();
    const repository = new PostgresAccountOrderRepository(pool as unknown as Pool);

    await repository.markExitPlanCancelled('plan-1');

    expect(pool.queries[0]).toMatchObject({ values: ['plan-1'] });
    expect(pool.queries[0]?.text).toMatch(/UPDATE account_exit_plans[\s\S]*status = 'cancelled'/);
    expect(pool.queries[0]?.text).not.toMatch(/DELETE/i);
  });

  it('finds an exit plan by client OID only', async () => {
    const pool = new FakePool();
    pool.nextRows = [exitPlanRow()];
    const repository = new PostgresAccountOrderRepository(pool as unknown as Pool);

    const plan = await repository.findExitPlanByClientOid('tp-client-oid');

    expect(plan).toMatchObject({
      id: 'plan-1',
      clientOid: 'tp-client-oid',
      planOrderId: 'bitget-plan-1',
      filledQuantity: '0',
      lastEventId: undefined,
      status: 'placed'
    });
    expect(pool.queries).toEqual([
      expect.objectContaining({
        text: expect.stringContaining('WHERE client_oid = $1'),
        values: ['tp-client-oid']
      })
    ]);
    expect(pool.queries[0]?.text).not.toContain('market');
    expect(pool.queries[0]?.text).not.toMatch(/WHERE[^;]*(trigger_price|planned_quantity|kind)/s);
  });

  it('stores a verified order ID, latest event ID, cumulative fill, and filled status with parameters', async () => {
    const pool = new FakePool();
    const repository = new PostgresAccountOrderRepository(pool as unknown as Pool);

    await repository.updateExitPlanFromExchangeEvent({
      id: 'plan-1',
      planOrderId: 'bitget-plan-1',
      lastEventId: 'event-2',
      filledQuantity: '1.25',
      status: 'filled'
    });

    expect(pool.queries).toEqual([
      expect.objectContaining({
        text: expect.stringContaining('UPDATE account_exit_plans'),
        values: ['plan-1', 'bitget-plan-1', 'event-2', '1.25', 'filled']
      })
    ]);
  });

  it('stores a cancelled status transition with the latest event ID', async () => {
    const pool = new FakePool();
    const repository = new PostgresAccountOrderRepository(pool as unknown as Pool);

    await repository.updateExitPlanFromExchangeEvent({
      id: 'plan-1',
      planOrderId: 'bitget-plan-1',
      lastEventId: 'event-3',
      filledQuantity: '0.5',
      status: 'cancelled'
    });

    expect(pool.queries[0]).toMatchObject({
      values: ['plan-1', 'bitget-plan-1', 'event-3', '0.5', 'cancelled']
    });
  });

  it('ignores a stale event that would reduce cumulative fill or overwrite a terminal plan', async () => {
    const pool = new FakePool();
    const repository = new PostgresAccountOrderRepository(pool as unknown as Pool);

    const applied = await repository.updateExitPlanFromExchangeEvent({
      id: 'plan-1',
      planOrderId: 'bitget-plan-1',
      lastEventId: 'older-event',
      filledQuantity: '0.5',
      status: 'placed'
    });

    expect(applied).toBe(false);
    expect(pool.queries[0]?.text).toMatch(/status NOT IN \('filled', 'cancelled'\)/);
    expect(pool.queries[0]?.text).toMatch(/filled_quantity <= \$4/);
  });

  it('ignores an exchange event whose order ID differs from the stored plan order ID', async () => {
    const pool = new FakePool();
    const repository = new PostgresAccountOrderRepository(pool as unknown as Pool);

    const applied = await repository.updateExitPlanFromExchangeEvent({
      id: 'plan-1',
      planOrderId: 'different-bitget-plan',
      lastEventId: 'event-4',
      filledQuantity: '1.25',
      status: 'filled'
    });

    expect(applied).toBe(false);
    expect(pool.queries[0]?.text).toMatch(/plan_order_id IS NULL OR plan_order_id = \$2/);
  });
});

function exitPlanRow(): Record<string, unknown> {
  return {
    id: 'plan-1',
    account_order_id: 'order-1',
    kind: 'tp',
    tp_index: 0,
    client_oid: 'tp-client-oid',
    plan_order_id: 'bitget-plan-1',
    trigger_price: '100',
    planned_quantity: '2',
    filled_quantity: '0',
    last_event_id: null,
    status: 'placed',
    error_message: null
  };
}

function accountOrderRow(): Record<string, unknown> {
  return {
    id: 'order-1',
    exchange_account_id: 'account-1',
    signal_id: 'signal-1',
    client_oid: 'entry-client-oid',
    entry_order_id: 'bitget-entry-1',
    market: 'ETHUSDT',
    direction: 'short',
    requested_quantity: '8',
    filled_quantity: '8',
    status: 'placed',
    error_message: null
  };
}
