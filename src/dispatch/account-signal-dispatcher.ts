import type { ExchangeAccount } from '../accounts/account-repository.js';
import type { SignalEvent } from '../domain/signal.js';
import type { OrderExecutionResult } from '../orders/order-execution-result.js';

export interface ActiveAccountSource {
  listActive(): Promise<readonly ExchangeAccount[]>;
}

export interface AccountSignalExecutor {
  execute(account: ExchangeAccount, signal: SignalEvent): Promise<OrderExecutionResult | undefined>;
}

export interface TelegramSubscriberSource {
  getAuthorizedChatIds(): readonly string[] | Promise<readonly string[]>;
}

export interface AccountSignalNotifier {
  notifySuccess(account: ExchangeAccount, signal: SignalEvent, result: OrderExecutionResult): Promise<void>;
  notifyFailure(account: ExchangeAccount, signal: SignalEvent, error: unknown): Promise<void>;
  notifySignalReceived(account: ExchangeAccount, signal: SignalEvent): Promise<void>;
  notifyUnassignedSignal?(chatId: string, signal: SignalEvent): Promise<void>;
}

export const DEFAULT_ACCOUNT_DISPATCH_CONCURRENCY = 5;

export class AccountSignalDispatcher {
  private readonly concurrency: number;
  private readonly subscribers?: TelegramSubscriberSource;

  public constructor(
    accounts: ActiveAccountSource,
    executor: AccountSignalExecutor,
    notifier: AccountSignalNotifier,
    concurrency?: number
  );
  public constructor(
    accounts: ActiveAccountSource,
    executor: AccountSignalExecutor,
    notifier: AccountSignalNotifier,
    subscribers?: TelegramSubscriberSource,
    concurrency?: number
  );
  public constructor(
    private readonly accounts: ActiveAccountSource,
    private readonly executor: AccountSignalExecutor,
    private readonly notifier: AccountSignalNotifier,
    subscribersOrConcurrency?: TelegramSubscriberSource | number,
    concurrency?: number
  ) {
    if (typeof subscribersOrConcurrency === 'number') {
      this.concurrency = subscribersOrConcurrency;
      this.subscribers = undefined;
    } else {
      this.subscribers = subscribersOrConcurrency;
      this.concurrency = concurrency ?? accountDispatchConcurrency();
    }

    if (!Number.isInteger(this.concurrency) || this.concurrency < 1) {
      throw new Error('Account dispatch concurrency must be a positive integer');
    }
  }

  public async handleSignal(signal: SignalEvent): Promise<void> {
    const accounts = await this.accounts.listActive();
    console.log(`[Signal Dispatcher] Signal received. Active accounts: ${accounts.length}`);

    if (accounts.length === 0 && this.subscribers !== undefined && this.notifier.notifyUnassignedSignal !== undefined) {
      const chatIds = await this.subscribers.getAuthorizedChatIds();
      for (const chatId of chatIds) {
        this.scheduleNotification(() => this.notifier.notifyUnassignedSignal!(chatId, signal));
      }
      return;
    }

    for (const account of accounts) {
      this.scheduleNotification(() => this.notifier.notifySignalReceived(account, signal));
    }

    const tasks = accounts.map((account) => async () => {
      try {
        console.log(`[Signal Dispatcher] Executing signal for account: ${account.name}`);
        const result = await this.executor.execute(account, signal);
        if (result !== undefined) {
          console.log(`[Signal Dispatcher] ✅ Success for account ${account.name}: filled ${result.filledQuantity}`);
          this.scheduleNotification(() => this.notifier.notifySuccess(account, signal, result));
        }
      } catch (error) {
        console.error(`[Signal Dispatcher] ❌ Failed for account ${account.name}:`, error);
        this.scheduleNotification(() => this.notifier.notifyFailure(account, signal, error));
      }
    });

    await this.runConcurrently(tasks);
  }

  private async runConcurrently(tasks: readonly (() => Promise<void>)[]): Promise<void> {
    let nextTask = 0;
    const worker = async (): Promise<void> => {
      while (nextTask < tasks.length) {
        const task = tasks[nextTask];
        nextTask += 1;
        if (task !== undefined) await task();
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.concurrency, tasks.length) }, worker));
  }

  private scheduleNotification(notification: () => Promise<void>): void {
    void notification().catch((error) => {
      console.error('[Notification Dispatch] Failed to send Telegram message:', error);
    });
  }
}

export function accountDispatchConcurrency(environment: NodeJS.ProcessEnv = process.env): number {
  const value = environment.ACCOUNT_DISPATCH_CONCURRENCY;
  if (value === undefined || value.length === 0) return DEFAULT_ACCOUNT_DISPATCH_CONCURRENCY;
  if (!/^\d+$/.test(value) || Number(value) < 1 || !Number.isSafeInteger(Number(value))) {
    throw new Error('ACCOUNT_DISPATCH_CONCURRENCY must be a positive integer');
  }
  return Number(value);
}
