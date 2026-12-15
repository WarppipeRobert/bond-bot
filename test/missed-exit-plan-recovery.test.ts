import { describe, expect, it, vi, beforeEach } from 'vitest';
import { MissedExitPlanRecovery } from '../src/reconciliation/missed-exit-plan-recovery.js';
import type { ExchangeAccount } from '../src/accounts/account-repository.js';

describe('MissedExitPlanRecovery', () => {
  const account: ExchangeAccount = {
    id: 'acc-1',
    telegramUserId: '12345',
    name: 'test-account',
    exchange: 'bitget',
    environment: 'mainnet',
    apiKey: { cipherText: 'encKey', iv: 'iv', authTag: 'tag' },
    apiSecret: { cipherText: 'encSecret', iv: 'iv', authTag: 'tag' },
    passphrase: { cipherText: 'encPass', iv: 'iv', authTag: 'tag' },
    isActive: true,
    createdAt: new Date()
  };

  const pool = {
    query: vi.fn()
  };

  const accountRepository = {
    listActive: vi.fn()
  };

  const orderRepository = {
    findExitPlansByAccountOrderId: vi.fn(),
    updateExitPlanFromExchangeEvent: vi.fn(),
    markExitPlanCancelled: vi.fn()
  };

  const credentialEncryptor = {
    decrypt: vi.fn().mockReturnValue('decrypted-secret')
  };

  const onMissedPlan = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('bypasses accounts when none are active', async () => {
    accountRepository.listActive.mockResolvedValue([]);
    const recovery = new MissedExitPlanRecovery(
      pool as any,
      accountRepository as any,
      orderRepository as any,
      credentialEncryptor as any,
      onMissedPlan
    );

    await recovery.run();
    expect(accountRepository.listActive).toHaveBeenCalledTimes(1);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('skips Bybit accounts instead of calling the Bitget recovery API', async () => {
    accountRepository.listActive.mockResolvedValue([
      { ...account, exchange: 'bybit', name: 'demo' }
    ]);

    const recovery = new MissedExitPlanRecovery(
      pool as any,
      accountRepository as any,
      orderRepository as any,
      credentialEncryptor as any,
      onMissedPlan
    );

    await recovery.run();

    expect(pool.query).not.toHaveBeenCalled();
    expect(credentialEncryptor.decrypt).not.toHaveBeenCalled();
  });

  it('reconciles executed exit plans and notifies', async () => {
    accountRepository.listActive.mockResolvedValue([account]);
    pool.query.mockResolvedValue({
      rows: [{ id: 'order-1', direction: 'long', market: 'XRPUSDT', exchange_account_id: account.id }]
    });

    orderRepository.findExitPlansByAccountOrderId.mockResolvedValue([
      {
        id: 'plan-1',
        accountOrderId: 'order-1',
        kind: 'tp',
        planOrderId: 'bitget-plan-1',
        triggerPrice: '1.33',
        status: 'placed'
      }
    ]);

    // Mock BitgetClient fetch responses
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes('orders-plan-pending')) {
        return {
          ok: true,
          json: async () => ({ code: '00000', data: { entrustedList: [] } })
        };
      }
      if (url.includes('orders-plan-history')) {
        return {
          ok: true,
          json: async () => ({
            code: '00000',
            data: {
              entrustedList: [
                { orderId: 'bitget-plan-1', planStatus: 'executed', size: '10' }
              ]
            }
          })
        };
      }
      return { ok: false };
    }) as any;

    orderRepository.updateExitPlanFromExchangeEvent.mockResolvedValue(true);

    const recovery = new MissedExitPlanRecovery(
      pool as any,
      accountRepository as any,
      orderRepository as any,
      credentialEncryptor as any,
      onMissedPlan
    );

    await recovery.run();

    expect(orderRepository.updateExitPlanFromExchangeEvent).toHaveBeenCalledWith({
      id: 'plan-1',
      planOrderId: 'bitget-plan-1',
      lastEventId: expect.stringMatching(/^recovery-/),
      filledQuantity: '10',
      status: 'filled'
    });

    expect(onMissedPlan).toHaveBeenCalledWith({
      exchangeAccountId: account.id,
      accountOrderId: 'order-1',
      kind: 'tp',
      market: 'XRPUSDT',
      direction: 'long',
      triggerPrice: '1.33',
      filledQuantity: '10'
    });

    globalThis.fetch = originalFetch;
  });

  it('marks exit plan cancelled if cancelled on exchange', async () => {
    accountRepository.listActive.mockResolvedValue([account]);
    pool.query.mockResolvedValue({
      rows: [{ id: 'order-1', direction: 'short', market: 'BTCUSDT', exchange_account_id: account.id }]
    });

    orderRepository.findExitPlansByAccountOrderId.mockResolvedValue([
      {
        id: 'plan-2',
        accountOrderId: 'order-1',
        kind: 'sl',
        planOrderId: 'bitget-plan-2',
        triggerPrice: '50000',
        status: 'placed'
      }
    ]);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes('orders-plan-pending')) {
        return { ok: true, json: async () => ({ code: '00000', data: { entrustedList: [] } }) };
      }
      if (url.includes('orders-plan-history')) {
        return {
          ok: true,
          json: async () => ({
            code: '00000',
            data: {
              entrustedList: [
                { orderId: 'bitget-plan-2', planStatus: 'cancelled', size: '1' }
              ]
            }
          })
        };
      }
      return { ok: false };
    }) as any;

    const recovery = new MissedExitPlanRecovery(
      pool as any,
      accountRepository as any,
      orderRepository as any,
      credentialEncryptor as any,
      onMissedPlan
    );

    await recovery.run();

    expect(orderRepository.markExitPlanCancelled).toHaveBeenCalledWith('plan-2');
    expect(onMissedPlan).not.toHaveBeenCalled();

    globalThis.fetch = originalFetch;
  });

  it('keeps an exit plan placed when the exchange history does not include it', async () => {
    accountRepository.listActive.mockResolvedValue([account]);
    pool.query.mockResolvedValue({
      rows: [{ id: 'order-1', direction: 'long', market: 'BTCUSDT', exchange_account_id: account.id }]
    });
    orderRepository.findExitPlansByAccountOrderId.mockResolvedValue([
      {
        id: 'plan-3',
        accountOrderId: 'order-1',
        kind: 'tp',
        planOrderId: 'bitget-plan-3',
        triggerPrice: '70000',
        status: 'placed'
      }
    ]);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes('orders-plan-pending')) {
        return { ok: true, json: async () => ({ code: '00000', data: { entrustedList: [] } }) };
      }
      if (url.includes('orders-plan-history')) {
        return { ok: true, json: async () => ({ code: '00000', data: { entrustedList: [] } }) };
      }
      return { ok: false };
    }) as any;

    const recovery = new MissedExitPlanRecovery(
      pool as any,
      accountRepository as any,
      orderRepository as any,
      credentialEncryptor as any,
      onMissedPlan
    );

    await recovery.run();

    expect(orderRepository.markExitPlanCancelled).not.toHaveBeenCalled();
    globalThis.fetch = originalFetch;
  });
});
