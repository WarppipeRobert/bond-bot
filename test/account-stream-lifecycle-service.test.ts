import { describe, expect, it, vi } from 'vitest';
import type { ExchangeAccount } from '../src/accounts/account-repository.js';
import { AccountStreamLifecycleService } from '../src/accounts/account-stream-lifecycle-service.js';

describe('AccountStreamLifecycleService', () => {
  it('connects, persists credentials, and starts stream on success', async () => {
    const account = dummyAccount('acc1');
    const accountService = {
      connect: vi.fn(async () => account),
      list: vi.fn(async () => [account]),
      disconnect: vi.fn(async () => true)
    };
    const streamRegistry = {
      startAccount: vi.fn(async () => undefined),
      stopAccount: vi.fn(async () => undefined)
    };
    const service = new AccountStreamLifecycleService(
      accountService as any,
      streamRegistry
    );

    const result = await service.connect('user1', 'acc1', {
      apiKey: 'key',
      apiSecret: 'secret',
      passphrase: 'pass'
    });

    expect(result).toBe(account);
    expect(accountService.connect).toHaveBeenCalledWith('user1', 'acc1', {
      apiKey: 'key',
      apiSecret: 'secret',
      passphrase: 'pass'
    }, 'bybit', 'mainnet');
    expect(streamRegistry.startAccount).toHaveBeenCalledWith(account);
  });

  it('rolls back database account when stream startup fails', async () => {
    const account = dummyAccount('acc1');
    const accountService = {
      connect: vi.fn(async () => account),
      list: vi.fn(async () => []),
      disconnect: vi.fn(async () => true)
    };
    const streamRegistry = {
      startAccount: vi.fn(async () => { throw new Error('stream start failed'); }),
      stopAccount: vi.fn(async () => undefined)
    };
    const service = new AccountStreamLifecycleService(
      accountService as any,
      streamRegistry
    );

    await expect(
      service.connect('user1', 'acc1', {
        apiKey: 'key',
        apiSecret: 'secret',
        passphrase: 'pass'
      })
    ).rejects.toThrow('stream start failed');

    expect(accountService.disconnect).toHaveBeenCalledWith('user1', 'acc1');
  });

  it('stops stream first then deletes account on disconnect', async () => {
    const account = dummyAccount('acc1');
    const accountService = {
      connect: vi.fn(async () => account),
      list: vi.fn(async () => [account]),
      disconnect: vi.fn(async () => true)
    };
    const streamRegistry = {
      startAccount: vi.fn(async () => undefined),
      stopAccount: vi.fn(async () => undefined)
    };
    const service = new AccountStreamLifecycleService(
      accountService as any,
      streamRegistry
    );

    const disconnected = await service.disconnect('user1', 'acc1');

    expect(disconnected).toBe(true);
    expect(streamRegistry.stopAccount).toHaveBeenCalledWith(account.id);
    expect(accountService.disconnect).toHaveBeenCalledWith('user1', 'acc1');
  });

  it('preserves account in database when stream stop fails during disconnect', async () => {
    const account = dummyAccount('acc1');
    const accountService = {
      connect: vi.fn(async () => account),
      list: vi.fn(async () => [account]),
      disconnect: vi.fn(async () => true)
    };
    const streamRegistry = {
      startAccount: vi.fn(async () => undefined),
      stopAccount: vi.fn(async () => { throw new Error('stream stop failed'); })
    };
    const service = new AccountStreamLifecycleService(
      accountService as any,
      streamRegistry
    );

    await expect(service.disconnect('user1', 'acc1')).rejects.toThrow('stream stop failed');
    expect(accountService.disconnect).not.toHaveBeenCalled();
  });
});

function dummyAccount(name: string): ExchangeAccount {
  return {
    id: `id-${name}`,
    telegramUserId: 'user1',
    name,
    exchange: 'bybit',
    environment: 'mainnet',
    apiKey: { cipherText: 'k', iv: 'i', authTag: 't' },
    apiSecret: { cipherText: 's', iv: 'i', authTag: 't' },
    passphrase: { cipherText: 'p', iv: 'i', authTag: 't' },
    isActive: true,
    createdAt: new Date('2026-07-20T00:00:00.000Z')
  };
}
