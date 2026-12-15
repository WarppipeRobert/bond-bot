import type { WebhookRecord } from '../domain/signal.js';

export interface WebhookRepository {
  createReceived(record: WebhookRecord): Promise<void>;
  markPublished(id: string): Promise<void>;
  markFailed(id: string, errorMessage: string): Promise<void>;
}
