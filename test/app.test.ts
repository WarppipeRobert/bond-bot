import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import type { AppConfig } from '../src/config/config.js';
import type { SignalEvent } from '../src/domain/signal.js';
import type { SignalPublisher } from '../src/publishers/signal-publisher.js';
import type { WebhookRecord } from '../src/domain/signal.js';
import type { WebhookRepository } from '../src/repositories/webhook-repository.js';
import { SecretGuard } from '../src/security/secret-guard.js';
import { SourceIpGuard } from '../src/security/source-ip-guard.js';
import { WebhookService } from '../src/services/webhook-service.js';

class InMemoryWebhookRepository implements WebhookRepository {
  async createReceived(_record: WebhookRecord): Promise<void> {}

  async markPublished(_id: string): Promise<void> {}

  async markFailed(_id: string, _errorMessage: string): Promise<void> {}
}

class SuccessfulSignalPublisher implements SignalPublisher {
  async publish(_event: SignalEvent): Promise<void> {}
}

class FailingSignalPublisher implements SignalPublisher {
  async publish(_event: SignalEvent): Promise<void> {
    throw new Error('Redis unavailable');
  }
}

const config: AppConfig = {
  accountDispatchConcurrency: 5,
  credentialEncryptionKey: Buffer.alloc(32).toString('base64'),
  databaseUrl: 'postgres://localhost/bond_bot',
  port: 3000,
  processRole: 'all',
  redisUrl: 'redis://localhost:6379',
  telegramAdminUserNames: [],
  telegramAllowedUserNames: ['101'],
  telegramBotToken: 'test-token',
  tradingViewAllowedIps: ['52.89.214.238'],
  trustProxyHops: 1,
  webhookSecret: 'ok'
};

function createWebhookService(publisher: SignalPublisher = new SuccessfulSignalPublisher()): WebhookService {
  return new WebhookService(
    new SourceIpGuard(config.tradingViewAllowedIps),
    new SecretGuard(config.webhookSecret),
    new InMemoryWebhookRepository(),
    publisher
  );
}

describe('createApp', () => {
  it('returns 401 for a request whose forwarded IP is not allowlisted', async () => {
    const app = createApp({ config, webhookService: createWebhookService() });

    await request(app)
      .post('/webhooks/tradingview')
      .set('X-Forwarded-For', '1.1.1.1')
      .send({ secret: 'ok' })
      .expect(401);
  });

  it('returns 401 for a request with an incorrect secret', async () => {
    const app = createApp({ config, webhookService: createWebhookService() });

    await request(app)
      .post('/webhooks/tradingview')
      .set('X-Forwarded-For', '52.89.214.238')
      .send({ secret: 'incorrect' })
      .expect(401);
  });

  it('returns an accepted ID after an authenticated request', async () => {
    const app = createApp({ config, webhookService: createWebhookService() });

    const response = await request(app)
      .post('/webhooks/tradingview')
      .set('X-Forwarded-For', '52.89.214.238')
      .send({ secret: 'ok', market: 'ETHUSDT.P' })
      .expect(200);

    expect(response.body).toEqual({ accepted: true, id: expect.any(String) });
  });

  it('returns 400 for malformed JSON', async () => {
    const app = createApp({ config, webhookService: createWebhookService() });

    await request(app)
      .post('/webhooks/tradingview')
      .set('Content-Type', 'application/json')
      .send('{')
      .expect(400);
  });

  it('returns 500 when the webhook service fails unexpectedly', async () => {
    const app = createApp({ config, webhookService: createWebhookService(new FailingSignalPublisher()) });

    await request(app)
      .post('/webhooks/tradingview')
      .set('X-Forwarded-For', '52.89.214.238')
      .send({ secret: 'ok' })
      .expect(500);
  });

  it('returns an OK health response', async () => {
    const app = createApp({ config, webhookService: createWebhookService() });

    const response = await request(app).get('/health').expect(200);

    expect(response.body).toEqual({ status: 'ok' });
  });
});
