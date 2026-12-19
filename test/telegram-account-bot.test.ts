import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { AccountService } from '../src/accounts/account-service.js';
import type { AccountRepository, CreateExchangeAccount, ExchangeAccount } from '../src/accounts/account-repository.js';
import { CredentialEncryptor } from '../src/accounts/credential-encryptor.js';
import { TelegramAccountBot, type TelegramMessageContext } from '../src/telegram/telegram-account-bot.js';

class FakeAccountRepository implements AccountRepository {
  readonly accounts: ExchangeAccount[] = [];

  async create(account: CreateExchangeAccount): Promise<ExchangeAccount> {
    const created: ExchangeAccount = {
      id: String(this.accounts.length + 1),
      ...account,
      exchange: account.exchange ?? 'bybit',
      isActive: true,
      createdAt: new Date()
    };
    this.accounts.push(created);
    return created;
  }

  async listByTelegramUserId(telegramUserId: string): Promise<readonly ExchangeAccount[]> {
    return this.accounts.filter((account) => account.telegramUserId === telegramUserId);
  }

  async removeByName(telegramUserId: string, name: string): Promise<boolean> {
    const index = this.accounts.findIndex((account) =>
      account.telegramUserId === telegramUserId && account.name === name
    );
    if (index === -1) return false;
    this.accounts.splice(index, 1);
    return true;
  }
}

function createBot(): { bot: TelegramAccountBot; repository: FakeAccountRepository } {
  const repository = new FakeAccountRepository();
  return {
    bot: new TelegramAccountBot(
      'test-token',
      ['101'],
      new AccountService(repository, new CredentialEncryptor(randomBytes(32).toString('base64')))
    ),
    repository
  };
}

function message(userId: string, text: string, username = userId): TelegramMessageContext & { replies: string[]; deleted: number[] } {
  const replies: string[] = [];
  const deleted: number[] = [];
  return {
    userId,
    username,
    text,
    messageId: 99,
    replies,
    deleted,
    async reply(value: string): Promise<void> { replies.push(value); },
    async deleteMessage(messageId: number): Promise<void> { deleted.push(messageId); }
  };
}

