import 'dotenv/config';
import type { Api } from 'grammy';
import { Redis } from 'ioredis';
import { Pool } from 'pg';
import { AccountService, type BitgetCredentials } from './accounts/account-service.js';
import { AccountStreamLifecycleService } from './accounts/account-stream-lifecycle-service.js';
import type { ExchangeAccount } from './accounts/account-repository.js';
import { MultiExchangeStreamManager, NoopExchangeStreamManager } from './accounts/multi-exchange-stream-manager.js';
import { CredentialEncryptor } from './accounts/credential-encryptor.js';
import { PostgresAccountRepository } from './accounts/postgres-account-repository.js';
import { createApp } from './app.js';
import { ApplicationServer } from './application-server.js';
import { RedisBotSubscriber } from './bot/redis-bot-subscriber.js';
import { loadConfig, type AppConfig } from './config/config.js';
import { RedisContractConfigCache } from './cache/redis-contract-config-cache.js';
import { AccountSignalDispatcher } from './dispatch/account-signal-dispatcher.js';
import { BitgetAccountSignalExecutor, createBitgetClient, createBitgetOrderExecutor } from './exchanges/bitget/bitget-account-signal-executor.js';
import { BitgetClient, type BitgetMarket, type BitgetTradingClient } from './exchanges/bitget/bitget-client.js';
import { BitgetExitPlanReconciler, type ExitPlanNotifier } from './exchanges/bitget/bitget-exit-plan-reconciler.js';
import {
  BitgetPrivateOrderStream,
  BitgetPrivateOrderStreamManager
} from './exchanges/bitget/bitget-private-order-stream.js';
import { BybitAccountSignalExecutor, createBybitOrderExecutor } from './exchanges/bybit/bybit-account-signal-executor.js';
import { BybitClient } from './exchanges/bybit/bybit-client.js';
import { bybitApiUrl, bybitWebSocketUrl } from './exchanges/bybit/bybit-environment.js';
import {
  BybitPrivateOrderStream,
  BybitPrivateOrderStreamManager
} from './exchanges/bybit/bybit-private-order-stream.js';
import { PostgresAccountOrderRepository } from './orders/postgres-account-order-repository.js';
import { RedisSignalPublisher } from './publishers/redis-signal-publisher.js';
import { PostgresWebhookRepository } from './repositories/postgres-webhook-repository.js';
import { MissedExitPlanRecovery } from './reconciliation/missed-exit-plan-recovery.js';
import { ReconciliationScheduler } from './reconciliation/reconciliation-scheduler.js';
import { SecretGuard } from './security/secret-guard.js';
import { PostgresStrategyRepository } from './strategies/strategy-repository.js';
import { PostgresStrategySubscriptionRepository } from './strategies/strategy-subscription-repository.js';
import { SourceIpGuard } from './security/source-ip-guard.js';
import { WebhookService } from './services/webhook-service.js';
import { TelegramAccountBot } from './telegram/telegram-account-bot.js';
import { TelegramNotifier } from './telegram/telegram-notifier.js';
import { TelegramPollingLifecycle } from './telegram/telegram-polling-lifecycle.js';

export { ApplicationServer };

