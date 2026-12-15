import type { BitgetCredentials } from '../../accounts/account-service.js';
import type { ExchangeAccount } from '../../accounts/account-repository.js';
import type { CredentialEncryptor } from '../../accounts/credential-encryptor.js';
import type { SignalEvent } from '../../domain/signal.js';
import type { AccountOrderRepository } from '../../orders/account-order-repository.js';
import type { OrderExecutionResult } from '../../orders/order-execution-result.js';
import { BitgetClient, type BitgetTradingClient } from './bitget-client.js';
import { BitgetOrderExecutor, type ContractConfigFetcher } from './bitget-order-executor.js';

export type BitgetClientFactory = (credentials: BitgetCredentials) => BitgetTradingClient;

export type BitgetOrderExecutorFactory = (
  orders: AccountOrderRepository,
  client: BitgetTradingClient
) => Pick<BitgetOrderExecutor, 'execute'>;

export class BitgetAccountSignalExecutor {
  public constructor(
    private readonly credentialEncryptor: Pick<CredentialEncryptor, 'decrypt'>,
    private readonly orders: AccountOrderRepository,
    private readonly createClient: BitgetClientFactory = createBitgetClient,
    private readonly createExecutor: BitgetOrderExecutorFactory = createBitgetOrderExecutor
  ) {}

  public async execute(account: ExchangeAccount, signal: SignalEvent): Promise<OrderExecutionResult | undefined> {
    const client = this.createClient(this.decryptCredentials(account));
    return this.createExecutor(this.orders, client).execute(account, signal);
  }

  private decryptCredentials(account: ExchangeAccount): BitgetCredentials {
    return {
      apiKey: this.credentialEncryptor.decrypt(account.apiKey),
      apiSecret: this.credentialEncryptor.decrypt(account.apiSecret),
      passphrase: this.credentialEncryptor.decrypt(account.passphrase)
    };
  }
}

export function createBitgetClient(credentials: BitgetCredentials): BitgetTradingClient {
  return new BitgetClient(credentials);
}

export function createBitgetOrderExecutor(
  orders: AccountOrderRepository,
  client: BitgetTradingClient,
  contractConfigFetcher?: ContractConfigFetcher
): BitgetOrderExecutor {
  return new BitgetOrderExecutor(orders, client, undefined, undefined, undefined, contractConfigFetcher);
}
