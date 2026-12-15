import { describe, expect, it, vi } from 'vitest';
import type { BitgetCredentials } from '../src/accounts/account-service.js';
import type { ExchangeAccount } from '../src/accounts/account-repository.js';
import type { SignalEvent } from '../src/domain/signal.js';
import type { BitgetTradingClient } from '../src/exchanges/bitget/bitget-client.js';
import { BitgetAccountSignalExecutor } from '../src/exchanges/bitget/bitget-account-signal-executor.js';
import type { AccountOrderRepository } from '../src/orders/account-order-repository.js';

const signal: SignalEvent = {
  id: 'signal-1', receivedAt: '2026-07-20T00:00:00.000Z', sourceIp: '127.0.0.1',
  payload: { market: 'ETHUSDT.P', direction: 'buy', position: 'open', quantity: '2' }
};

function account(id: string): ExchangeAccount {
  return {
    id,
    telegramUserId: `telegram-${id}`,
    name: `account-${id}`,
    exchange: 'bitget',
    environment: 'mainnet',
    apiKey: { cipherText: `${id}-key`, iv: 'iv', authTag: 'tag' },
    apiSecret: { cipherText: `${id}-secret`, iv: 'iv', authTag: 'tag' },
    passphrase: { cipherText: `${id}-passphrase`, iv: 'iv', authTag: 'tag' },
    isActive: true,
    createdAt: new Date('2026-07-20T00:00:00.000Z')
  };
}

describe('BitgetAccountSignalExecutor', () => {
  it('decrypts only the selected account before creating and invoking its order executor', async () => {
    const selected = account('selected');
    const other = account('other');
    const decrypt = vi.fn((value: ExchangeAccount['apiKey']) => `plain-${value.cipherText}`);
    const client = {} as BitgetTradingClient;
    const orders = {} as AccountOrderRepository;
    const createClient = vi.fn((_credentials: BitgetCredentials) => client);
    const execute = vi.fn(async () => ({ filledQuantity: '2' }));
    const createExecutor = vi.fn((_orders: AccountOrderRepository, _client: BitgetTradingClient) => ({ execute }));
    const executor = new BitgetAccountSignalExecutor(
      { decrypt },
      orders,
      createClient,
      createExecutor
    );

    await expect(executor.execute(selected, signal)).resolves.toEqual({ filledQuantity: '2' });

    expect(decrypt).toHaveBeenCalledTimes(3);
    expect(decrypt).toHaveBeenNthCalledWith(1, selected.apiKey);
    expect(decrypt).toHaveBeenNthCalledWith(2, selected.apiSecret);
    expect(decrypt).toHaveBeenNthCalledWith(3, selected.passphrase);
    expect(decrypt).not.toHaveBeenCalledWith(other.apiKey);
    expect(createClient).toHaveBeenCalledWith({
      apiKey: 'plain-selected-key',
      apiSecret: 'plain-selected-secret',
      passphrase: 'plain-selected-passphrase'
    });
    expect(createExecutor).toHaveBeenCalledWith(orders, client);
    expect(execute).toHaveBeenCalledWith(selected, signal);
  });
});
