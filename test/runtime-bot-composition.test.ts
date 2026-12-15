import { describe, expect, it, vi } from 'vitest';
import type { BotError, PollingOptions } from 'grammy';
import { AccountSignalDispatcher } from '../src/dispatch/account-signal-dispatcher.js';
import { TelegramPollingLifecycle } from '../src/telegram/telegram-polling-lifecycle.js';

const runtime = vi.hoisted(() => ({
  applicationServerArguments: [] as unknown[][],
  config: {
    accountDispatchConcurrency: 3,
    credentialEncryptionKey: Buffer.alloc(32).toString('base64'),
    databaseUrl: 'postgres://localhost/bond_bot',
    port: 3000,
    redisUrl: 'redis://localhost:6379',
    telegramAdminUserNames: [],
    telegramAllowedUserNames: ['101'],
    telegramBotToken: 'test-token',
    tradingViewAllowedIps: ['52.89.214.238'],
    trustProxyHops: 1,
    webhookSecret: 'ok'
  }
}));

vi.mock('ioredis', () => ({ Redis: class FakeRedis {} }));
vi.mock('pg', () => ({ Pool: class FakePool {} }));
vi.mock('../src/config/config.js', () => ({ loadConfig: () => runtime.config }));
vi.mock('../src/application-server.js', () => ({
  ApplicationServer: class FakeApplicationServer {
    public constructor(...arguments_: unknown[]) {
      runtime.applicationServerArguments.push(arguments_);
    }

    public async start(): Promise<void> {}
    public async shutdown(): Promise<void> {}
    public handleStartupError(): void {}
  }
}));

describe('TelegramPollingLifecycle', () => {
  it('resolves startup when polling is initialized and waits for polling to stop', async () => {
    let options: PollingOptions | undefined;
    let finishPolling: () => void = () => undefined;
    const polling = new Promise<void>((resolve) => { finishPolling = resolve; });
    const bot = {
      start: vi.fn((pollingOptions?: PollingOptions) => {
        options = pollingOptions;
        return polling;
      }),
      stop: vi.fn(async () => { finishPolling(); }),
      catch: vi.fn()
    };
    const lifecycle = new TelegramPollingLifecycle(bot);

    const starting = lifecycle.start();
    expect(bot.start).toHaveBeenCalledTimes(1);
    expect(options?.allowed_updates).toEqual(['message']);
    await options?.onStart?.({} as never);
    await expect(starting).resolves.toBeUndefined();

    await expect(lifecycle.stop()).resolves.toBeUndefined();
    expect(bot.stop).toHaveBeenCalledTimes(1);
  });

  it('rejects startup when polling initialization fails', async () => {
    const bot = {
      start: vi.fn(async () => { throw new Error('Telegram unavailable'); }),
      stop: vi.fn(async () => undefined),
      catch: vi.fn()
    };

    await expect(new TelegramPollingLifecycle(bot).start()).rejects.toThrow('Telegram unavailable');
  });

  it('reports middleware errors without stopping polling', async () => {
    let options: PollingOptions | undefined;
    let middlewareErrorHandler: ((error: BotError) => unknown) | undefined;
    let finishPolling: () => void = () => undefined;
    const polling = new Promise<void>((resolve) => { finishPolling = resolve; });
    const bot = {
      start: vi.fn((pollingOptions?: PollingOptions) => {
        options = pollingOptions;
        return polling;
      }),
      stop: vi.fn(async () => { finishPolling(); }),
      catch: vi.fn((handler: (error: BotError) => unknown) => { middlewareErrorHandler = handler; })
    };
    const reportError = vi.fn();
    const lifecycle = new TelegramPollingLifecycle(bot, reportError);
    const starting = lifecycle.start();
    await options?.onStart?.({} as never);
    await starting;

    const failure = new Error('command failed');
    await middlewareErrorHandler?.({ error: failure } as BotError);

    expect(reportError).toHaveBeenCalledWith(failure);
    expect(bot.stop).not.toHaveBeenCalled();
    await lifecycle.stop();
  });

  it('reports a polling rejection that happens after startup', async () => {
    let options: PollingOptions | undefined;
    let rejectPolling: (error: Error) => void = () => undefined;
    const polling = new Promise<void>((_resolve, reject) => { rejectPolling = reject; });
    const bot = {
      start: vi.fn((pollingOptions?: PollingOptions) => {
        options = pollingOptions;
        return polling;
      }),
      stop: vi.fn(async () => undefined),
      catch: vi.fn()
    };
    const lifecycle = new TelegramPollingLifecycle(bot);
    const handleFailure = vi.fn();
    const starting = lifecycle.start(handleFailure);
    await options?.onStart?.({} as never);
    await starting;

    const failure = new Error('polling failed');
    rejectPolling(failure);

    await vi.waitFor(() => expect(handleFailure).toHaveBeenCalledWith(failure));
  });
});

describe('production runtime composition', () => {
  it('injects an AccountSignalDispatcher into the Redis subscriber', async () => {
    const { createServer } = await import('../src/server.js');
    runtime.applicationServerArguments.length = 0;

    createServer();

    const arguments_ = runtime.applicationServerArguments.at(-1);
    const subscriber = arguments_?.[5] as { signalHandler?: unknown } | undefined;
    expect(subscriber?.signalHandler).toBeInstanceOf(AccountSignalDispatcher);
    expect(arguments_?.[7]).toBeInstanceOf(TelegramPollingLifecycle);
  });
});
