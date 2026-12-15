import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

describe('exchange accounts migration', () => {
  it('allows only one stop-loss exit plan for each account order', async () => {
    const migration = await readFile(
      new URL('../db/migrations/002-create-exchange-accounts.sql', import.meta.url),
      'utf8'
    );

    expect(migration).toMatch(
      /CREATE UNIQUE INDEX account_exit_plans_one_sl_per_order\s+ON account_exit_plans \(account_order_id\)\s+WHERE kind = 'sl';/
    );
  });
});
