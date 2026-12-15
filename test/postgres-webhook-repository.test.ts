import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { PostgresWebhookRepository } from '../src/repositories/postgres-webhook-repository.js';

interface QueryCall {
  text: string;
  values: readonly unknown[];
}

class FakePool {
  readonly queries: QueryCall[] = [];

  async query(text: string, values: readonly unknown[]): Promise<void> {
    this.queries.push({ text, values });
  }
}

describe('PostgresWebhookRepository', () => {
  it('inserts a received webhook with JSON payload', async () => {
    const pool = new FakePool();
    const repository = new PostgresWebhookRepository(pool as unknown as Pool);

    await repository.createReceived({
      id: 'id',
      receivedAt: new Date('2026-07-18T00:00:00.000Z'),
      sourceIp: '52.89.214.238',
      payload: { market: 'ETHUSDT.P' },
      status: 'received'
    });

    expect(pool.queries[0]).toMatchObject({
      text: expect.stringContaining('INSERT INTO webhooks'),
      values: expect.arrayContaining(['id', '52.89.214.238', '{"market":"ETHUSDT.P"}', 'received'])
    });
  });

  it('marks a webhook as published using its id parameter', async () => {
    const pool = new FakePool();
    const repository = new PostgresWebhookRepository(pool as unknown as Pool);

    await repository.markPublished('id');

    expect(pool.queries).toEqual([
      expect.objectContaining({
        text: expect.stringContaining('UPDATE webhooks'),
        values: ['published', 'id']
      })
    ]);
  });

  it('marks a webhook as failed using parameters', async () => {
    const pool = new FakePool();
    const repository = new PostgresWebhookRepository(pool as unknown as Pool);

    await repository.markFailed('id', 'Redis unavailable');

    expect(pool.queries).toEqual([
      expect.objectContaining({
        text: expect.stringContaining('UPDATE webhooks'),
        values: ['failed', 'Redis unavailable', 'id']
      })
    ]);
  });
});
