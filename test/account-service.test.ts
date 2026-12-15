import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AccountService } from '../src/accounts/account-service.js';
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
