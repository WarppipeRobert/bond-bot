import type { ExchangeAccount } from './account-repository.js';
import type { AccountStreamRegistry } from './account-stream-lifecycle-service.js';
import type { ActiveAccountSource } from '../dispatch/account-signal-dispatcher.js';

export interface ExchangeStreamManager extends AccountStreamRegistry, ActiveAccountSource {
  start(): Promise<void>;
  stop(): Promise<void>;
}

/** Routes stream lifecycle calls without coupling the dispatcher to an exchange. */
export class MultiExchangeStreamManager implements ExchangeStreamManager {
  public constructor(
    private readonly bitget: ExchangeStreamManager,
    private readonly bybit: ExchangeStreamManager
  ) {}

  public async start(): Promise<void> {
    await Promise.all([this.bitget.start(), this.bybit.start()]);
  }

  public async stop(): Promise<void> {
    const results = await Promise.allSettled([this.bitget.stop(), this.bybit.stop()]);
    const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failure !== undefined) throw failure.reason;
  }

  public async startAccount(account: ExchangeAccount): Promise<void> {
    await this.managerFor(account).startAccount(account);
  }

  public async stopAccount(accountId: string): Promise<void> {
    await Promise.all([this.bitget.stopAccount(accountId), this.bybit.stopAccount(accountId)]);
  }

  public async listActive(): Promise<readonly ExchangeAccount[]> {
    const [bitget, bybit] = await Promise.all([
      this.bitget.listActive(),
      this.bybit.listActive()
    ]);
    return [...bitget, ...bybit];
  }

  private managerFor(account: ExchangeAccount): ExchangeStreamManager {
    return account.exchange === 'bitget' ? this.bitget : this.bybit;
  }
}

export class NoopExchangeStreamManager implements ExchangeStreamManager {
  public async start(): Promise<void> {}
  public async stop(): Promise<void> {}
  public async startAccount(_account: ExchangeAccount): Promise<void> {}
  public async stopAccount(_accountId: string): Promise<void> {}
  public async listActive(): Promise<readonly ExchangeAccount[]> { return []; }
}
