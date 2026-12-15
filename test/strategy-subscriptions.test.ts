import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AccountService } from '../src/accounts/account-service.js';
import type { AccountRepository, CreateExchangeAccount, ExchangeAccount } from '../src/accounts/account-repository.js';
import { CredentialEncryptor } from '../src/accounts/credential-encryptor.js';
import { AccountSignalDispatcher } from '../src/dispatch/account-signal-dispatcher.js';
import type { SignalEvent, SignalPayload, WebhookRecord } from '../src/domain/signal.js';
import { WebhookService } from '../src/services/webhook-service.js';
import type { StrategyRepository } from '../src/strategies/strategy-repository.js';
import type { StrategySubscriptionRepository } from '../src/strategies/strategy-subscription-repository.js';
import { parseStrategyIds, type Strategy } from '../src/strategies/strategy.js';
import { TelegramAccountBot, type TelegramMessageContext } from '../src/telegram/telegram-account-bot.js';

class FakeSubscriptions implements StrategySubscriptionRepository {
  readonly rows = new Map<string, Set<number>>();
  async listByAccountIds(accountIds: readonly string[]): Promise<ReadonlyMap<string, readonly number[]>> {
    const result = new Map<string, number[]>();
    for (const id of accountIds) {
      const ids = [...(this.rows.get(id) ?? [])].sort((a, b) => a - b);
      if (ids.length > 0) result.set(id, ids);
    }
    return result;
  }
  async listAccountIds(strategyId: number): Promise<ReadonlySet<string>> {
    return new Set([...this.rows].filter(([, ids]) => ids.has(strategyId)).map(([id]) => id));
  }
  async add(accountId: string, ids: readonly number[]): Promise<void> {
    const set = this.rows.get(accountId) ?? new Set<number>();
    for (const id of ids) set.add(id);
    this.rows.set(accountId, set);
  }
  async remove(accountId: string, ids: readonly number[]): Promise<void> {
    for (const id of ids) this.rows.get(accountId)?.delete(id);
  }
}

class FakeStrategies implements StrategyRepository {
  readonly strategies: Strategy[] = [];
  public constructor(names: readonly string[] = [], private readonly subscriptions?: FakeSubscriptions) {
    for (const name of names) this.strategies.push({ id: this.strategies.length + 1, name });
  }
  async list(): Promise<readonly Strategy[]> { return [...this.strategies]; }
  async findByName(name: string): Promise<Strategy | undefined> {
    return this.strategies.find((strategy) => strategy.name.toLowerCase() === name.toLowerCase());
  }
  async add(name: string): Promise<{ readonly strategy: Strategy; readonly created: boolean }> {
    const existing = await this.findByName(name);
    if (existing !== undefined) return { strategy: existing, created: false };
    const strategy = { id: Math.max(0, ...this.strategies.map((item) => item.id)) + 1, name };
    this.strategies.push(strategy);
    return { strategy, created: true };
  }
  async remove(id: number): Promise<{ readonly strategy: Strategy; readonly removedSubscriptions: number } | undefined> {
    const index = this.strategies.findIndex((strategy) => strategy.id === id);
    if (index === -1) return undefined;
    const [strategy] = this.strategies.splice(index, 1);
    let removedSubscriptions = 0;
    for (const ids of this.subscriptions?.rows.values() ?? []) if (ids.delete(id)) removedSubscriptions += 1;
    return { strategy: strategy!, removedSubscriptions };
  }
}

function account(id: string, name = `account-${id}`, telegramUserId = `user-${id}`): ExchangeAccount {
  const encrypted = { cipherText: 'c', iv: 'i', authTag: 't' };
  return {
    id, telegramUserId, name, exchange: 'bybit', environment: 'mainnet',
    apiKey: encrypted, apiSecret: encrypted, passphrase: encrypted, isActive: true, createdAt: new Date()
  };
}

function signal(payload: SignalPayload): SignalEvent {
  return { id: 's1', receivedAt: '2026-12-15T00:00:00.000Z', sourceIp: '127.0.0.1', payload };
}

describe('parseStrategyIds', () => {
  it('accepts comma or space separated positive IDs and removes duplicates', () => {
    expect(parseStrategyIds('1,2,3')).toEqual([1, 2, 3]);
    expect(parseStrategyIds(' 3, 1 3 ')).toEqual([3, 1]);
  });

  it('rejects anything that is not a positive ID', () => {
    expect(parseStrategyIds('1,x')).toBeUndefined();
    expect(parseStrategyIds('0')).toBeUndefined();
    expect(parseStrategyIds('')).toBeUndefined();
  });
});