describe('TelegramAccountBot', () => {
  it('rejects a Telegram ID that is not allowed', async () => {
    const { bot, repository } = createBot();
    const context = message('202', '/start');

    await bot.handleStart(context);
    await bot.handleConnect(message('202', '/connect main'));

    expect(context.replies).toEqual(['You are not authorized to use this bot.']);
    expect(repository.accounts).toEqual([]);
  });

  it('collects and deletes every credential message during /connect', async () => {
    const { bot, repository } = createBot();
    const connect = message('101', '/connect main');
    const apiKey = message('101', 'api-key-value');
    const apiSecret = message('101', 'api-secret-value');

    await bot.handleConnect(connect);
    await bot.handleText(apiKey);
    await bot.handleText(apiSecret);

    expect(apiKey.deleted).toEqual([99]);
    expect(apiSecret.deleted).toEqual([99]);
    expect(repository.accounts).toHaveLength(1);
    expect(repository.accounts[0]).toMatchObject({ telegramUserId: '101', name: 'main' });
    expect([...connect.replies, ...apiKey.replies, ...apiSecret.replies].join('\n'))
      .not.toContain('api-key-value');
    expect([...connect.replies, ...apiKey.replies, ...apiSecret.replies].join('\n'))
      .not.toContain('api-secret-value');
  });

  it('does not start another connection while the first connection is pending', async () => {
    let resolveConnect: () => void = () => undefined;
    const connect = vi.fn(() => new Promise<void>((resolve) => { resolveConnect = resolve; }));
    const bot = new TelegramAccountBot('test-token', ['101'], { connect } as unknown as AccountService);
    const secondCredential = message('101', 'another-value');

    await bot.handleConnect(message('101', '/connect main'));
    await bot.handleText(message('101', 'api-key-value'));
    const pendingConnect = bot.handleText(message('101', 'api-secret-value'));
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(1));
    void bot.handleText(secondCredential);
    await Promise.resolve();
    await Promise.resolve();

    expect(connect).toHaveBeenCalledTimes(1);
    expect(secondCredential.deleted).toEqual([]);

    resolveConnect();
    await pendingConnect;
  });

  it('connects a Bybit account with only API key and secret', async () => {
    const { bot, repository } = createBot();
    const connect = message('101', '/connect bybit:testnet');
    const apiKey = message('101', 'bybit-api-key');
    const apiSecret = message('101', 'bybit-api-secret');

    await bot.handleConnect(connect);
    await bot.handleText(apiKey);
    await bot.handleText(apiSecret);

    expect(repository.accounts[0]).toMatchObject({ name: 'testnet', exchange: 'bybit' });
    expect(apiSecret.deleted).toEqual([99]);
    expect([...connect.replies, ...apiKey.replies, ...apiSecret.replies].join('\n')).not.toContain('passphrase');
  });

  it('tells the user why a connection failed and how to fix it', async () => {
    const repository = new FakeAccountRepository();
    const permissionDenied = Object.assign(new Error('Permission denied'), { retCode: 10005 });
    const bot = new TelegramAccountBot('test-token', ['101'], new AccountService(
      repository, new CredentialEncryptor(randomBytes(32).toString('base64')), undefined, async () => { throw permissionDenied; }
    ));
    const apiSecret = message('101', 'bybit-api-secret');

    await bot.handleConnect(message('101', '/connect main'));
    await bot.handleText(message('101', 'bybit-api-key'));
    await bot.handleText(apiSecret);

    expect(repository.accounts).toEqual([]);
    expect(apiSecret.replies).toEqual([
      'Could not connect account main: The API key does not have trading permission. On Bybit, give it Read-Write access and enable Contract Orders and Positions.\nThen send /connect again.'
    ]);
  });

  it('lists only the requesting owner accounts', async () => {
    const { bot, repository } = createBot();
    await bot.handleConnect(message('101', '/connect mine'));
    await bot.handleText(message('101', 'key'));
    await bot.handleText(message('101', 'secret'));
    await bot.handleText(message('101', 'phrase'));
    await repository.create({
      telegramUserId: '202', name: 'not-mine', environment: 'mainnet',
      apiKey: { cipherText: 'a', iv: 'a', authTag: 'a' },
      apiSecret: { cipherText: 'a', iv: 'a', authTag: 'a' },
      passphrase: { cipherText: 'a', iv: 'a', authTag: 'a' }
    });
    const context = message('101', '/accounts');

    await bot.handleAccounts(context);

    expect(context.replies).toEqual(['Accounts:\n- mine (REAL, active)']);
  });

  it('disconnects only an account owned by the requesting user', async () => {
    const { bot, repository } = createBot();
    await repository.create({
      telegramUserId: '101', name: 'main', environment: 'mainnet',
      apiKey: { cipherText: 'a', iv: 'a', authTag: 'a' },
      apiSecret: { cipherText: 'a', iv: 'a', authTag: 'a' },
      passphrase: { cipherText: 'a', iv: 'a', authTag: 'a' }
    });
    const context = message('202', '/disconnect main');

    await bot.handleDisconnect(context);

    expect(context.replies).toEqual(['You are not authorized to use this bot.']);
    expect(repository.accounts).toHaveLength(1);
  });
});

describe('TelegramAccountBot account environments', () => {
  it.each([
    ['/connect main', 'main', 'mainnet', 'REAL'],
    ['/connect bybit:main', 'main', 'mainnet', 'REAL'],
    ['/connect demo:test', 'test', 'demo', 'DEMO'],
    ['/connect TESTNET:t1', 't1', 'testnet', 'TESTNET']
  ] as const)('%s connects %s on %s', async (command, name, environment, label) => {
    const { bot, repository } = createBot();
    await bot.handleConnect(message('101', command));
    await bot.handleText(message('101', 'key'));
    await bot.handleText(message('101', 'secret'));
    const done = message('101', 'x');
    expect(repository.accounts).toEqual([expect.objectContaining({ name, environment })]);
    await bot.handleAccounts(done);
    expect(done.replies[0]).toContain(`- ${name} (${label}, active)`);
  });

  it('rejects an empty or spaced account name', async () => {
    const { bot } = createBot();
    for (const command of ['/connect demo:', '/connect my account']) {
      const context = message('101', command);
      await bot.handleConnect(context);
      expect(context.replies[0]).toContain('Usage: /connect');
    }
  });
});
