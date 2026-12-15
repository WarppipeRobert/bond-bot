import type { ExchangeCredentials } from '../../accounts/account-service.js';
import type { ExchangeAccount } from '../../accounts/account-repository.js';
import type { CredentialEncryptor } from '../../accounts/credential-encryptor.js';
import type { SignalEvent } from '../../domain/signal.js';
import type { AccountOrderRepository } from '../../orders/account-order-repository.js';
import type { OrderExecutionResult } from '../../orders/order-execution-result.js';
import { BitgetOrderExecutor, type ContractConfigFetcher } from '../bitget/bitget-order-executor.js';
import { BybitClient } from './bybit-client.js';
import { bybitApiUrl } from './bybit-environment.js';
import type { BitgetTradingClient, BitgetMarket } from '../bitget/bitget-client.js';

export type BybitClientFactory = (credentials: ExchangeCredentials, account: ExchangeAccount) => BitgetTradingClient;
export type BybitOrderExecutorFactory = (
  orders: AccountOrderRepository,
  client: BitgetTradingClient,
  account: ExchangeAccount
) => Pick<BitgetOrderExecutor, 'execute'>;

/** Runs the shared order workflow with the Bybit V5 client adapter. */
export class BybitAccountSignalExecutor {
  public constructor(
    private readonly credentialEncryptor: Pick<CredentialEncryptor, 'decrypt'>,
    private readonly orders: AccountOrderRepository,
    private readonly createClient: BybitClientFactory = (credentials, account) =>
      new BybitClient(credentials, undefined, bybitApiUrl(account.environment)),
    private readonly createExecutor: BybitOrderExecutorFactory = (orders, client) => new BitgetOrderExecutor(orders, client)
  ) {}

  public async execute(account: ExchangeAccount, signal: SignalEvent): Promise<OrderExecutionResult | undefined> {
    const client = this.createClient({
      apiKey: this.credentialEncryptor.decrypt(account.apiKey),
      apiSecret: this.credentialEncryptor.decrypt(account.apiSecret)
    }, account);
    return this.createExecutor(this.orders, client, account).execute(account, signal);
  }
}

export function createBybitClient(credentials: ExchangeCredentials): BitgetTradingClient {
  return new BybitClient(credentials);
}

export function createBybitOrderExecutor(
  orders: AccountOrderRepository,
  client: BitgetTradingClient,
  contractConfigFetcher?: ContractConfigFetcher
): BitgetOrderExecutor {
  return new BitgetOrderExecutor(orders, client, undefined, undefined, undefined, contractConfigFetcher);
}

export type { BitgetMarket };
