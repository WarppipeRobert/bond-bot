import type { ExchangeAccount } from './account-repository.js';
import type { AccountService, ExchangeCredentials } from './account-service.js';
import type { ExchangeEnvironment, ExchangeName } from './account-repository.js';

export interface AccountStreamRegistry {
  startAccount(account: ExchangeAccount): Promise<void>;
  stopAccount(accountId: string): Promise<void>;
}

export class AccountStreamLifecycleService {
  public constructor(
    private readonly accountService: AccountService,
    private readonly streamRegistry: AccountStreamRegistry
  ) {}

  public async connect(
    telegramUserId: string,
    name: string,
    credentials: ExchangeCredentials,
    exchange: ExchangeName = 'bybit',
    environment: ExchangeEnvironment = 'mainnet'
  ): Promise<ExchangeAccount> {
    const account = await this.accountService.connect(telegramUserId, name, credentials, exchange, environment);
    try {
      await this.streamRegistry.startAccount(account);
    } catch (error) {
      try {
        await this.accountService.disconnect(telegramUserId, name);
      } catch {
        // Rollback failed; preserve initial error.
      }
      throw error;
    }
    return account;
  }

  public async list(telegramUserId: string): Promise<readonly ExchangeAccount[]> {
    return this.accountService.list(telegramUserId);
  }

  public async disconnect(telegramUserId: string, name: string): Promise<boolean> {
    const accounts = await this.accountService.list(telegramUserId);
    const target = accounts.find((account) => account.name === name);
    if (target === undefined) return false;

    await this.streamRegistry.stopAccount(target.id);
    return this.accountService.disconnect(telegramUserId, name);
  }
}