export function createServer(environment: NodeJS.ProcessEnv = process.env): ApplicationServer {
  const config = loadConfig(environment);
  const pool = new Pool({ connectionString: config.databaseUrl });
  const publisher = new Redis(config.redisUrl);
  const subscriberClient = new Redis(config.redisUrl);
  const repository = new PostgresWebhookRepository(pool);
  const strategies = new PostgresStrategyRepository(pool);
  const webhookService = new WebhookService(
    config.tradingViewAllowedIps,
    config.webhookSecret,
    repository,
    new RedisSignalPublisher(publisher),
    strategies
  );
  const strategySubscriptions = new PostgresStrategySubscriptionRepository(pool);
  const app = createApp({ config, webhookService });
  const accountRepository = new PostgresAccountRepository(pool);
  const accountOrderRepository = new PostgresAccountOrderRepository(pool);
  const credentialEncryptor = new CredentialEncryptor(config.credentialEncryptionKey);
  const accountService = new AccountService(
    accountRepository,
    credentialEncryptor,
    undefined,
    (credentials, environment) => new BybitClient(credentials, undefined, bybitApiUrl(environment)).enableHedgeMode()
  );
  const lazySender: { send?: (chatId: string, text: string) => Promise<void> } = {};
  const exitPlanNotifier = createExitPlanNotifier(accountRepository, lazySender);
  const privateOrderStreamFactory = new PrivateOrderStreamFactory(
    accountOrderRepository,
    exitPlanNotifier
  );
  const privateOrderStreams = new BitgetPrivateOrderStreamManager(
    accountRepository,
    credentialEncryptor,
    privateOrderStreamFactory.create.bind(privateOrderStreamFactory)
  );
  const bybitPrivateOrderStreamFactory = new BybitPrivateOrderStreamFactory(
    accountOrderRepository,
    exitPlanNotifier
  );
  const bybitPrivateOrderStreams = new BybitPrivateOrderStreamManager(
    accountRepository,
    credentialEncryptor,
    bybitPrivateOrderStreamFactory.create.bind(bybitPrivateOrderStreamFactory)
  );
  const allPrivateOrderStreams = new MultiExchangeStreamManager(
    privateOrderStreams,
    bybitPrivateOrderStreams
  );
  const selectedPrivateOrderStreams = config.processRole === 'gateway'
    ? new NoopExchangeStreamManager()
    : bybitPrivateOrderStreams;
  const accountLifecycleService = new AccountStreamLifecycleService(
    accountService,
    selectedPrivateOrderStreams
  );
  const saveAuthorizedUser = async (userId: string, username?: string) => {
    await pool.query(
      `INSERT INTO authorized_telegram_users (telegram_user_id, username, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (telegram_user_id) DO UPDATE SET username = EXCLUDED.username, updated_at = NOW()`,
      [userId, username ?? null]
    );
  };
  const telegramBot = new TelegramAccountBot(
    config.telegramBotToken,
    config.telegramAllowedUserNames,
    accountLifecycleService,
    undefined,
    saveAuthorizedUser,
    { strategies, subscriptions: strategySubscriptions, adminUserNames: config.telegramAdminUserNames }
  );
  const telegramMessageSender = new TelegramMessageSender(telegramBot.bot.api);
  lazySender.send = telegramMessageSender.send.bind(telegramMessageSender);
  const telegramNotifier = new TelegramNotifier(telegramMessageSender.send.bind(telegramMessageSender));
  const contractConfigCache = new RedisContractConfigCache(publisher, 'bitget');
  // Testnet instruments can differ from mainnet's; demo trades mainnet instruments.
  const bybitContractConfigCaches = {
    mainnet: new RedisContractConfigCache(publisher, 'bybit-mainnet'),
    demo: new RedisContractConfigCache(publisher, 'bybit-demo'),
    testnet: new RedisContractConfigCache(publisher, 'bybit-testnet')
  } as const;
  const accountSignalExecutor = new BitgetAccountSignalExecutor(
    credentialEncryptor,
    accountOrderRepository,
    createBitgetClient,
    (orders, client) => createBitgetOrderExecutor(
      orders,
      client,
      (market: BitgetMarket, c: BitgetTradingClient) => contractConfigCache.getContractConfig(market, c)
    )
  );
  const bybitAccountSignalExecutor = new BybitAccountSignalExecutor(
    credentialEncryptor,
    accountOrderRepository,
    (credentials, account) => new BybitClient(
      credentials,
      undefined,
      bybitApiUrl(account.environment)
    ),
    (orders, client, account) => createBybitOrderExecutor(
      orders,
      client,
      (market: BitgetMarket, c: BitgetTradingClient) =>
        bybitContractConfigCaches[account.environment].getContractConfig(market, c)
    )
  );
  const exchangeAccountSignalExecutor = {
    execute: (account: ExchangeAccount, signal: import('./domain/signal.js').SignalEvent) =>
      bybitAccountSignalExecutor.execute(account, signal)
  };
  const subscriberSource = {
    getAuthorizedChatIds: async () => {
      const dbUsers = await pool.query<{ telegram_user_id: string }>(
        'SELECT telegram_user_id FROM authorized_telegram_users'
      );
      const dbChatIds = dbUsers.rows.map((r) => r.telegram_user_id);
      const botChatIds = telegramBot.getAuthorizedChatIds();
      return Array.from(new Set([...dbChatIds, ...botChatIds]));
    }
  };
  const dispatcher = new AccountSignalDispatcher(
    selectedPrivateOrderStreams,
    exchangeAccountSignalExecutor,
    telegramNotifier,
    subscriberSource,
    config.accountDispatchConcurrency,
    strategySubscriptions
  );
  const subscriber = new RedisBotSubscriber(subscriberClient, dispatcher);
  const telegramPolling = new TelegramPollingLifecycle(telegramBot.bot);
  void telegramBot.publishCommandMenu();
  const reconciliationJob = new MissedExitPlanRecovery(
    pool,
    accountRepository,
    accountOrderRepository,
    credentialEncryptor,
    exitPlanNotifier
  );
  const reconciliationScheduler = new ReconciliationScheduler(
    async () => undefined,
    60_000
  );

  return new ApplicationServer(
    config,
    app,
    publisher,
    subscriberClient,
    pool,
    subscriber,
    bybitPrivateOrderStreams,
    telegramPolling,
    reconciliationScheduler
  );
}

