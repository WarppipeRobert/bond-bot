import { promisify } from 'node:util';
import type { Server } from 'node:http';
import type express from 'express';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import type { RedisBotSubscriber } from './bot/redis-bot-subscriber.js';
import type { AppConfig } from './config/config.js';
import type { ExchangeStreamManager } from './accounts/multi-exchange-stream-manager.js';
import type { TelegramPollingLifecycle } from './telegram/telegram-polling-lifecycle.js';
import type { ReconciliationScheduler } from './reconciliation/reconciliation-scheduler.js';

export class ApplicationServer {
  private httpServer?: Server;
  private shutdownPromise?: Promise<void>;

  public constructor(
    private readonly config: AppConfig,
    private readonly app: express.Express,
    private readonly publisher: Pick<Redis, 'quit'>,
    private readonly subscriberClient: Pick<Redis, 'quit'>,
    private readonly pool: Pick<Pool, 'end'>,
    private readonly subscriber: Pick<RedisBotSubscriber, 'start' | 'stop'>,
    private readonly privateOrderStreams: Pick<ExchangeStreamManager, 'start' | 'stop'>,
    private readonly telegramPolling: Pick<TelegramPollingLifecycle, 'start' | 'stop'>,
    private readonly reconciliationScheduler: Pick<ReconciliationScheduler, 'start' | 'stop'>
  ) {}

  public async start(): Promise<void> {
    try {
      if (this.config.processRole !== 'gateway') {
        await this.privateOrderStreams.start();
        await this.subscriber.start();
      }
      if (this.config.processRole === 'all' || this.config.processRole === 'gateway') {
        await this.telegramPolling.start(this.handleTelegramPollingFailure.bind(this));
      }
      if (this.config.processRole === 'all' || this.config.processRole === 'bitget-worker') {
        this.reconciliationScheduler.start();
      }
      if (this.config.processRole === 'all' || this.config.processRole === 'gateway') {
        await this.listen();
      }
    } catch (error) {
      await this.shutdown();
      throw error;
    }
  }

  public shutdown(): Promise<void> {
    this.shutdownPromise ??= this.performShutdown();
    return this.shutdownPromise;
  }

  public handleStartupError(error: unknown): void {
    console.error(error);
    process.exitCode = 1;
  }

  private handleTelegramPollingFailure(_error: unknown): void {
    console.error('Telegram polling stopped unexpectedly');
    process.exitCode = 1;
    void this.shutdown().catch(this.handleRuntimeShutdownFailure.bind(this));
  }

  private handleRuntimeShutdownFailure(_error: unknown): void {
    console.error('Application shutdown failed after Telegram polling failure');
  }

  private async listen(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const server = this.app.listen(this.config.port, () => {
        server.off('error', onError);
        resolve();
      });
      const onError = (error: Error): void => {
        server.off('error', onError);
        if (this.httpServer === server) this.httpServer = undefined;
        reject(error);
      };
      this.httpServer = server;
      server.once('error', onError);
    });
  }

  private async performShutdown(): Promise<void> {
    this.reconciliationScheduler.stop();
    const lifecycleResults = await Promise.allSettled([
      this.privateOrderStreams.stop(),
      this.subscriber.stop(),
      this.telegramPolling.stop(),
      this.closeHttpServer()
    ]);
    const resourceResults = await Promise.allSettled([
      this.closeRedisClients(),
      this.closeDatabasePool()
    ]);
    const failure = [...lifecycleResults, ...resourceResults]
      .find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failure !== undefined) throw failure.reason;
  }

  private async closeHttpServer(): Promise<void> {
    const server = this.httpServer;
    this.httpServer = undefined;
    if (server === undefined) return;
    await promisify(server.close.bind(server))();
  }

  private async closeRedisClients(): Promise<void> {
    await Promise.all([this.publisher.quit(), this.subscriberClient.quit()]);
  }

  private async closeDatabasePool(): Promise<void> {
    await this.pool.end();
  }
}
