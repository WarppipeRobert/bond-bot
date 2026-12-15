import { describe, expect, it, vi } from 'vitest';
import type { ExchangeAccount } from '../src/accounts/account-repository.js';
import {
  BitgetPrivateOrderStreamManager,
  type BitgetPrivateOrderStreamFactory
} from '../src/exchanges/bitget/bitget-private-order-stream.js';

describe('BitgetPrivateOrderStreamManager', () => {
  it('skips accounts belonging to another exchange', async () => {
    const account = { ...exchangeAccount('demo'), exchange: 'bybit' as const };
    const decrypt = vi.fn((value: { cipherText: string }) => value.cipherText);
    const createStream = vi.fn<BitgetPrivateOrderStreamFactory>(() => ({
      start: vi.fn(),
      stop: async () => undefined
    }));
    const manager = new BitgetPrivateOrderStreamManager(
      { listActive: async () => [account] },
      { decrypt },
      createStream
    );

    await manager.start();
    await manager.startAccount(account);

    expect(createStream).not.toHaveBeenCalled();
    expect(decrypt).not.toHaveBeenCalled();
    await expect(manager.listActive()).resolves.toEqual([]);
  });

  it('starts and decrypts an account exactly once, then lists it as active', async () => {
    const account = exchangeAccount('one');
    const decrypt = vi.fn((value: { cipherText: string }) => `plain-${value.cipherText}`);
    const start = vi.fn();
    const createStream = vi.fn<BitgetPrivateOrderStreamFactory>(() => ({
      start,
      stop: async () => undefined
    }));
    const manager = new BitgetPrivateOrderStreamManager(
      { listActive: async () => [] },
      { decrypt },
      createStream
    );

    await manager.startAccount(account);
    await manager.startAccount(account);

    expect(decrypt).toHaveBeenCalledTimes(3);
    expect(createStream).toHaveBeenCalledTimes(1);
    expect(createStream).toHaveBeenCalledWith(account, {
      apiKey: 'plain-key-one',
      apiSecret: 'plain-secret-one',
      passphrase: 'plain-pass-one'
    });
    expect(start).toHaveBeenCalledTimes(1);
    await expect(manager.listActive()).resolves.toEqual([account]);
  });

  it('removes a failed individual start so the account can be retried', async () => {
    const account = exchangeAccount('one');
    const starts = [
      vi.fn(() => { throw new Error('start failed'); }),
      vi.fn()
    ];
    let startAttempt = 0;
    const createStream = vi.fn<BitgetPrivateOrderStreamFactory>(() => ({
      start: starts[startAttempt++]!,
      stop: async () => undefined
    }));
    const manager = new BitgetPrivateOrderStreamManager(
      { listActive: async () => [] },
      { decrypt: (value) => value.cipherText },
      createStream
    );

    await expect(manager.startAccount(account)).rejects.toThrow('start failed');
    await expect(manager.listActive()).resolves.toEqual([]);

    await manager.startAccount(account);
    expect(createStream).toHaveBeenCalledTimes(2);
    expect(starts[1]).toHaveBeenCalledTimes(1);
    await expect(manager.listActive()).resolves.toEqual([account]);
  });

  it('stops one account idempotently and removes it only after a successful stop', async () => {
    const account = exchangeAccount('one');
    const stop = vi.fn(async () => undefined);
    const manager = managerWithStreams(() => ({ start: vi.fn(), stop }));
    await manager.startAccount(account);

    await manager.stopAccount(account.id);
    await manager.stopAccount(account.id);

    expect(stop).toHaveBeenCalledTimes(1);
    await expect(manager.listActive()).resolves.toEqual([]);
  });

  it('shares a concurrent stop attempt and retains the account when it fails', async () => {
    const account = exchangeAccount('one');
    let rejectStop: (error: Error) => void = () => undefined;
    const stop = vi.fn(() => new Promise<void>((_resolve, reject) => {
      rejectStop = reject;
    }));
    const manager = managerWithStreams(() => ({ start: vi.fn(), stop }));
    await manager.startAccount(account);

    const firstStop = manager.stopAccount(account.id);
    const secondStop = manager.stopAccount(account.id);
    await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
    rejectStop(new Error('stop failed'));

    const results = await Promise.allSettled([firstStop, secondStop]);
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
    expect(stop).toHaveBeenCalledTimes(1);
    await expect(manager.listActive()).resolves.toEqual([account]);
  });

  it('starts a replacement when requested while the existing stream is stopping', async () => {
    const account = exchangeAccount('one');
    let resolveStop: () => void = () => undefined;
    const starts = [vi.fn(), vi.fn()];
    const firstStop = vi.fn(() => new Promise<void>((resolve) => { resolveStop = resolve; }));
    let streamIndex = 0;
    const createStream = vi.fn<BitgetPrivateOrderStreamFactory>(() => {
      const currentIndex = streamIndex++;
      return {
        start: starts[currentIndex]!,
        stop: currentIndex === 0
          ? firstStop
          : async () => undefined
      };
    });
    const manager = new BitgetPrivateOrderStreamManager(
      { listActive: async () => [] },
      { decrypt: (value) => value.cipherText },
      createStream
    );
    await manager.startAccount(account);

    const stopping = manager.stopAccount(account.id);
    const restarting = manager.startAccount(account);
    await vi.waitFor(() => expect(firstStop).toHaveBeenCalledTimes(1));
    resolveStop();
    await Promise.all([stopping, restarting]);

    expect(createStream).toHaveBeenCalledTimes(2);
    expect(starts[0]).toHaveBeenCalledTimes(1);
    expect(starts[1]).toHaveBeenCalledTimes(1);
    await expect(manager.listActive()).resolves.toEqual([account]);
  });

  it('reports a failed pending stop to a concurrent start request', async () => {
    const account = exchangeAccount('one');
    let rejectStop: (error: Error) => void = () => undefined;
    const stop = vi.fn(() => new Promise<void>((_resolve, reject) => {
      rejectStop = reject;
    }));
    const createStream = vi.fn<BitgetPrivateOrderStreamFactory>(() => ({
      start: vi.fn(),
      stop
    }));
    const manager = new BitgetPrivateOrderStreamManager(
      { listActive: async () => [] },
      { decrypt: (value) => value.cipherText },
      createStream
    );
    await manager.startAccount(account);

    const stopping = manager.stopAccount(account.id);
    const restarting = manager.startAccount(account);
    await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
    rejectStop(new Error('stop failed'));

    await expect(stopping).rejects.toThrow('stop failed');
    await expect(restarting).rejects.toThrow('stop failed');
    expect(createStream).toHaveBeenCalledTimes(1);
    await expect(manager.listActive()).resolves.toEqual([account]);
  });

  it('retains an account and its stream when an individual stop fails', async () => {
    const account = exchangeAccount('one');
    const stop = vi.fn()
      .mockRejectedValueOnce(new Error('stop failed'))
      .mockResolvedValueOnce(undefined);
    const createStream = vi.fn<BitgetPrivateOrderStreamFactory>(() => ({
      start: vi.fn(),
      stop
    }));
    const manager = new BitgetPrivateOrderStreamManager(
      { listActive: async () => [] },
      { decrypt: (value) => value.cipherText },
      createStream
    );
    await manager.startAccount(account);

    await expect(manager.stopAccount(account.id)).rejects.toThrow('stop failed');
    await expect(manager.listActive()).resolves.toEqual([account]);

    await manager.startAccount(account);
    expect(createStream).toHaveBeenCalledTimes(1);
    await manager.stopAccount(account.id);
    expect(stop).toHaveBeenCalledTimes(2);
    await expect(manager.listActive()).resolves.toEqual([]);
  });

  it('loads repository accounts through individual starts and rolls them back on startup failure', async () => {
    const accounts = [exchangeAccount('one'), exchangeAccount('two')];
    const stops: string[] = [];
    const manager = new BitgetPrivateOrderStreamManager(
      { listActive: async () => accounts },
      { decrypt: (value) => value.cipherText },
      (account) => ({
        start(): void {
          if (account.id === 'two') throw new Error('second start failed');
        },
        async stop(): Promise<void> { stops.push(account.id); }
      })
    );

    await expect(manager.start()).rejects.toThrow('second start failed');

    expect(stops).toEqual(['one']);
    await expect(manager.listActive()).resolves.toEqual([]);
  });

  it('drains every registered stream on shutdown and retains only stop failures', async () => {
    let resolvePendingStop: () => void = () => undefined;
    const accounts = [
      exchangeAccount('failing'),
      exchangeAccount('pending'),
      exchangeAccount('throwing')
    ];
    const manager = new BitgetPrivateOrderStreamManager(
      { listActive: async () => accounts },
      { decrypt: (value) => value.cipherText },
      (account) => ({
        start(): void {},
        stop: account.id === 'failing'
          ? async () => { throw new Error('async stop failed'); }
          : account.id === 'throwing'
            ? () => { throw new Error('sync stop failed'); }
            : () => new Promise<void>((resolve) => { resolvePendingStop = resolve; })
      })
    );
    await manager.start();

    const stopped = manager.stop();
    void stopped.catch(() => undefined);
    let settled = false;
    void stopped.then(() => { settled = true; }, () => { settled = true; });
    await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
    expect(settled).toBe(false);

    resolvePendingStop();
    await expect(stopped).rejects.toBeInstanceOf(AggregateError);
    await expect(manager.listActive()).resolves.toEqual([accounts[0], accounts[2]]);
  });
});

function managerWithStreams(createStream: BitgetPrivateOrderStreamFactory): BitgetPrivateOrderStreamManager {
  return new BitgetPrivateOrderStreamManager(
    { listActive: async () => [] },
    { decrypt: (value) => value.cipherText },
    createStream
  );
}

function exchangeAccount(id: string): ExchangeAccount {
  return {
    id,
    telegramUserId: '101',
    name: id,
    exchange: 'bitget',
    environment: 'mainnet',
    apiKey: { cipherText: `key-${id}`, iv: 'iv', authTag: 'tag' },
    apiSecret: { cipherText: `secret-${id}`, iv: 'iv', authTag: 'tag' },
    passphrase: { cipherText: `pass-${id}`, iv: 'iv', authTag: 'tag' },
    isActive: true,
    createdAt: new Date('2026-07-20T00:00:00.000Z')
  };
}
