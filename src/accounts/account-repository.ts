import type { EncryptedValue } from './credential-encryptor.js';

export interface ExchangeAccount {
  readonly id: string;
  readonly telegramUserId: string;
  readonly name: string;
  readonly exchange: ExchangeName;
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
  readonly apiKey: EncryptedValue;
  readonly apiSecret: EncryptedValue;
  readonly passphrase: EncryptedValue;
}

export type ExchangeName = 'bitget' | 'bybit';

export interface AccountRepository {
  create(account: CreateExchangeAccount): Promise<ExchangeAccount>;
  listByTelegramUserId(telegramUserId: string): Promise<readonly ExchangeAccount[]>;
  removeByName(telegramUserId: string, name: string): Promise<boolean>;
}
