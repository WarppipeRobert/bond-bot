import type { Pool } from 'pg';

export interface StrategySubscriptionRepository {
  /** Strategy IDs each given account trades (accounts without any are absent). */
  listByAccountIds(accountIds: readonly string[]): Promise<ReadonlyMap<string, readonly number[]>>;
  /** IDs of the accounts that trade a strategy. */
  listAccountIds(strategyId: number): Promise<ReadonlySet<string>>;
  add(accountId: string, strategyIds: readonly number[]): Promise<void>;
  remove(accountId: string, strategyIds: readonly number[]): Promise<void>;
}

export class PostgresStrategySubscriptionRepository implements StrategySubscriptionRepository {
  public constructor(private readonly pool: Pick<Pool, 'query'>) {}

  public async listByAccountIds(accountIds: readonly string[]): Promise<ReadonlyMap<string, readonly number[]>> {
    const result = new Map<string, number[]>();
    if (accountIds.length === 0) return result;
    const rows = await this.pool.query<{ exchange_account_id: string; strategy_id: number }>(
      `SELECT exchange_account_id, strategy_id FROM account_strategy_subscriptions
       WHERE exchange_account_id = ANY($1::uuid[]) ORDER BY strategy_id`,
      [accountIds]
    );
    for (const row of rows.rows) {
      const ids = result.get(row.exchange_account_id) ?? [];
      ids.push(row.strategy_id);
      result.set(row.exchange_account_id, ids);
    }
    return result;
  }

  public async listAccountIds(strategyId: number): Promise<ReadonlySet<string>> {
    const rows = await this.pool.query<{ exchange_account_id: string }>(
      'SELECT exchange_account_id FROM account_strategy_subscriptions WHERE strategy_id = $1',
      [strategyId]
    );
    return new Set(rows.rows.map((row) => row.exchange_account_id));
  }

  public async add(accountId: string, strategyIds: readonly number[]): Promise<void> {
    if (strategyIds.length === 0) return;
    await this.pool.query(
      `INSERT INTO account_strategy_subscriptions (exchange_account_id, strategy_id)
       SELECT $1, unnest($2::int[]) ON CONFLICT DO NOTHING`,
      [accountId, strategyIds]
    );
  }

  public async remove(accountId: string, strategyIds: readonly number[]): Promise<void> {
    if (strategyIds.length === 0) return;
    await this.pool.query(
      'DELETE FROM account_strategy_subscriptions WHERE exchange_account_id = $1 AND strategy_id = ANY($2::int[])',
      [accountId, strategyIds]
    );
  }
}
