import type { AccountRepository, ExchangeAccount, ExchangeEnvironment, ExchangeName } from './account-repository.js';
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

/** Puts a Bybit account in hedge mode; rejects when the keys or permissions are unusable. */
export type BybitHedgeModeEnabler = (credentials: ExchangeCredentials, environment: ExchangeEnvironment) => Promise<void>;

export type BitgetClientFactory = (credentials: BitgetCredentials) => { setPositionMode?: (productType?: string, posMode?: string) => Promise<void> };

export class AccountService {
  constructor(
    private readonly repository: AccountRepository,
    private readonly credentialEncryptor: CredentialEncryptor,
    private readonly clientFactory: BitgetClientFactory = (creds) => new BitgetClient(creds),
    private readonly enableBybitHedgeMode?: BybitHedgeModeEnabler
  ) {}

  public async connect(
    telegramUserId: string,
    name: string,
    credentials: ExchangeCredentials,
    exchange: ExchangeName = 'bybit',
    environment: ExchangeEnvironment = 'mainnet'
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

    if (exchange === 'bybit' && this.enableBybitHedgeMode !== undefined) {
      // Orders use positionIdx 1/2, which Bybit rejects in one-way mode. Fail the
      // connection here so the user hears about it now, not on the first signal.
      try {
        await this.enableBybitHedgeMode(credentials, environment);
      } catch (error) {
        console.warn(`[Account Service] Failed to set hedge mode for Bybit account "${name}":`, error);
        throw new Error('Bybit hedge mode could not be enabled; check the API key, its permissions, and that no positions are open');
      }
    }

    return this.repository.create({
      exchange,
      environment,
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
