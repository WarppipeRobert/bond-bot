import type { Redis } from 'ioredis';
import type { SignalEvent } from '../domain/signal.js';
import type { SignalPublisher } from './signal-publisher.js';

export class RedisSignalPublisher implements SignalPublisher {
  constructor(private readonly redis: Redis) {}

  async publish(event: SignalEvent): Promise<void> {
    await this.redis.publish('trading:signal', JSON.stringify(event));
  }
}
