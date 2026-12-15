import { describe, expect, it } from 'vitest';
import type { ExchangeAccount } from '../src/accounts/account-repository.js';
import type { SignalEvent } from '../src/domain/signal.js';
import { TelegramNotifier } from '../src/telegram/telegram-notifier.js';

const account = {
  telegramUserId: '101', name: 'main',
  apiKey: { cipherText: 'api-key-secret', iv: 'iv', authTag: 'tag' },
  apiSecret: { cipherText: 'api-secret-value', iv: 'iv', authTag: 'tag' },
  passphrase: { cipherText: 'passphrase-value', iv: 'iv', authTag: 'tag' }
} as ExchangeAccount;

const signal: SignalEvent = {
  id: 'signal-1', receivedAt: '2026-07-20T00:00:00.000Z', sourceIp: '127.0.0.1',
  payload: {
    market: 'ETHUSDT.P', direction: 'sell', quantity: '2', stopLoss: '2100',
    takeProfit: [{ price: '1900', size: '50' }]
  }
};

describe('TelegramNotifier', () => {
  it('sends a safe success summary to the account owner', async () => {
    const sent: Array<{ chatId: string; text: string }> = [];
    const notifier = new TelegramNotifier(async (chatId, text) => { sent.push({ chatId, text }); });

    await notifier.notifySuccess(account, signal, { filledQuantity: '1.5' });

    expect(sent).toEqual([expect.objectContaining({
      chatId: '101', text: expect.stringContaining('main')
    })]);
    expect(sent[0]?.text).toContain('ETHUSDT.P');
    expect(sent[0]?.text).toContain('short');
    expect(sent[0]?.text).toContain('1.5');
    expect(sent[0]?.text).not.toContain('Quantity: 2');
    assertNoSecrets(sent[0]?.text ?? '');
  });

  it('sends a generic failure without raw exchange response or credentials', async () => {
    const sent: string[] = [];
    const notifier = new TelegramNotifier(async (_chatId, text) => { sent.push(text); });

    await notifier.notifyFailure(account, signal, new Error('HTTP 400 {"apiKey":"api-key-secret","signature":"raw-signature"}'));

    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('main');
    expect(sent[0]).toContain('ETHUSDT.P');
    expect(sent[0]).toContain('could not be completed');
    assertNoSecrets(sent[0]);
    expect(sent[0]).not.toContain('raw-signature');
  });
});

function assertNoSecrets(text: string): void {
  expect(text).not.toContain('api-key-secret');
  expect(text).not.toContain('api-secret-value');
  expect(text).not.toContain('passphrase-value');
}
