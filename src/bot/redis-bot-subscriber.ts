import type { Redis } from 'ioredis';
import type { SignalEvent } from '../domain/signal.js';
import type { SignalHandler } from './signal-handler.js';

const TRADING_SIGNAL_CHANNEL = 'trading:signal';

export class RedisBotSubscriber {
  private readonly messageListener = this.acceptMessage.bind(this);
  private readonly inFlightSignals = new Set<Promise<void>>();
  private started = false;
  private stopping?: Promise<void>;

  public constructor(
    private readonly redis: Redis,
    private readonly signalHandler: SignalHandler,
    private readonly reportError: (error: unknown) => void = console.error
  ) {}

  public async start(): Promise<void> {
    await this.stopping;
    if (this.started) return;
    this.redis.on('message', this.messageListener);
    this.started = true;
    try {
      await this.redis.subscribe(TRADING_SIGNAL_CHANNEL);
    } catch (error) {
      this.redis.off('message', this.messageListener);
      this.started = false;
      throw error;
    }
  }

  public stop(): Promise<void> {
    this.stopping ??= this.performStop();
    const stopping = this.stopping;
    void stopping.then(
      () => { if (this.stopping === stopping) this.stopping = undefined; },
      () => { if (this.stopping === stopping) this.stopping = undefined; }
    );
    return stopping;
  }

  private async performStop(): Promise<void> {
    if (!this.started && this.inFlightSignals.size === 0) return;
    const wasStarted = this.started;
    this.started = false;
    if (wasStarted) this.redis.off('message', this.messageListener);
    const results = await Promise.allSettled([
      ...(wasStarted ? [this.redis.unsubscribe(TRADING_SIGNAL_CHANNEL)] : []),
      ...this.inFlightSignals
    ]);
    const failure = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    );
    if (failure !== undefined) throw failure.reason;
  }

  public async onMessage(channel: string, message: string): Promise<void> {
    if (channel !== TRADING_SIGNAL_CHANNEL) {
      return;
    }

    await this.signalHandler.handleSignal(JSON.parse(message) as SignalEvent);
  }

  private acceptMessage(channel: string, message: string): void {
    if (!this.started || channel !== TRADING_SIGNAL_CHANNEL) return;
    const handling = this.handleAcceptedMessage(channel, message);
    this.inFlightSignals.add(handling);
    void handling.then(() => { this.inFlightSignals.delete(handling); });
  }

  private async handleAcceptedMessage(channel: string, message: string): Promise<void> {
    try {
      await this.onMessage(channel, message);
    } catch (error) {
      try {
        this.reportError(error);
      } catch {
        // A failing reporter must not turn an owned EventEmitter task into an unhandled rejection.
      }
    }
  }
}
