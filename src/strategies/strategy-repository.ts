import type { Pool } from 'pg';
import type { Strategy } from './strategy.js';

export interface StrategyRepository {
  list(): Promise<readonly Strategy[]>;
  /** The strategy whose name matches, ignoring case. */
  findByName(name: string): Promise<Strategy | undefined>;
  /** Registers a strategy; returns the existing one (created: false) if the name is taken. */
  add(name: string): Promise<{ readonly strategy: Strategy; readonly created: boolean }>;
  /** Deletes a strategy and its subscriptions. Undefined when it did not exist. */
  remove(id: number): Promise<{ readonly strategy: Strategy; readonly removedSubscriptions: number } | undefined>;
}

export class PostgresStrategyRepository implements StrategyRepository {
  public constructor(private readonly pool: Pick<Pool, 'query' | 'connect'>) {}

  public async list(): Promise<readonly Strategy[]> {
    return (await this.pool.query<Strategy>('SELECT id, name FROM strategies ORDER BY id')).rows;
  }

  public async findByName(name: string): Promise<Strategy | undefined> {
    const result = await this.pool.query<Strategy>('SELECT id, name FROM strategies WHERE lower(name) = lower($1)', [name]);
    return result.rows[0];
  }

  public async add(name: string): Promise<{ readonly strategy: Strategy; readonly created: boolean }> {
    // Check first: a conflicting INSERT still consumes a sequence value, which
    // would leave gaps in the IDs users type.
    const known = await this.findByName(name);
    if (known !== undefined) return { strategy: known, created: false };
    const inserted = await this.pool.query<Strategy>(
      `INSERT INTO strategies (name) VALUES ($1)
       ON CONFLICT ((lower(name))) DO NOTHING RETURNING id, name`,
      [name]
    );
    const created = inserted.rows[0];
    if (created !== undefined) return { strategy: created, created: true };
    const existing = await this.findByName(name);
    if (existing === undefined) throw new Error(`Strategy "${name}" could not be registered`);
    return { strategy: existing, created: false };
  }

  public async remove(id: number): Promise<{ readonly strategy: Strategy; readonly removedSubscriptions: number } | undefined> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const subscriptions = await client.query('DELETE FROM account_strategy_subscriptions WHERE strategy_id = $1', [id]);
      const removed = await client.query<Strategy>('DELETE FROM strategies WHERE id = $1 RETURNING id, name', [id]);
      await client.query('COMMIT');
      const strategy = removed.rows[0];
      return strategy === undefined ? undefined : { strategy, removedSubscriptions: subscriptions.rowCount ?? 0 };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}
