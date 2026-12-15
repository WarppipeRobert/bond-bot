import type { Pool } from 'pg';
import type { WebhookRecord } from '../domain/signal.js';
import type { WebhookRepository } from './webhook-repository.js';

export class PostgresWebhookRepository implements WebhookRepository {
  constructor(private readonly pool: Pool) {}

  async createReceived(record: WebhookRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO webhooks (id, received_at, source_ip, payload, status)
       VALUES ($1, $2, $3, $4::jsonb, $5)`,
      [record.id, record.receivedAt, record.sourceIp, JSON.stringify(record.payload), 'received']
    );
  }

  async markPublished(id: string): Promise<void> {
    await this.pool.query(
      'UPDATE webhooks SET status = $1 WHERE id = $2',
      ['published', id]
    );
  }

  async markFailed(id: string, errorMessage: string): Promise<void> {
    await this.pool.query(
      'UPDATE webhooks SET status = $1, error_message = $2 WHERE id = $3',
      ['failed', errorMessage, id]
    );
  }
}