describe('WebhookService strategies', () => {
  const records: WebhookRecord[] = [];
  const published: SignalEvent[] = [];
  const service = new WebhookService(
    ['127.0.0.1'],
    'secret',
    {
      createReceived: async (record) => { records.push(record); },
      markPublished: async () => undefined,
      markFailed: async () => undefined
    },
    { publish: async (event) => { published.push(event); } },
    new FakeStrategies(['AI TopLife Sniper'])
  );

  it('tags an alert with its registered strategy ID, ignoring case and spacing', async () => {
    await expect(service.receive({ sourceIp: '127.0.0.1', payload: { secret: 'secret', strategy: ' ai  toplife SNIPER ' } }))
      .resolves.toMatchObject({ kind: 'accepted' });
    expect(published.at(-1)?.payload).toMatchObject({ strategyId: 1 });
    expect(records.at(-1)?.payload).toMatchObject({ strategyId: 1 });
  });

  it('overrides a strategyId the alert sends itself', async () => {
    await service.receive({ sourceIp: '127.0.0.1', payload: { secret: 'secret', strategy: 'AI TopLife Sniper', strategyId: 99 } });
    expect(published.at(-1)?.payload.strategyId).toBe(1);
  });

  it('rejects a missing or unregistered strategy without storing or publishing it', async () => {
    const before = records.length;
    await expect(service.receive({ sourceIp: '127.0.0.1', payload: { secret: 'secret' } }))
      .resolves.toMatchObject({ kind: 'rejected' });
    await expect(service.receive({ sourceIp: '127.0.0.1', payload: { secret: 'secret', strategy: 'AI TopLife' } }))
      .resolves.toMatchObject({ kind: 'rejected', reason: 'Unknown strategy "AI TopLife"' });
    expect(records).toHaveLength(before);
  });
});

describe('AccountSignalDispatcher strategy subscriptions', () => {
  function dispatcher(subscriptions: FakeSubscriptions, unassigned: string[] = []) {
    const executed: string[] = [];
    const dispatch = new AccountSignalDispatcher(
      { listActive: async () => [account('a'), account('b'), account('c')] },
      { execute: async (target) => { executed.push(target.id); return { filledQuantity: '1' }; } },
      {
        notifySuccess: async () => undefined,
        notifyFailure: async () => undefined,
        notifySignalReceived: async () => undefined,
        notifyUnassignedSignal: async (chatId) => { unassigned.push(chatId); }
      },
      { getAuthorizedChatIds: () => ['chat-1'] },
      5,
      subscriptions
    );
    return { dispatch, executed };
  }

  it('executes only the accounts subscribed to the signal strategy', async () => {
    const subscriptions = new FakeSubscriptions();
    await subscriptions.add('a', [1]);
    await subscriptions.add('b', [2]);
    await subscriptions.add('c', [1, 2]);
    const { dispatch, executed } = dispatcher(subscriptions);
    await dispatch.handleSignal(signal({ strategyId: 1 }));
    expect(executed.sort()).toEqual(['a', 'c']);
  });

  it('executes nothing for unsubscribed accounts or signals without a strategy, and does not broadcast', async () => {
    const unassigned: string[] = [];
    const { dispatch, executed } = dispatcher(new FakeSubscriptions(), unassigned);
    await dispatch.handleSignal(signal({ strategyId: 1 }));
    await dispatch.handleSignal(signal({ strategy: 'AI TopLife Sniper' }));
    expect(executed).toEqual([]);
    expect(unassigned).toEqual([]);
  });
});

class FakeAccountRepository implements AccountRepository {
  readonly accounts: ExchangeAccount[] = [];
  async create(input: CreateExchangeAccount): Promise<ExchangeAccount> {
    const created = { ...account(`id-${this.accounts.length + 1}`), ...input, exchange: input.exchange ?? 'bybit' };
    this.accounts.push(created);
    return created;
  }
  async listByTelegramUserId(telegramUserId: string): Promise<readonly ExchangeAccount[]> {
    return this.accounts.filter((candidate) => candidate.telegramUserId === telegramUserId);
  }
  async removeByName(): Promise<boolean> { return false; }
}

