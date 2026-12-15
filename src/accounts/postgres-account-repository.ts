import type { Pool } from 'pg';
import type { CreateExchangeAccount, ExchangeAccount, AccountRepository, ExchangeEnvironment, ExchangeName } from './account-repository.js';
import type { EncryptedValue } from './credential-encryptor.js';

interface ExchangeAccountRow {
  id: string;
  telegram_user_id: string;
  name: string;
  exchange: ExchangeName;
  environment: ExchangeEnvironment;
  api_key_ciphertext: string;
  api_key_iv: string;
  api_key_auth_tag: string;
  api_secret_ciphertext: string;
  api_secret_iv: string;
  api_secret_auth_tag: string;
  passphrase_ciphertext: string | null;
  passphrase_iv: string | null;
  passphrase_auth_tag: string | null;
  is_active: boolean;
  created_at: Date;
}

const accountColumns = `id, telegram_user_id, name, exchange, environment,
  api_key_ciphertext, api_key_iv, api_key_auth_tag,
  api_secret_ciphertext, api_secret_iv, api_secret_auth_tag,
  passphrase_ciphertext, passphrase_iv, passphrase_auth_tag,
  is_active, created_at`;

export class PostgresAccountRepository implements AccountRepository {
  constructor(private readonly pool: Pool) {}

  public async create(account: CreateExchangeAccount): Promise<ExchangeAccount> {
    const result = await this.pool.query<ExchangeAccountRow>(
      `INSERT INTO exchange_accounts (
        telegram_user_id, name, exchange, environment,
        api_key_ciphertext, api_key_iv, api_key_auth_tag,
        api_secret_ciphertext, api_secret_iv, api_secret_auth_tag,
        passphrase_ciphertext, passphrase_iv, passphrase_auth_tag
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      RETURNING ${accountColumns}`,
      [
        account.telegramUserId, account.name, account.exchange ?? 'bitget', account.environment,
        account.apiKey.cipherText, account.apiKey.iv, account.apiKey.authTag,
        account.apiSecret.cipherText, account.apiSecret.iv, account.apiSecret.authTag,
        account.passphrase?.cipherText ?? null, account.passphrase?.iv ?? null, account.passphrase?.authTag ?? null
      ]
    );
    return toExchangeAccount(result.rows[0]);
  }

  public async listByTelegramUserId(telegramUserId: string): Promise<readonly ExchangeAccount[]> {
    const result = await this.pool.query<ExchangeAccountRow>(
      `SELECT ${accountColumns} FROM exchange_accounts
       WHERE telegram_user_id = $1 ORDER BY created_at ASC, id ASC`,
      [telegramUserId]
    );
    return result.rows.map(toExchangeAccount);
  }

  public async listActive(): Promise<readonly ExchangeAccount[]> {
    const result = await this.pool.query<ExchangeAccountRow>(
      `SELECT ${accountColumns} FROM exchange_accounts
       WHERE is_active = TRUE ORDER BY created_at ASC, id ASC`
    );
    return result.rows.map(toExchangeAccount);
  }

  public async findById(id: string): Promise<ExchangeAccount | undefined> {
    const result = await this.pool.query<ExchangeAccountRow>(
      `SELECT ${accountColumns} FROM exchange_accounts WHERE id = $1`,
      [id]
    );
    return result.rows[0] !== undefined ? toExchangeAccount(result.rows[0]) : undefined;
  }

  public async removeByName(telegramUserId: string, name: string): Promise<boolean> {
    const result = await this.pool.query(
      'DELETE FROM exchange_accounts WHERE telegram_user_id = $1 AND name = $2',
      [telegramUserId, name]
    );
    return result.rowCount === 1;
  }
}

function toEncryptedValue(cipherText: string, iv: string, authTag: string): EncryptedValue {
  return { cipherText, iv, authTag };
}

function toExchangeAccount(row: ExchangeAccountRow | undefined): ExchangeAccount {
  if (row === undefined) throw new Error('Expected exchange account row');
  return {
    id: row.id,
    telegramUserId: row.telegram_user_id,
    name: row.name,
    exchange: row.exchange,
    environment: row.environment,
    apiKey: toEncryptedValue(row.api_key_ciphertext, row.api_key_iv, row.api_key_auth_tag),
    apiSecret: toEncryptedValue(row.api_secret_ciphertext, row.api_secret_iv, row.api_secret_auth_tag),
    passphrase: row.passphrase_ciphertext === null || row.passphrase_iv === null || row.passphrase_auth_tag === null
      ? (() => { throw new Error(`Exchange account ${row.id} has incomplete encrypted passphrase data`); })()
      : toEncryptedValue(row.passphrase_ciphertext, row.passphrase_iv, row.passphrase_auth_tag),
    isActive: row.is_active,
    createdAt: row.created_at
  };
}
