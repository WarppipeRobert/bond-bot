import type { EncryptedValue } from './credential-encryptor.js';

export interface ExchangeAccount {
  readonly id: string;
  readonly telegramUserId: string;
  readonly name: string;
  readonly exchange: ExchangeName;
  /** Where the account trades: real money only on mainnet. */
  readonly environment: ExchangeEnvironment;
  readonly apiKey: EncryptedValue;
  readonly apiSecret: EncryptedValue;
  readonly passphrase: EncryptedValue;
  readonly isActive: boolean;
  readonly createdAt: Date;
}

export interface CreateExchangeAccount {
  readonly telegramUserId: string;
  readonly name: string;
  readonly exchange?: ExchangeName;
  readonly environment: ExchangeEnvironment;
  readonly apiKey: EncryptedValue;
  readonly apiSecret: EncryptedValue;
  readonly passphrase: EncryptedValue;
}

export type ExchangeName = 'bitget' | 'bybit';
export type ExchangeEnvironment = 'mainnet' | 'demo' | 'testnet';

export interface AccountRepository {
  create(account: CreateExchangeAccount): Promise<ExchangeAccount>;
  listByTelegramUserId(telegramUserId: string): Promise<readonly ExchangeAccount[]>;
  removeByName(telegramUserId: string, name: string): Promise<boolean>;
}
