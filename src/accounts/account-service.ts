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

/** A connection failure whose `userMessage` is safe to show to the user: it says what to fix. */
export class AccountConnectError extends Error {
  public constructor(message: string, public readonly userMessage: string) {
    super(message);
    this.name = 'AccountConnectError';
  }
}

/** Explains a Bybit rejection of the account's keys in terms the user can act on. */
export function explainBybitConnectFailure(error: unknown, environment: ExchangeEnvironment): string {
  const retCode = typeof error === 'object' && error !== null ? (error as { retCode?: unknown }).retCode : undefined;
  const where = environment === 'mainnet' ? 'real (mainnet)' : environment;
  switch (retCode) {
    case 10003:
      return `Bybit does not recognise this API key for a ${where} account. Check that the key was created for ${where} trading and copied in full.`;
    case 10004:
      return 'The API secret does not match the API key. Copy both again from Bybit.';
    case 10005:
      return 'The API key does not have trading permission. On Bybit, give it Read-Write access and enable Contract Orders and Positions.';
    case 10010:
      return 'The API key is restricted to other IP addresses. Remove the IP restriction on Bybit, or ask the admin which IP to allow.';
    case 33004:
      return 'The API key has expired. Create a new one on Bybit.';
    default:
      return 'Bybit rejected the account setup. Check that the API key has Read-Write Contract permission and that the account has no open positions.';
  }
}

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
        throw new AccountConnectError(
          'Bybit hedge mode could not be enabled; check the API key, its permissions, and that no positions are open',
          explainBybitConnectFailure(error, environment)
        );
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
