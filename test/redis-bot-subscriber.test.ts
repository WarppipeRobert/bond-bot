import { describe, expect, it, vi } from 'vitest';
import type { Redis } from 'ioredis';
import { RedisBotSubscriber } from '../src/bot/redis-bot-subscriber.js';
import type { SignalEvent } from '../src/domain/signal.js';
import type { SignalHandler } from '../src/bot/signal-handler.js';

class FakeRedis {
  subscribed: string[] = [];
  unsubscribed: string[] = [];
  listeners = 0;
  private messageListener?: (channel: string, message: string) => unknown;

  async subscribe(_channel: string): Promise<number> {
    this.subscribed.push(_channel);
    return 1;
  }

  on(_event: string, listener: (...arguments_: string[]) => unknown): this {
    this.listeners += 1;
    this.messageListener = listener;
    return this;
  }

  off(_event: string, _listener: (...arguments_: string[]) => unknown): this {
    this.listeners -= 1;
    this.messageListener = undefined;
    return this;
  }

  async unsubscribe(channel: string): Promise<number> {
    this.unsubscribed.push(channel);
    return 0;
  }

  emitMessage(channel: string, message: string): unknown {
    return this.messageListener?.(channel, message);
  }
}

class RecordingSignalHandler implements SignalHandler {
  readonly received: SignalEvent[] = [];

  async handleSignal(signal: SignalEvent): Promise<void> {
    this.received.push(signal);
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

const signal = JSON.stringify({
  id: 'id',
  receivedAt: '2026-07-18T00:00:00.000Z',
  sourceIp: '52.89.214.238',
  payload: { market: 'ETHUSDT.P' }
});

describe('RedisBotSubscriber', () => {
  it('removes its subscription and listener when stopped', async () => {
    const redis = new FakeRedis();
    const subscriber = new RedisBotSubscriber(redis as unknown as Redis, new RecordingSignalHandler());

    await subscriber.start();
    await subscriber.stop();

    expect(redis.subscribed).toEqual(['trading:signal']);
    expect(redis.unsubscribed).toEqual(['trading:signal']);
    expect(redis.listeners).toBe(0);
  });

  it('passes a received trading signal to the handler', async () => {
    const handler = new RecordingSignalHandler();
    const subscriber = new RedisBotSubscriber(new FakeRedis() as unknown as Redis, handler);

    await subscriber.onMessage(
      'trading:signal',
      JSON.stringify({
        id: 'id',
        receivedAt: '2026-07-18T00:00:00.000Z',
        sourceIp: '52.89.214.238',
        payload: { market: 'ETHUSDT.P' }
      })
    );

    expect(handler.received).toHaveLength(1);
  });

  it('waits for an accepted signal to finish before stop resolves', async () => {
    const redis = new FakeRedis();
    const handling = deferred();
    const handler = { handleSignal: vi.fn(() => handling.promise) };
    const subscriber = new RedisBotSubscriber(redis as unknown as Redis, handler);
    await subscriber.start();

    redis.emitMessage('trading:signal', signal);
    const stopping = subscriber.stop();
    let stopped = false;
    void stopping.then(() => { stopped = true; });
    await Promise.resolve();

    expect(redis.listeners).toBe(0);
    expect(redis.unsubscribed).toEqual(['trading:signal']);
    expect(stopped).toBe(false);

    handling.resolve();
    await expect(stopping).resolves.toBeUndefined();
  });

  it('owns and reports a rejected message handler without blocking later signals', async () => {
    const redis = new FakeRedis();
    const failure = new Error('dispatch failed');
    const handler = {
      handleSignal: vi.fn()
        .mockRejectedValueOnce(failure)
        .mockResolvedValueOnce(undefined)
    };
    const reportError = vi.fn();
    const subscriber = new RedisBotSubscriber(
      redis as unknown as Redis,
      handler,
      reportError
    );
    await subscriber.start();

    const listenerResult = redis.emitMessage('trading:signal', signal);
    if (listenerResult instanceof Promise) void listenerResult.catch(() => undefined);
    expect(listenerResult).toBeUndefined();
    await vi.waitFor(() => expect(reportError).toHaveBeenCalledWith(failure));

    redis.emitMessage('trading:signal', signal);
    await subscriber.stop();

    expect(handler.handleSignal).toHaveBeenCalledTimes(2);
  });
});
