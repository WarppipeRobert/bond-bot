import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { newDb, DataType } from 'pg-mem';
import { Redis } from 'ioredis';
import { AccountService } from '../src/accounts/account-service.js';
import { AccountStreamLifecycleService } from '../src/accounts/account-stream-lifecycle-service.js';
import type { ExchangeAccount } from '../src/accounts/account-repository.js';
import { CredentialEncryptor } from '../src/accounts/credential-encryptor.js';
import { PostgresAccountRepository } from '../src/accounts/postgres-account-repository.js';
import { createApp } from '../src/app.js';
import { ApplicationServer } from '../src/application-server.js';
import { RedisBotSubscriber } from '../src/bot/redis-bot-subscriber.js';
import { loadConfig } from '../src/config/config.js';
import { AccountSignalDispatcher } from '../src/dispatch/account-signal-dispatcher.js';
import { BitgetAccountSignalExecutor } from '../src/exchanges/bitget/bitget-account-signal-executor.js';
import { BitgetClient } from '../src/exchanges/bitget/bitget-client.js';
import { BitgetExitPlanReconciler } from '../src/exchanges/bitget/bitget-exit-plan-reconciler.js';
import {
  BitgetPrivateOrderStream,
  BitgetPrivateOrderStreamManager,
  type BitgetPrivateSocket,
  type BitgetPrivateSocketFactory
} from '../src/exchanges/bitget/bitget-private-order-stream.js';
import { PostgresAccountOrderRepository } from '../src/orders/postgres-account-order-repository.js';
import { RedisSignalPublisher } from '../src/publishers/redis-signal-publisher.js';
import { PostgresWebhookRepository } from '../src/repositories/postgres-webhook-repository.js';
import { SecretGuard } from '../src/security/secret-guard.js';
import { SourceIpGuard } from '../src/security/source-ip-guard.js';
import { WebhookService } from '../src/services/webhook-service.js';
import { TelegramAccountBot } from '../src/telegram/telegram-account-bot.js';
import { TelegramNotifier } from '../src/telegram/telegram-notifier.js';
import { TelegramPollingLifecycle } from '../src/telegram/telegram-polling-lifecycle.js';

class MockSocket implements BitgetPrivateSocket {
  private openListener?: () => void;
  private messageListener?: (data: unknown) => void;

  public onOpen(listener: () => void): void { this.openListener = listener; }
  public onMessage(listener: (data: unknown) => void): void { this.messageListener = listener; }
  public onClose(_listener: () => void): void {}
  public onError(_listener: (error: unknown) => void): void {}
  public send(data: string): void {
    if (data === 'ping') return;
    const parsed = JSON.parse(data);
    if (parsed.op === 'login') {
      setTimeout(() => {
        this.messageListener?.(JSON.stringify({ event: 'login', code: '0', msg: '' }));
      }, 50);
    }
  }
  public close(): void {}

  public triggerOpen(): void {
    this.openListener?.();
  }
}

class MockSocketFactory implements BitgetPrivateSocketFactory {
  public create(_url: string): BitgetPrivateSocket {
    const socket = new MockSocket();
    setTimeout(() => socket.triggerOpen(), 20);
    return socket;
  }
}

