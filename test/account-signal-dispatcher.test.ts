import { describe, expect, it, vi } from 'vitest';
import type { ExchangeAccount } from '../src/accounts/account-repository.js';
import { AccountSignalDispatcher } from '../src/dispatch/account-signal-dispatcher.js';
import type { SignalEvent } from '../src/domain/signal.js';

function account(id: string, isActive = true): ExchangeAccount {
  return {
    id,
    telegramUserId: `user-${id}`,
    name: `account-${id}`,
    exchange: 'bitget',
    environment: 'mainnet',
    apiKey: { cipherText: 'encrypted-key', iv: 'iv', authTag: 'tag' },
    apiSecret: { cipherText: 'encrypted-secret', iv: 'iv', authTag: 'tag' },
    passphrase: { cipherText: 'encrypted-passphrase', iv: 'iv', authTag: 'tag' },
    isActive,
    createdAt: new Date('2026-07-20T00:00:00.000Z')
  };
}

const signal: SignalEvent = {
  id: 'signal-1', receivedAt: '2026-07-20T00:00:00.000Z', sourceIp: '127.0.0.1',
  payload: { market: 'ETHUSDT.P', direction: 'buy', position: 'open', quantity: '2' }
};

describe('AccountSignalDispatcher', () => {
  it('executes every active account and sends a success notification', async () => {
    const accounts = [account('one'), account('two')];
    const executed: ExchangeAccount[] = [];
    const successes: string[] = [];
    const dispatcher = new AccountSignalDispatcher(
      { listActive: async () => accounts },
      { execute: async (target) => { executed.push(target); return { filledQuantity: '2' }; } },
      {
        notifySuccess: async (target) => { successes.push(target.id); },
        notifyFailure: async () => {},
        notifySignalReceived: async () => {}
      }
    );

    await dispatcher.handleSignal(signal);

    expect(executed).toEqual(accounts);
    expect(successes).toEqual(['one', 'two']);
  });

  it('notifies a failed account and continues dispatching other accounts', async () => {
    const executed: string[] = [];
    const failures: string[] = [];
    const dispatcher = new AccountSignalDispatcher(
      { listActive: async () => [account('bad'), account('good')] },
      { execute: async (target) => {
        executed.push(target.id);
        if (target.id === 'bad') throw new Error('Bitget response includes api-secret');
        return { filledQuantity: '2' };
      } },
      {
        notifySuccess: async () => {},
        notifyFailure: async (target) => { failures.push(target.id); },
        notifySignalReceived: async () => {}
      }
    );

    await expect(dispatcher.handleSignal(signal)).resolves.toBeUndefined();

    expect(executed).toEqual(['bad', 'good']);
    expect(failures).toEqual(['bad']);
  });

  it('limits in-flight account workflows to the default concurrency of five', async () => {
    let active = 0;
    let peak = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const dispatcher = new AccountSignalDispatcher(
      { listActive: async () => Array.from({ length: 8 }, (_, index) => account(String(index))) },
      { execute: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await gate;
        active -= 1;
        return { filledQuantity: '2' };
      } },
      {
        notifySuccess: async () => {},
        notifyFailure: async () => {},
        notifySignalReceived: async () => {}
      }
    );

    const dispatch = dispatcher.handleSignal(signal);
    await viWaitFor(() => peak === 5);
    release();
    await dispatch;

    expect(peak).toBe(5);
  });

  it('does not let a slow notification occupy a bounded executor slot', async () => {
    let releaseNotification: () => void = () => undefined;
    const notificationGate = new Promise<void>((resolve) => { releaseNotification = resolve; });
    const executed: string[] = [];
    const dispatcher = new AccountSignalDispatcher(
      { listActive: async () => [account('one'), account('two')] },
      { execute: async (target) => {
        executed.push(target.id);
        return { filledQuantity: target.id === 'one' ? '1' : '2' };
      } },
      {
        notifySuccess: async () => { await notificationGate; },
        notifyFailure: async () => {},
        notifySignalReceived: async () => {}
      },
      1
    );

    await dispatcher.handleSignal(signal);

    expect(executed).toEqual(['one', 'two']);
    releaseNotification();
  });

  it('passes the executor filled quantity to the success notification', async () => {
    const success = vi.fn(async () => {});
    const dispatcher = new AccountSignalDispatcher(
      { listActive: async () => [account('one')] },
      { execute: async () => ({ filledQuantity: '1.75' }) },
      {
        notifySuccess: success,
        notifyFailure: async () => {},
        notifySignalReceived: async () => {}
      }
    );

    await dispatcher.handleSignal(signal);

    expect(success).toHaveBeenCalledWith(account('one'), signal, { filledQuantity: '1.75' });
  });
});

async function viWaitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (condition()) return;
    await Promise.resolve();
  }
  throw new Error('Expected condition was not met');
}