describe('TelegramAccountBot strategies', () => {
  async function setup(accountNames = ['main', 'alt']) {
    const repository = new FakeAccountRepository();
    const encryptor = new CredentialEncryptor(randomBytes(32).toString('base64'));
    const service = new AccountService(repository, encryptor, undefined, async () => undefined);
    for (const name of accountNames) await service.connect('101', name, { apiKey: 'k', apiSecret: 's' }, 'bybit');
    const subscriptions = new FakeSubscriptions();
    const strategies = new FakeStrategies(['AI TopLife Sniper', 'AITL MTF Sweep', 'SuperTrend Pro ETH5MIN'], subscriptions);
    const bot = new TelegramAccountBot('test-token', ['alice'], service, undefined, undefined, {
      strategies,
      subscriptions,
      adminUserNames: ['@Boss']
    });
    const ids = Object.fromEntries(repository.accounts.map((item) => [item.name, item.id]));
    return { bot, subscriptions, strategies, ids };
  }

  function message(text: string, userId = '101', username = 'alice'): TelegramMessageContext & { replies: string[] } {
    const replies: string[] = [];
    return {
      userId, username, text, messageId: 1, replies,
      async reply(value: string) { replies.push(value); },
      async deleteMessage() {}
    };
  }

  it('subscribes all of the user\'s accounts by comma-separated IDs', async () => {
    const { bot, subscriptions, ids } = await setup();
    const context = message('/subscribe 1,3');
    await bot.handleSubscribe(context);
    expect([...subscriptions.rows.get(ids.main!)!]).toEqual([1, 3]);
    expect([...subscriptions.rows.get(ids.alt!)!]).toEqual([1, 3]);
    expect(context.replies[0]).toBe(
      'Account main trades: #1 AI TopLife Sniper, #3 SuperTrend Pro ETH5MIN\nAccount alt trades: #1 AI TopLife Sniper, #3 SuperTrend Pro ETH5MIN'
    );
  });

  it('targets one account when its name comes first, and supports all and unsubscribe', async () => {
    const { bot, subscriptions, ids } = await setup();
    await bot.handleSubscribe(message('/subscribe alt all'));
    expect([...subscriptions.rows.get(ids.alt!)!]).toEqual([1, 2, 3]);
    expect(subscriptions.rows.has(ids.main!)).toBe(false);

    const unsubscribe = message('/unsubscribe alt 2, 3');
    await bot.handleUnsubscribe(unsubscribe);
    expect(unsubscribe.replies).toEqual(['Account alt trades: #1 AI TopLife Sniper']);
  });

  it('rejects unknown IDs, unknown accounts and malformed input', async () => {
    const { bot, subscriptions } = await setup();
    const unknownId = message('/subscribe 1,9');
    await bot.handleSubscribe(unknownId);
    expect(unknownId.replies).toEqual(['Unknown strategy ID: 9. See /strategies.']);

    const unknownAccount = message('/subscribe other 1');
    await bot.handleSubscribe(unknownAccount);
    expect(unknownAccount.replies).toEqual(['Account not found.']);

    const malformed = message('/subscribe toplife');
    await bot.handleSubscribe(malformed);
    expect(malformed.replies[0]).toContain('Usage: /subscribe');
    expect(subscriptions.rows.size).toBe(0);
  });

  it('asks users without accounts to connect first', async () => {
    const { bot } = await setup([]);
    const context = message('/subscribe 1');
    await bot.handleSubscribe(context);
    expect(context.replies).toEqual(['No accounts connected. Use /connect first.']);
  });

  it('lists strategies with IDs and the user\'s subscribed accounts, and shows them in /accounts', async () => {
    const { bot } = await setup();
    await bot.handleSubscribe(message('/subscribe main 1'));

    const list = message('/strategies');
    await bot.handleStrategies(list);
    expect(list.replies[0]).toContain('1. AI TopLife Sniper ✅\n2. AITL MTF Sweep\n3. SuperTrend Pro ETH5MIN\n');

    const accounts = message('/accounts');
    await bot.handleAccounts(accounts);
    expect(accounts.replies[0]).toContain('- main (REAL, active)\n  Strategies: #1 AI TopLife Sniper');
    expect(accounts.replies[0]).toContain('- alt (REAL, active)\n  Strategies: none (use /subscribe)');
  });

  it('lets an admin add and remove strategies, removing their subscriptions', async () => {
    const { bot, strategies, subscriptions, ids } = await setup();
    const add = message('/add_strategy  ATL_TS_I31 ', '900', 'boss');
    await bot.handleAddStrategy(add);
    expect(add.replies[0]).toContain('Strategy #4 "ATL_TS_I31" registered.');

    const duplicate = message('/addstrategy atl_ts_i31', '900', 'boss');
    await bot.handleAddStrategy(duplicate);
    expect(duplicate.replies).toEqual(['Strategy "ATL_TS_I31" is already registered as #4.']);

    await bot.handleSubscribe(message('/subscribe 4'));
    const remove = message('/remove_strategy 4', '900', 'boss');
    await bot.handleRemoveStrategy(remove);
    expect(strategies.strategies.map((strategy) => strategy.id)).toEqual([1, 2, 3]);
    expect(subscriptions.rows.get(ids.main!)?.has(4)).toBe(false);
    expect(remove.replies[0]).toContain('along with 2 account subscription(s)');
  });

  it('refuses strategy management to non-admins and validates input', async () => {
    const { bot, strategies } = await setup();
    const denied = message('/add_strategy Swing 4H');
    await bot.handleAddStrategy(denied);
    expect(denied.replies).toEqual(['Only admins can manage strategies.']);
    expect(strategies.strategies).toHaveLength(3);

    const missing = message('/add_strategy', '900', 'boss');
    await bot.handleAddStrategy(missing);
    expect(missing.replies[0]).toContain('Usage: /add_strategy');

    const unknown = message('/remove_strategy 42', '900', 'boss');
    await bot.handleRemoveStrategy(unknown);
    expect(unknown.replies).toEqual(['Strategy #42 not found.']);
  });

  it('shows admin commands in /start only to admins', async () => {
    const { bot } = await setup();
    const admin = message('/start', '900', 'boss');
    const user = message('/start');
    await bot.handleStart(admin);
    await bot.handleStart(user);
    expect(admin.replies[0]).toContain('/add_strategy');
    expect(user.replies[0]).not.toContain('/add_strategy');
  });
});
