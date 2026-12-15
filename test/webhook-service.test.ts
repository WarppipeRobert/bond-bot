import { describe, expect, it } from 'vitest';
import type { SignalEvent, SignalPayload, WebhookRecord } from '../src/domain/signal.js';
import type { SignalPublisher } from '../src/publishers/signal-publisher.js';
import type { WebhookRepository } from '../src/repositories/webhook-repository.js';
import { SecretGuard } from '../src/security/secret-guard.js';
import { SourceIpGuard } from '../src/security/source-ip-guard.js';
import { WebhookService } from '../src/services/webhook-service.js';

class InMemoryWebhookRepository implements WebhookRepository {
  readonly records: WebhookRecord[] = [];

  async createReceived(record: WebhookRecord): Promise<void> {
    this.records.push(record);
  }

  async markPublished(id: string): Promise<void> {
    this.findRecord(id).status = 'published';
  }

  async markFailed(id: string, errorMessage: string): Promise<void> {
    const record = this.findRecord(id);
    record.status = 'failed';
    record.errorMessage = errorMessage;
  }

  private findRecord(id: string): WebhookRecord {
    const record = this.records.find((candidate) => candidate.id === id);
    if (record === undefined) {
      throw new Error(`Record ${id} not found`);
    }
    return record;
  }
}

class InMemorySignalPublisher implements SignalPublisher {
  readonly events: SignalEvent[] = [];

  async publish(event: SignalEvent): Promise<void> {
    this.events.push(event);
  }
}

class FailingSignalPublisher implements SignalPublisher {
  async publish(_event: SignalEvent): Promise<void> {
    throw new Error('Redis unavailable');
  }
}

class FailingMarkFailedRepository extends InMemoryWebhookRepository {
  override async markFailed(_id: string, _errorMessage: string): Promise<void> {
    throw new Error('Database unavailable');
  }
}

class FailingMarkPublishedRepository extends InMemoryWebhookRepository {
  markFailedCalls = 0;

  override async markPublished(_id: string): Promise<void> {
    throw new Error('Database unavailable');
  }

  override async markFailed(_id: string, _errorMessage: string): Promise<void> {
    this.markFailedCalls += 1;
    await super.markFailed(_id, _errorMessage);
  }
}

function createService(repository: WebhookRepository, publisher: SignalPublisher): WebhookService {
  return new WebhookService(
    new SourceIpGuard(['52.89.214.238']),
    new SecretGuard('ok'),
    repository,
    publisher
  );
}

describe('WebhookService', () => {
  it('rejects an unapproved source IP without storing or publishing', async () => {
    const repository = new InMemoryWebhookRepository();
    const publisher = new InMemorySignalPublisher();
    const service = createService(repository, publisher);

    const result = await service.receive({
      payload: { secret: 'ok', market: 'ETHUSDT.P' },
      sourceIp: '1.1.1.1'
    });

    expect(result).toEqual({ kind: 'unauthorized' });
    expect(repository.records).toEqual([]);
    expect(publisher.events).toEqual([]);
  });

  it('rejects an incorrect secret without storing or publishing', async () => {
    const repository = new InMemoryWebhookRepository();
    const publisher = new InMemorySignalPublisher();
    const service = createService(repository, publisher);

    const result = await service.receive({
      payload: { secret: 'incorrect', market: 'ETHUSDT.P' },
      sourceIp: '52.89.214.238'
    });

    expect(result).toEqual({ kind: 'unauthorized' });
    expect(repository.records).toEqual([]);
    expect(publisher.events).toEqual([]);
  });

  it('stores and publishes the payload without its secret', async () => {
    const repository = new InMemoryWebhookRepository();
    const publisher = new InMemorySignalPublisher();
    const service = createService(repository, publisher);

    const result = await service.receive({
      payload: { secret: 'ok', market: 'ETHUSDT.P' },
      sourceIp: '52.89.214.238'
    });

    expect(result.kind).toBe('accepted');
    expect(repository.records[0].payload).toEqual({ market: 'ETHUSDT.P' });
    expect(repository.records[0].status).toBe('published');
    expect(publisher.events[0].payload).toEqual({ market: 'ETHUSDT.P' });
  });

  it('marks the received record failed before rethrowing a publisher error', async () => {
    const repository = new InMemoryWebhookRepository();
    const service = createService(repository, new FailingSignalPublisher());

    await expect(service.receive({
      payload: { secret: 'ok', market: 'ETHUSDT.P' },
      sourceIp: '52.89.214.238'
    })).rejects.toThrow('Redis unavailable');

    expect(repository.records[0].status).toBe('failed');
    expect(repository.records[0].errorMessage).toBe('Redis unavailable');
    expect(repository.records[0].payload).toEqual({ market: 'ETHUSDT.P' });
  });

  it('rethrows the publisher error when marking the record failed rejects', async () => {
    const repository = new FailingMarkFailedRepository();
    const service = createService(repository, new FailingSignalPublisher());

    await expect(service.receive({
      payload: { secret: 'ok', market: 'ETHUSDT.P' },
      sourceIp: '52.89.214.238'
    })).rejects.toThrow('Redis unavailable');
  });

  it('does not mark the event failed when marking a published event rejects', async () => {
    const repository = new FailingMarkPublishedRepository();
    const publisher = new InMemorySignalPublisher();
    const service = createService(repository, publisher);

    await expect(service.receive({
      payload: { secret: 'ok', market: 'ETHUSDT.P' },
      sourceIp: '52.89.214.238'
    })).rejects.toThrow('Database unavailable');

    expect(publisher.events).toHaveLength(1);
    expect(repository.markFailedCalls).toBe(0);
    expect(repository.records[0].status).toBe('received');
  });
});
