import { describe, expect, it } from 'vitest';
import type { Redis } from 'ioredis';
import { RedisSignalPublisher } from '../src/publishers/redis-signal-publisher.js';

class FakeRedis {
  readonly messages: Array<[string, string]> = [];

  async publish(channel: string, message: string): Promise<number> {
    this.messages.push([channel, message]);
    return 1;
  }
}

describe('RedisSignalPublisher', () => {
  it('publishes JSON to the trading signal channel', async () => {
    const redis = new FakeRedis();
    const publisher = new RedisSignalPublisher(redis as unknown as Redis);

    await publisher.publish({
      id: 'id',
      receivedAt: '2026-07-18T00:00:00.000Z',
      sourceIp: '52.89.214.238',
      payload: { market: 'ETHUSDT.P' }
    });

    expect(redis.messages).toEqual([[
      'trading:signal',
      JSON.stringify({
        id: 'id',
        receivedAt: '2026-07-18T00:00:00.000Z',
        sourceIp: '52.89.214.238',
        payload: { market: 'ETHUSDT.P' }
      })
    ]]);
  });
});