function createExitPlanNotifier(
  accountRepository: PostgresAccountRepository,
  lazySender: { send?: (chatId: string, text: string) => Promise<void> }
): ExitPlanNotifier {
  return (notification) => {
    const kindLabel = notification.kind === 'tp' ? '🟢 Take Profit' : '🔴 Stop Loss';
    const directionLabel = notification.direction === 'long' ? 'Long' : 'Short';
    console.log(`[Exit Plan] ${kindLabel} triggered: ${notification.market} ${directionLabel} @ ${notification.triggerPrice} (qty: ${notification.filledQuantity})`);

    if (lazySender.send === undefined) return;
    void (async () => {
      try {
        const account = await accountRepository.findById(notification.exchangeAccountId);
        if (account === undefined) {
          console.warn(`[Exit Plan Notify] ⚠️ Account not found for exchangeAccountId: ${notification.exchangeAccountId}`);
          return;
        }
        const message = [
          `Account: ${account.name}`,
          `${kindLabel} triggered!`,
          `Market: ${notification.market}`,
          `Direction: ${directionLabel}`,
          `Price: ${notification.triggerPrice}`,
          `Quantity: ${notification.filledQuantity}`
        ].join('\n');
        await lazySender.send!(account.telegramUserId, message);
      } catch (error) {
        console.error('[Exit Plan Notify] ❌ Failed to send Telegram notification:', error);
      }
    })();
  };
}

class PrivateOrderStreamFactory {
  public constructor(
    private readonly accountOrders: PostgresAccountOrderRepository,
    private readonly onExitPlanTriggered?: ExitPlanNotifier
  ) {}

  public create(account: ExchangeAccount, credentials: BitgetCredentials): BitgetPrivateOrderStream {
    const client = new BitgetClient(credentials);
    return new BitgetPrivateOrderStream(
      account.id,
      credentials,
      client,
      new BitgetExitPlanReconciler(this.accountOrders, client, this.onExitPlanTriggered)
    );
  }
}

class BybitPrivateOrderStreamFactory {
  public constructor(
    private readonly accountOrders: PostgresAccountOrderRepository,
    private readonly onExitPlanTriggered: ExitPlanNotifier | undefined
  ) {}

  public create(account: ExchangeAccount, credentials: import('./accounts/account-service.js').ExchangeCredentials): BybitPrivateOrderStream {
    const client = new BybitClient(credentials, undefined, bybitApiUrl(account.environment));
    return new BybitPrivateOrderStream(
      account.id,
      credentials,
      client,
      new BitgetExitPlanReconciler(this.accountOrders, client, this.onExitPlanTriggered),
      {
        privateWebSocketUrl: bybitWebSocketUrl(account.environment)
      }
    );
  }
}

class TelegramMessageSender {
  public constructor(private readonly api: Pick<Api, 'sendMessage'>) {}

  public async send(chatId: string, text: string): Promise<void> {
    console.log(`[Telegram API] Attempting to send message to ${chatId}...`);
    try {
      await this.api.sendMessage(chatId, text);
      console.log(`[Telegram API] Message sent successfully to ${chatId}`);
    } catch (error) {
      console.error(`[Telegram API] ❌ Failed to send message to ${chatId}:`, error);
      throw error;
    }
  }
}

const server = createServer();
process.once('SIGINT', server.shutdown.bind(server));
process.once('SIGTERM', server.shutdown.bind(server));
void server.start().catch(server.handleStartupError.bind(server));
