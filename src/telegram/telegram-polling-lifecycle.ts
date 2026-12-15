import type { Bot, BotError, PollingOptions } from 'grammy';

type TelegramPollingBot = Pick<Bot, 'start' | 'stop' | 'catch'>;
type PollingFailureHandler = (error: unknown) => void;

class StartupSignal {
  public readonly promise: Promise<void>;
  private resolvePromise?: () => void;

  public constructor() {
    this.promise = new Promise<void>(this.captureResolver.bind(this));
  }

  public resolve(): void {
    this.resolvePromise?.();
  }

  private captureResolver(resolve: () => void): void {
    this.resolvePromise = resolve;
  }
}

export class TelegramPollingLifecycle {
  private pollingPromise?: Promise<void>;
  private startupPromise?: Promise<void>;
  private startupComplete = false;
  private stopping = false;
  private pollingFailureHandler?: PollingFailureHandler;

  public constructor(
    private readonly bot: TelegramPollingBot,
    private readonly reportError: (error: unknown) => void = reportTelegramMiddlewareError
  ) {
    this.bot.catch(this.handleMiddlewareError.bind(this));
  }

  public start(handleFailure: PollingFailureHandler = this.reportError): Promise<void> {
    if (this.startupPromise === undefined) {
      this.pollingFailureHandler = handleFailure;
      this.startupPromise = this.startPolling();
    }
    return this.startupPromise;
  }

  public async stop(): Promise<void> {
    const pollingPromise = this.pollingPromise;
    this.pollingPromise = undefined;
    this.startupPromise = undefined;
    this.startupComplete = false;
    this.pollingFailureHandler = undefined;
    if (pollingPromise === undefined) return;

    this.stopping = true;
    try {
      const results = await Promise.allSettled([this.bot.stop(), pollingPromise]);
      const failure = results.find(
        (result): result is PromiseRejectedResult => result.status === 'rejected'
      );
      if (failure !== undefined) throw failure.reason;
    } finally {
      this.stopping = false;
    }
  }

  private async startPolling(): Promise<void> {
    const started = new StartupSignal();
    const options: PollingOptions = {
      allowed_updates: ['message'],
      onStart: started.resolve.bind(started)
    };
    const pollingPromise = this.bot.start(options);
    this.pollingPromise = pollingPromise;
    this.ownPollingSettlement(pollingPromise);
    try {
      await Promise.race([
        started.promise,
        this.rejectIfPollingEndsDuringStartup(pollingPromise)
      ]);
      this.startupComplete = true;
    } catch (error) {
      this.pollingPromise = undefined;
      this.startupPromise = undefined;
      this.pollingFailureHandler = undefined;
      throw error;
    }
  }

  private async rejectIfPollingEndsDuringStartup(pollingPromise: Promise<void>): Promise<never> {
    await pollingPromise;
    throw new Error('Telegram polling stopped during startup');
  }

  private ownPollingSettlement(pollingPromise: Promise<void>): void {
    void pollingPromise.then(
      () => { this.handlePollingSettlement(pollingPromise, new Error('Telegram polling stopped unexpectedly')); },
      (error: unknown) => { this.handlePollingSettlement(pollingPromise, error); }
    );
  }

  private handlePollingSettlement(pollingPromise: Promise<void>, error: unknown): void {
    if (
      this.pollingPromise !== pollingPromise
      || !this.startupComplete
      || this.stopping
    ) return;

    const handleFailure = this.pollingFailureHandler;
    this.pollingPromise = undefined;
    this.startupPromise = undefined;
    this.startupComplete = false;
    this.pollingFailureHandler = undefined;
    if (handleFailure === undefined) return;
    try {
      handleFailure(error);
    } catch {
      reportTelegramMiddlewareError(error);
    }
  }

  private handleMiddlewareError(error: BotError): void {
    try {
      this.reportError(error.error);
    } catch {
      reportTelegramMiddlewareError(error.error);
    }
  }
}

function reportTelegramMiddlewareError(error: unknown): void {
  console.error('Telegram bot middleware failed:', error);
}
