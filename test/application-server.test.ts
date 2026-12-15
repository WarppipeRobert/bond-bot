import { EventEmitter } from 'node:events';
import type { Server } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { ApplicationServer } from '../src/application-server.js';
import type { AppConfig } from '../src/config/config.js';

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

class FakeHttpServer extends EventEmitter {
  closeCalls = 0;

  close(callback: (error?: Error) => void): this {
    this.closeCalls += 1;
    callback();
    return this;
  }
}

class FakeApplication {
  readonly httpServer = new FakeHttpServer();
  listenCalls = 0;
  private listening?: () => void;

  constructor(private readonly events: string[] = []) {}

  listen(_port: number, listening: () => void): Server {
    this.listenCalls += 1;
    this.events.push('http');
    this.listening = listening;
    return this.httpServer as unknown as Server;
  }

  succeed(): void { this.listening?.(); }
  fail(error: Error): void { this.httpServer.emit('error', error); }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function createApplicationServer(overrides: {
  app?: FakeApplication;
  events?: string[];
  startPolling?: () => Promise<void>;
  stopPolling?: () => Promise<void>;
  stopSubscriber?: () => Promise<void>;
  stopStreams?: () => Promise<void>;
} = {}): {
  server: ApplicationServer;
  app: FakeApplication;
  streams: { start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> };
  subscriber: { start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> };
  polling: {
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    fail(error: unknown): void;
  };
  scheduler: { start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> };
  publisher: { quit: ReturnType<typeof vi.fn> };
  subscriberClient: { quit: ReturnType<typeof vi.fn> };
  pool: { end: ReturnType<typeof vi.fn> };
} {
  const events = overrides.events ?? [];
  const app = overrides.app ?? new FakeApplication(events);
  const streams = {
    start: vi.fn(async () => { events.push('streams'); }),
    stop: vi.fn(overrides.stopStreams ?? (async () => undefined))
  };
  const subscriber = {
    start: vi.fn(async () => { events.push('subscriber'); }),
    stop: vi.fn(overrides.stopSubscriber ?? (async () => undefined))
  };
  let pollingFailureHandler: (error: unknown) => void = () => undefined;
  const polling = {
    start: vi.fn(async (handleFailure?: (error: unknown) => void) => {
      pollingFailureHandler = handleFailure ?? pollingFailureHandler;
      await (overrides.startPolling ?? (async () => { events.push('telegram'); }))();
    }),
    stop: vi.fn(overrides.stopPolling ?? (async () => undefined)),
    fail: (error: unknown): void => { pollingFailureHandler(error); }
  };
  const publisher = { quit: vi.fn(async () => 'OK') };
  const subscriberClient = { quit: vi.fn(async () => 'OK') };
  const pool = { end: vi.fn(async () => undefined) };
  const scheduler = { start: vi.fn(), stop: vi.fn() };
  return {
    app,
    streams,
    subscriber,
    polling,
    scheduler,
    publisher,
    subscriberClient,
    pool,
    server: new ApplicationServer(
      config,
      app as never,
      publisher as never,
      subscriberClient as never,
      pool as never,
      subscriber as never,
      streams,
      polling,
      scheduler
    )
  };
}

describe('ApplicationServer lifecycle', () => {
  it('does not resolve startup until HTTP is listening', async () => {
    const { server, app } = createApplicationServer();

    const started = server.start();
    let settled = false;
    void started.then(() => { settled = true; });
    await vi.waitFor(() => expect(app.listenCalls).toBe(1));
    expect(settled).toBe(false);

    app.succeed();
    await expect(started).resolves.toBeUndefined();
  });

  it('starts private streams, Redis subscription, and Telegram polling before HTTP', async () => {
    const events: string[] = [];
    const lifecycle = createApplicationServer({ events });

    const started = lifecycle.server.start();
    await vi.waitFor(() => expect(lifecycle.app.listenCalls).toBe(1));

    expect(events).toEqual(['streams', 'subscriber', 'telegram', 'http']);
    lifecycle.app.succeed();
    await started;
  });

  it('rolls back streams, subscriber, and resources on asynchronous listen error', async () => {
    const lifecycle = createApplicationServer();
    const started = lifecycle.server.start();
    await vi.waitFor(() => expect(lifecycle.app.listenCalls).toBe(1));

    lifecycle.app.fail(new Error('address in use'));

    await expect(started).rejects.toThrow('address in use');
    expect(lifecycle.streams.stop).toHaveBeenCalledTimes(1);
    expect(lifecycle.subscriber.stop).toHaveBeenCalledTimes(1);
    expect(lifecycle.polling.stop).toHaveBeenCalledTimes(1);
    expect(lifecycle.publisher.quit).toHaveBeenCalledTimes(1);
    expect(lifecycle.subscriberClient.quit).toHaveBeenCalledTimes(1);
    expect(lifecycle.pool.end).toHaveBeenCalledTimes(1);
  });

  it('waits for every lifecycle to stop before closing Redis or PostgreSQL', async () => {
    const streamDrain = deferred();
    const subscriberDrain = deferred();
    const pollingDrain = deferred();
    const lifecycle = createApplicationServer({
      stopStreams: () => streamDrain.promise,
      stopSubscriber: () => subscriberDrain.promise,
      stopPolling: () => pollingDrain.promise
    });

    const shutdown = lifecycle.server.shutdown();
    await vi.waitFor(() => expect(lifecycle.streams.stop).toHaveBeenCalledTimes(1));
    expect(lifecycle.subscriber.stop).toHaveBeenCalledTimes(1);
    expect(lifecycle.polling.stop).toHaveBeenCalledTimes(1);
    expect(lifecycle.publisher.quit).not.toHaveBeenCalled();
    expect(lifecycle.subscriberClient.quit).not.toHaveBeenCalled();
    expect(lifecycle.pool.end).not.toHaveBeenCalled();

    streamDrain.resolve();
    subscriberDrain.resolve();
    pollingDrain.resolve();
    await shutdown;
    expect(lifecycle.publisher.quit).toHaveBeenCalledTimes(1);
    expect(lifecycle.subscriberClient.quit).toHaveBeenCalledTimes(1);
    expect(lifecycle.pool.end).toHaveBeenCalledTimes(1);
  });

  it('rolls back all lifecycles and resources when Telegram polling fails to start', async () => {
    const lifecycle = createApplicationServer({
      startPolling: async () => { throw new Error('Telegram unavailable'); }
    });

    await expect(lifecycle.server.start()).rejects.toThrow('Telegram unavailable');

    expect(lifecycle.app.listenCalls).toBe(0);
    expect(lifecycle.streams.stop).toHaveBeenCalledTimes(1);
    expect(lifecycle.subscriber.stop).toHaveBeenCalledTimes(1);
    expect(lifecycle.polling.stop).toHaveBeenCalledTimes(1);
    expect(lifecycle.publisher.quit).toHaveBeenCalledTimes(1);
    expect(lifecycle.subscriberClient.quit).toHaveBeenCalledTimes(1);
    expect(lifecycle.pool.end).toHaveBeenCalledTimes(1);
  });

  it('shuts down the application when Telegram polling fails after startup', async () => {
    const originalExitCode = process.exitCode;
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const lifecycle = createApplicationServer();
    const started = lifecycle.server.start();
    await vi.waitFor(() => expect(lifecycle.app.listenCalls).toBe(1));
    lifecycle.app.succeed();
    await started;

    const secretBearingError = 'polling failed for token 123456:ABC-secret';
    lifecycle.polling.fail(new Error(secretBearingError));

    await vi.waitFor(() => expect(lifecycle.pool.end).toHaveBeenCalledTimes(1));
    expect(lifecycle.streams.stop).toHaveBeenCalledTimes(1);
    expect(lifecycle.subscriber.stop).toHaveBeenCalledTimes(1);
    expect(lifecycle.polling.stop).toHaveBeenCalledTimes(1);
    expect(lifecycle.publisher.quit).toHaveBeenCalledTimes(1);
    expect(lifecycle.subscriberClient.quit).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
    expect(report).toHaveBeenCalledWith('Telegram polling stopped unexpectedly');
    expect(report.mock.calls.flat().join(' ')).not.toContain(secretBearingError);

    report.mockRestore();
    process.exitCode = originalExitCode;
  });

  it('settles every shutdown operation before reporting a lifecycle failure', async () => {
    const lifecycle = createApplicationServer({
      stopPolling: async () => { throw new Error('Telegram stop failed'); },
      stopStreams: async () => { throw new Error('stream stop failed'); },
      stopSubscriber: async () => { throw new Error('subscriber stop failed'); }
    });

    await expect(lifecycle.server.shutdown()).rejects.toThrow('stream stop failed');

    expect(lifecycle.streams.stop).toHaveBeenCalledTimes(1);
    expect(lifecycle.subscriber.stop).toHaveBeenCalledTimes(1);
    expect(lifecycle.polling.stop).toHaveBeenCalledTimes(1);
    expect(lifecycle.publisher.quit).toHaveBeenCalledTimes(1);
    expect(lifecycle.subscriberClient.quit).toHaveBeenCalledTimes(1);
    expect(lifecycle.pool.end).toHaveBeenCalledTimes(1);
  });
});
