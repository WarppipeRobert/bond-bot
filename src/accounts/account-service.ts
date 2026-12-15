import type { AccountRepository, ExchangeAccount, ExchangeName } from './account-repository.js';
import type { CredentialEncryptor } from './credential-encryptor.js';
import { BitgetClient } from '../exchanges/bitget/bitget-client.js';

export interface BitgetCredentials {
  readonly apiKey: string;
  readonly apiSecret: string;
  readonly passphrase: string;
}

export interface ExchangeCredentials {
  readonly apiKey: string;
  readonly apiSecret: string;
  readonly passphrase?: string;
}

export type BitgetClientFactory = (credentials: BitgetCredentials) => { setPositionMode?: (productType?: string, posMode?: string) => Promise<void> };

export class AccountService {
  constructor(
    private readonly repository: AccountRepository,
    private readonly credentialEncryptor: CredentialEncryptor,
    private readonly clientFactory: BitgetClientFactory = (creds) => new BitgetClient(creds)
  ) {}

  public async connect(
    telegramUserId: string,
    name: string,
    credentials: ExchangeCredentials,
    exchange: ExchangeName = 'bybit'
  ): Promise<ExchangeAccount> {
    if (exchange === 'bitget') {
      // Automatically set position mode to hedge mode on Bitget
      try {
        const client = this.clientFactory({
          apiKey: credentials.apiKey,
          apiSecret: credentials.apiSecret,
          passphrase: credentials.passphrase ?? ''
        });
        if (client.setPositionMode) {
          await client.setPositionMode('USDT-FUTURES', 'hedge_mode');
        }
      } catch (error) {
        console.warn(`[Account Service] Failed to set hedge mode for account "${name}":`, error);
      }
    }

    return this.repository.create({
      exchange,
      telegramUserId,
      name,
      apiKey: this.credentialEncryptor.encrypt(credentials.apiKey),
      apiSecret: this.credentialEncryptor.encrypt(credentials.apiSecret),
      // Bybit does not use a passphrase; encrypt an empty value so the existing
      // credential shape remains compatible with Bitget and older code paths.
      passphrase: this.credentialEncryptor.encrypt(credentials.passphrase ?? '')
    });
  }

  public async list(telegramUserId: string): Promise<readonly ExchangeAccount[]> {
    return this.repository.listByTelegramUserId(telegramUserId);
  }

  public async disconnect(telegramUserId: string, name: string): Promise<boolean> {
    return this.repository.removeByName(telegramUserId, name);
  }
}