async function startDemoServer() {
  console.log('🚀 Initializing Bond Bot Demo Server (In-Memory Postgres & Local Redis)...');
  
  const db = newDb();
  // Register postgres function mock for gen_random_uuid
  db.public.registerFunction({
    name: 'gen_random_uuid',
    returns: DataType.text,
    implementation: () => Math.random().toString(36).substring(2)
  });

  db.public.registerFunction({
    name: 'jsonb',
    args: [DataType.text],
    returns: DataType.jsonb,
    implementation: (val) => val
  });

  const migrationFiles = [
    '001-create-webhooks.sql',
    '002-create-exchange-accounts.sql',
    '003-add-exit-plan-reconciliation.sql',
    '004-allow-replacement-stop-loss.sql',
    '006-add-bybit-exchange.sql'
  ];

  for (const file of migrationFiles) {
    const filePath = path.join(process.cwd(), 'db/migrations', file);
    let sql = fs.readFileSync(filePath, 'utf8');
    sql = sql.replace(/CREATE EXTENSION IF NOT EXISTS pgcrypto;/gi, '');
    db.public.none(sql);
  }

  const pool = new (db.adapters.createPg().Pool)() as any;
  const config = loadConfig(process.env);
  const publisher = new Redis(config.redisUrl);
  const subscriberClient = new Redis(config.redisUrl);
  const repository = new PostgresWebhookRepository(pool);
  const webhookService = new WebhookService(
    config.tradingViewAllowedIps,
    config.webhookSecret,
    repository,
    new RedisSignalPublisher(publisher)
  );

  // Wrap webhookService.receive for demo error logging & pg-mem inet IP normalization
  const origReceive = webhookService.receive.bind(webhookService);
  webhookService.receive = async (input) => {
    const normalizedInput = {
      ...input,
      sourceIp: input.sourceIp === '::1' ? '127.0.0.1' : input.sourceIp
    };
    try {
      return await origReceive(normalizedInput);
    } catch (err) {
      console.error('[Demo Webhook Error]:', err);
      throw err;
    }
  };
  const app = createApp({ config, webhookService });
  const accountRepository = new PostgresAccountRepository(pool);
  const accountOrderRepository = new PostgresAccountOrderRepository(pool);
  const credentialEncryptor = new CredentialEncryptor(config.credentialEncryptionKey);
  const accountService = new AccountService(accountRepository, credentialEncryptor);
  const mockSocketFactory = new MockSocketFactory();

  const privateOrderStreams = new BitgetPrivateOrderStreamManager(
    accountRepository,
    credentialEncryptor,
    (account, credentials) => new BitgetPrivateOrderStream(
      account.id,
      credentials,
      { getPendingExitPlans: async () => [] },
      { reconcile: async () => true },
      { socketFactory: mockSocketFactory }
    )
  );

  const accountLifecycleService = new AccountStreamLifecycleService(
    accountService,
    privateOrderStreams
  );

  const telegramBot = new TelegramAccountBot(
    config.telegramBotToken,
    config.telegramAllowedUserNames,
    accountLifecycleService
  );

  const telegramNotifier = new TelegramNotifier(async (chatId, text) => {
    console.log(`[Telegram Notification -> ${chatId}]: ${text}`);
  });

  const accountSignalExecutor = new BitgetAccountSignalExecutor(
    credentialEncryptor,
    accountOrderRepository
  );

  const dispatcher = new AccountSignalDispatcher(
    privateOrderStreams,
    accountSignalExecutor,
    telegramNotifier,
    config.accountDispatchConcurrency
  );

  const subscriber = new RedisBotSubscriber(subscriberClient, dispatcher);
  const telegramPolling = new TelegramPollingLifecycle(telegramBot.bot);

  const server = new ApplicationServer(
    config,
    app,
    publisher,
    subscriberClient,
    pool,
    subscriber,
    privateOrderStreams,
    telegramPolling,
    { start: () => undefined, stop: () => undefined }
  );

  await server.start();
  console.log(`\n✅ Bond Bot Server is running!`);
  console.log(`🤖 Telegram Bot Active: @richy_bond_bot`);
  console.log(`📍 Webhook HTTP Endpoint: http://localhost:${config.port}/webhooks/tradingview`);
  console.log(`🔑 Webhook Secret: ${config.webhookSecret}`);
  console.log(`⚡ Redis Connected: ${config.redisUrl}\n`);
  console.log(`💡 Press Ctrl+C to stop.\n`);

  process.once('SIGINT', async () => {
    await server.shutdown();
    process.exit(0);
  });
  process.once('SIGTERM', async () => {
    await server.shutdown();
    process.exit(0);
  });
}

void startDemoServer();
