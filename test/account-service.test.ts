import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { AccountConnectError, AccountService } from '../src/accounts/account-service.js';
import type {
  AccountRepository,
  CreateExchangeAccount,
  ExchangeAccount
} from '../src/accounts/account-repository.js';
import { CredentialEncryptor } from '../src/accounts/credential-encryptor.js';

class FakeAccountRepository implements AccountRepository {
  readonly created: CreateExchangeAccount[] = [];
  readonly accounts: ExchangeAccount[] = [];

  async create(account: CreateExchangeAccount): Promise<ExchangeAccount> {
    if (this.accounts.some((existing) =>
      existing.telegramUserId === account.telegramUserId && existing.name === account.name
    )) {
      throw new Error('duplicate account name');
    }

    const created: ExchangeAccount = {
      id: String(this.accounts.length + 1),
      ...account,
      exchange: 'bitget',
      isActive: true,
      createdAt: new Date('2026-07-20T00:00:00.000Z')
    };
    this.created.push(account);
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

function createService(repository = new FakeAccountRepository()): {
  service: AccountService;
  repository: FakeAccountRepository;
} {
  return {
    service: new AccountService(repository, new CredentialEncryptor(randomBytes(32).toString('base64'))),
    repository
  };
}

describe('AccountService', () => {
  it('stores credentials encrypted when connecting an account', async () => {
    const { service, repository } = createService();

    await service.connect('101', 'main', {
      apiKey: 'api-key',
      apiSecret: 'api-secret',
      passphrase: 'passphrase'
    });

    expect(repository.created[0]).toMatchObject({ telegramUserId: '101', name: 'main' });
    expect(repository.created[0].apiKey.cipherText).not.toBe('api-key');
    expect(repository.created[0].apiSecret.cipherText).not.toBe('api-secret');
    expect(repository.created[0].passphrase.cipherText).not.toBe('passphrase');
  });

  it('lists only the requesting owner accounts', async () => {
    const { service } = createService();
    await service.connect('101', 'main', { apiKey: 'key', apiSecret: 'secret', passphrase: 'phrase' });
    await service.connect('202', 'other', { apiKey: 'key', apiSecret: 'secret', passphrase: 'phrase' });

    await expect(service.list('101')).resolves.toMatchObject([{ name: 'main' }]);
  });

  it('removes an account only for its owner', async () => {
    const { service } = createService();
    await service.connect('101', 'main', { apiKey: 'key', apiSecret: 'secret', passphrase: 'phrase' });

    await expect(service.disconnect('202', 'main')).resolves.toBe(false);
    await expect(service.list('101')).resolves.toHaveLength(1);
    await expect(service.disconnect('101', 'main')).resolves.toBe(true);
  });

  it('rejects a duplicate account name for the same owner', async () => {
    const { service } = createService();
    const credentials = { apiKey: 'key', apiSecret: 'secret', passphrase: 'phrase' };
    await service.connect('101', 'main', credentials);

    await expect(service.connect('101', 'main', credentials)).rejects.toThrow('duplicate account name');
  });
});

describe('AccountService Bybit hedge mode', () => {
  const credentials = { apiKey: 'key', apiSecret: 'secret' };
  const encryptor = () => new CredentialEncryptor(randomBytes(32).toString('base64'));

  it('enables hedge mode before storing a Bybit account', async () => {
    const repository = new FakeAccountRepository();
    const enable = vi.fn(async () => undefined);
    const service = new AccountService(repository, encryptor(), undefined, enable);
    await service.connect('1', 'main', credentials, 'bybit');
    expect(enable).toHaveBeenCalledWith(credentials, 'mainnet');
    expect(repository.created[0]?.environment).toBe('mainnet');
    expect(repository.created).toHaveLength(1);
  });

  it('does not store a Bybit account whose hedge mode cannot be enabled', async () => {
    const repository = new FakeAccountRepository();
    const service = new AccountService(repository, encryptor(), undefined, async () => { throw new Error('invalid key'); });
    await expect(service.connect('1', 'main', credentials, 'bybit')).rejects.toThrow('hedge mode could not be enabled');
    expect(repository.created).toHaveLength(0);
  });

  it.each([
    [10003, 'does not recognise this API key for a real (mainnet) account'],
    [10004, 'API secret does not match'],
    [10005, 'Read-Write access and enable Contract Orders and Positions'],
    [10010, 'restricted to other IP addresses'],
    [33004, 'has expired'],
    [undefined, 'no open positions']
  ])('tells the user what to fix when Bybit answers %s', async (retCode, expected) => {
    const rejection = Object.assign(new Error('Bybit request failed'), { retCode });
    const service = new AccountService(new FakeAccountRepository(), encryptor(), undefined, async () => { throw rejection; });
    const failure = await service.connect('1', 'main', credentials, 'bybit').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AccountConnectError);
    expect((failure as AccountConnectError).userMessage).toContain(expected);
  });

  it('names the demo environment in the invalid-key explanation', async () => {
    const rejection = Object.assign(new Error('Bybit request failed'), { retCode: 10003 });
    const service = new AccountService(new FakeAccountRepository(), encryptor(), undefined, async () => { throw rejection; });
    const failure = await service.connect('1', 'test', credentials, 'bybit', 'demo').catch((error: unknown) => error);
    expect((failure as AccountConnectError).userMessage).toContain('for a demo account');
  });
});
