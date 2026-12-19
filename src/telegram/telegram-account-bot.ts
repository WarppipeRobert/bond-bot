import { Bot, type Context } from 'grammy';
import type { ExchangeAccount } from '../accounts/account-repository.js';
import type { ExchangeEnvironment, ExchangeName } from '../accounts/account-repository.js';
import { AccountConnectError, type ExchangeCredentials } from '../accounts/account-service.js';
import { ConnectConversationStore } from './connect-conversation-store.js';
import { credentialFingerprint, writeBybitDiagnostic } from '../exchanges/bybit/bybit-diagnostics.js';
import type { StrategyRepository } from '../strategies/strategy-repository.js';
import type { StrategySubscriptionRepository } from '../strategies/strategy-subscription-repository.js';
import { normalizeStrategyName, parseStrategyIds, STRATEGY_NAME_MAX_LENGTH, type Strategy } from '../strategies/strategy.js';

export interface TelegramStrategySubscriptions {
  /** Strategies, registered by admins with /add_strategy. */
  readonly strategies: StrategyRepository;
  readonly subscriptions: StrategySubscriptionRepository;
  /** Usernames allowed to manage strategies; they may also use every other command. */
  readonly adminUserNames: readonly string[];
}

/** Shown in Telegram's "/" menu for every user. */
export const USER_COMMAND_MENU = [
  { command: 'start', description: 'Help and the list of commands' },
  { command: 'connect', description: 'Connect a Bybit account: /connect main (real) | demo:name' },
  { command: 'accounts', description: 'Your accounts, environments and strategies' },
  { command: 'disconnect', description: 'Disconnect an account: /disconnect <name>' },
  { command: 'strategies', description: 'All strategies with their ids' },
  { command: 'subscribe', description: 'Receive strategies: /subscribe 1,2,3' },
  { command: 'unsubscribe', description: 'Stop strategies: /unsubscribe 1,2' }
] as const;

/** Added to the menu in each admin's own chat. */
export const ADMIN_COMMAND_MENU = [
  { command: 'add_strategy', description: 'Admin: register a strategy: /add_strategy <name>' },
  { command: 'remove_strategy', description: 'Admin: remove a strategy: /remove_strategy <id>' }
] as const;

export interface TelegramMessageContext {
  readonly userId: string;
  readonly username?: string;
  readonly text: string;
  readonly messageId: number;
  reply(text: string): Promise<void>;
  deleteMessage(messageId: number): Promise<void>;
}

export interface TelegramAccountService {
  connect(
    telegramUserId: string,
    name: string,
    credentials: ExchangeCredentials,
    exchange?: ExchangeName,
    environment?: ExchangeEnvironment
  ): Promise<ExchangeAccount>;
  list(telegramUserId: string): Promise<readonly ExchangeAccount[]>;
  disconnect(telegramUserId: string, name: string): Promise<boolean>;
}

export class TelegramAccountBot {
  public readonly bot: Bot;
  private readonly allowedUsernames: ReadonlySet<string>;
  private readonly adminUsernames: ReadonlySet<string>;
  private readonly authorizedChatIds = new Set<string>();
  private readonly adminMenuChatIds = new Set<string>();
  private started = false;

  public constructor(
    token: string,
    allowedUsernames: readonly string[],
    private readonly accountService: TelegramAccountService,
    private readonly conversations = new ConnectConversationStore(),
    private readonly onUserAuthorized?: (userId: string, username?: string) => Promise<void>,
    private readonly signals?: TelegramStrategySubscriptions
  ) {
    this.adminUsernames = new Set((signals?.adminUserNames ?? []).map(normalizeUsername));
    this.allowedUsernames = new Set([...allowedUsernames.map(normalizeUsername), ...this.adminUsernames]);
    this.bot = new Bot(token);
    this.bot.command('start', (context) => this.handleStart(this.toMessageContext(context)));
    this.bot.command('connect', (context) => this.handleConnect(this.toMessageContext(context)));
    this.bot.command('accounts', (context) => this.handleAccounts(this.toMessageContext(context)));
    this.bot.command('disconnect', (context) => this.handleDisconnect(this.toMessageContext(context)));
    this.bot.command('strategies', (context) => this.handleStrategies(this.toMessageContext(context)));
    this.bot.command('subscribe', (context) => this.handleSubscribe(this.toMessageContext(context)));
    this.bot.command('unsubscribe', (context) => this.handleUnsubscribe(this.toMessageContext(context)));
    this.bot.command(['add_strategy', 'addstrategy'], (context) => this.handleAddStrategy(this.toMessageContext(context)));
    this.bot.command(['remove_strategy', 'removestrategy'], (context) => this.handleRemoveStrategy(this.toMessageContext(context)));
    this.bot.on('message:text', (context) => this.handleText(this.toMessageContext(context)));
  }

  public async start(): Promise<void> {
    await this.publishCommandMenu();
    await this.bot.start({ allowed_updates: ['message'] });
  }

  /**
   * Registers the "/" command menu with Telegram, and lets admins get their extra
   * commands when they next message the bot. Failures are logged, never thrown.
   */
  public async publishCommandMenu(): Promise<void> {
    this.started = true;
    try {
      await this.bot.api.setMyCommands(USER_COMMAND_MENU);
      console.log('[Telegram Bot] Command menu registered');
    } catch (err) {
      console.error('[Telegram Bot] Failed to set the command menu:', err);
    }
  }

  public async stop(): Promise<void> {
    await this.bot.stop();
  }

  public async handleStart(context: TelegramMessageContext): Promise<void> {
    if (!await this.authorize(context)) return;
    console.log(`[Telegram Bot] User @${context.username ?? context.userId} executed /start`);
    const helpMessage = [
      'Welcome to Bond Bot! 🤖',
      '',
      'Supported Exchange: Bybit',
      '',
      'You are authorized to use this bot. Here are the available commands:',
      '',
      '🔹 /connect <account-name>',
      'Connect a REAL Bybit account: /connect main',
      'Connect a Bybit demo account: /connect demo:test',
      'The bot will prompt you for the required API credentials.',
      '',
      '🔹 /accounts',
      'List all your connected exchange accounts and their status.',
      '',
      '🔹 /disconnect <account-name>',
      'Disconnect an exchange account (e.g., /disconnect main).',
      '',
      '🔹 /strategies',
      'List the strategies with their IDs.',
      '',
      '🔹 /subscribe <ids|all>',
      'Trade strategies on all your accounts (e.g., /subscribe 1,2,3).',
      'Use /subscribe <account-name> <ids|all> for one account.',
      'An account only trades the strategies it is subscribed to.',
      '',
      '🔹 /unsubscribe <ids|all>',
      'Stop trading strategies (also /unsubscribe <account-name> <ids|all>).',
      '',
      '🔹 /start',
      'Show this help menu and check authorization status.',
      ...(this.isAdmin(context.username) ? [
        '',
        '🛠 Admin',
        '🔹 /add_strategy <strategy name>',
        'Register a strategy (e.g., /add_strategy AI TopLife Sniper).',
        'Alerts whose "strategy" equals the name (any case) belong to it.',
        '',
        '🔹 /remove_strategy <id>',
        'Remove a strategy and every subscription to it.'
      ] : [])
    ].join('\n');
    await context.reply(helpMessage);
  }

  public async handleConnect(context: TelegramMessageContext): Promise<void> {
    if (!await this.authorize(context)) return;
    const target = connectTarget(commandArgument(context.text, 'connect'));
    if (target === undefined) {
      await context.reply('Usage: /connect <account-name> (real) or /connect demo:<account-name>');
      return;
    }
    console.log(`[Telegram Bot] User @${context.username ?? context.userId} initiated /connect for ${target.exchange} ${target.environment} account "${target.name}"`);
    this.conversations.begin(context.userId, target.name, target.exchange, target.environment);
    await context.reply(target.environment === 'mainnet'
      ? `Connecting REAL (mainnet) account ${target.name}. Use a mainnet API key.\nSend the API key for this account.`
      : `Connecting ${target.environment.toUpperCase()} account ${target.name}. Use a ${target.environment} API key.\nSend the API key for this account.`);
  }

  public async handleText(context: TelegramMessageContext): Promise<void> {
    if (
      !this.isAuthorized(context.username)
      || !this.conversations.has(context.userId)
    ) return;

    console.log('[Telegram Credential Input]', {
      userId: context.userId,
      messageId: context.messageId,
      length: context.text.length,
      fingerprint: credentialFingerprint(context.text)
    });
    writeBybitDiagnostic({
      event: 'telegram-credential-input',
      userId: context.userId,
      messageId: context.messageId,
      length: context.text.length,
      fingerprint: credentialFingerprint(context.text)
    });
    const next = this.conversations.acceptCredential(context.userId, context.text);
    if (next?.step === 'complete') this.conversations.clear(context.userId);
    await context.deleteMessage(context.messageId);
    if (next === undefined) return;
    if (next.step === 'api-secret') {
      await context.reply('Send the API secret for this account.');
      return;
    }
    if (next.step === 'passphrase') {
      await context.reply('Send the passphrase for this account.');
      return;
    }
    if (next.step === 'complete') {
      try {
          await this.accountService.connect(context.userId, next.name, {
          apiKey: next.apiKey,
          apiSecret: next.apiSecret,
          passphrase: next.passphrase
          }, next.exchange, next.environment);
        console.log(`[Telegram Bot] ${next.environment} account "${next.name}" successfully connected for user @${context.username ?? context.userId}`);
        await context.reply(`Account ${next.name} connected (${environmentLabel(next.environment)}).${this.signals === undefined ? '' : '\nChoose what it trades: /strategies, then /subscribe <ids>.'}`);
      } catch (error) {
        console.log(`[Telegram Bot Error] Connecting account "${next.name}" failed:`, error);
        await context.reply(error instanceof AccountConnectError
          ? `Could not connect account ${next.name}: ${error.userMessage}\nThen send /connect again.`
          : 'Could not connect account. Please start again.');
      }
    }
  }

  public async handleAccounts(context: TelegramMessageContext): Promise<void> {
    if (!await this.authorize(context)) return;
    console.log(`[Telegram Bot] User @${context.username ?? context.userId} executed /accounts`);
    const accounts = await this.accountService.list(context.userId);
    if (accounts.length === 0) {
      await context.reply('No accounts connected.');
      return;
    }
    const subscriptions = this.signals === undefined
      ? undefined
      : await this.signals.subscriptions.listByAccountIds(accounts.map((account) => account.id));
    const names = this.signals === undefined ? new Map<number, string>() : await this.strategyNames();
    await context.reply(`Accounts:\n${accounts.map((account) => {
      const line = `- ${account.name} (${environmentLabel(account.environment)}, ${account.isActive ? 'active' : 'inactive'})`;
      if (subscriptions === undefined) return line;
      const ids = subscriptions.get(account.id) ?? [];
      return `${line}\n  Strategies: ${ids.length === 0 ? 'none (use /subscribe)' : ids.map((id) => `#${id} ${names.get(id) ?? '?'}`).join(', ')}`;
    }).join('\n')}`);
  }

  public async handleDisconnect(context: TelegramMessageContext): Promise<void> {
    if (!await this.authorize(context)) return;
    const name = commandArgument(context.text, 'disconnect');
    if (name === undefined) {
      await context.reply('Usage: /disconnect <account-name>');
      return;
    }
    console.log(`[Telegram Bot] User @${context.username ?? context.userId} executed /disconnect for account "${name}"`);
    const disconnected = await this.accountService.disconnect(context.userId, name);
    await context.reply(disconnected ? `Account ${name} disconnected.` : 'Account not found.');
  }

  public async handleStrategies(context: TelegramMessageContext): Promise<void> {
    if (!await this.authorize(context) || this.signals === undefined) return;
    const strategies = await this.signals.strategies.list();
    if (strategies.length === 0) {
      await context.reply('No strategies are registered yet.');
      return;
    }
    const accounts = await this.accountService.list(context.userId);
    const subscriptions = await this.signals.subscriptions.listByAccountIds(accounts.map((account) => account.id));
    // ✅ marks strategies any of the user's accounts trades; /accounts shows which.
    const subscribed = new Set([...subscriptions.values()].flat());
    const lines = strategies.map((strategy) => `${strategy.id}. ${strategy.name}${subscribed.has(strategy.id) ? ' ✅' : ''}`);
    await context.reply(`Strategies:\n${lines.join('\n')}\n\nSubscribe with /subscribe 1,2,3 or /subscribe all`);
  }

  public async handleSubscribe(context: TelegramMessageContext): Promise<void> {
    await this.changeSubscriptions(context, 'subscribe');
  }

  public async handleUnsubscribe(context: TelegramMessageContext): Promise<void> {
    await this.changeSubscriptions(context, 'unsubscribe');
  }

  private async changeSubscriptions(context: TelegramMessageContext, command: 'subscribe' | 'unsubscribe'): Promise<void> {
    if (!await this.authorize(context) || this.signals === undefined) return;
    const usage = `Usage: /${command} <ids|all> or /${command} <account-name> <ids|all>\nExample: /${command} 1,2,3`;
    const target = subscriptionTarget(commandArgument(context.text, command));
    if (target === undefined) {
      await context.reply(usage);
      return;
    }
    const owned = await this.accountService.list(context.userId);
    if (owned.length === 0) {
      await context.reply('No accounts connected. Use /connect first.');
      return;
    }
    const accounts = target.accountName === undefined
      ? owned
      : owned.filter((account) => account.name === target.accountName);
    if (accounts.length === 0) {
      await context.reply('Account not found.');
      return;
    }
    const strategies = await this.signals.strategies.list();
    const known = new Set(strategies.map((strategy) => strategy.id));
    const ids = target.ids === 'all' ? [...known] : target.ids;
    const unknown = ids.filter((id) => !known.has(id));
    if (unknown.length > 0) {
      await context.reply(`Unknown strategy ID: ${unknown.join(', ')}. See /strategies.`);
      return;
    }
    if (ids.length === 0) {
      await context.reply('No strategies are registered yet.');
      return;
    }
    for (const account of accounts) {
      if (command === 'subscribe') await this.signals.subscriptions.add(account.id, ids);
      else await this.signals.subscriptions.remove(account.id, ids);
    }
    console.log(`[Telegram Bot] User @${context.username ?? context.userId} ${command}d ${accounts.map((account) => `"${account.name}"`).join(', ')} ${command === 'subscribe' ? 'to' : 'from'} strategies ${ids.join(', ')}`);
    const names = new Map(strategies.map((strategy) => [strategy.id, strategy.name]));
    const current = await this.signals.subscriptions.listByAccountIds(accounts.map((account) => account.id));
    await context.reply(accounts.map((account) => {
      const subscribed = current.get(account.id) ?? [];
      return `Account ${account.name} trades: ${subscribed.length === 0 ? 'no strategies' : subscribed.map((id) => `#${id} ${names.get(id) ?? '?'}`).join(', ')}`;
    }).join('\n'));
  }

  public async handleAddStrategy(context: TelegramMessageContext): Promise<void> {
    if (!await this.authorizeAdmin(context) || this.signals === undefined) return;
    const name = normalizeStrategyName(commandArgument(context.text, 'add_?strategy'));
    if (name === undefined) {
      await context.reply('Usage: /add_strategy <strategy name>\nExample: /add_strategy AI TopLife Sniper');
      return;
    }
    if (name.length > STRATEGY_NAME_MAX_LENGTH) {
      await context.reply(`Strategy name is too long (max ${STRATEGY_NAME_MAX_LENGTH} characters).`);
      return;
    }
    const { strategy, created } = await this.signals.strategies.add(name);
    if (!created) {
      await context.reply(`Strategy "${strategy.name}" is already registered as #${strategy.id}.`);
      return;
    }
    console.log(`[Telegram Bot] Admin @${context.username ?? context.userId} added strategy #${strategy.id} "${strategy.name}"`);
    await context.reply(`Strategy #${strategy.id} "${strategy.name}" registered.\nAlerts with "strategy": "${strategy.name}" are now accepted. Users subscribe with /subscribe ${strategy.id}.`);
  }

  public async handleRemoveStrategy(context: TelegramMessageContext): Promise<void> {
    if (!await this.authorizeAdmin(context) || this.signals === undefined) return;
    const ids = parseStrategyIds(commandArgument(context.text, 'remove_?strategy') ?? '');
    if (ids === undefined || ids.length !== 1) {
      await context.reply('Usage: /remove_strategy <id>');
      return;
    }
    const removed = await this.signals.strategies.remove(ids[0]!);
    if (removed === undefined) {
      await context.reply(`Strategy #${ids[0]} not found.`);
      return;
    }
    console.log(`[Telegram Bot] Admin @${context.username ?? context.userId} removed strategy #${removed.strategy.id} "${removed.strategy.name}" (${removed.removedSubscriptions} subscriptions)`);
    await context.reply(`Strategy #${removed.strategy.id} "${removed.strategy.name}" removed, along with ${removed.removedSubscriptions} account subscription(s). Its alerts will now be rejected.`);
  }

  private async strategyNames(): Promise<ReadonlyMap<number, string>> {
    return new Map((await this.signals!.strategies.list()).map((strategy: Strategy) => [strategy.id, strategy.name]));
  }

  public getAuthorizedChatIds(): readonly string[] {
    return Array.from(this.authorizedChatIds);
  }

  private async authorize(context: TelegramMessageContext): Promise<boolean> {
    if (this.isAuthorized(context.username)) {
      this.authorizedChatIds.add(context.userId);
      if (this.isAdmin(context.username)) this.showAdminMenu(context.userId);
      if (this.onUserAuthorized !== undefined) {
        void this.onUserAuthorized(context.userId, context.username).catch((err) => {
          console.error('[Telegram User Track] Failed to save authorized user:', err);
        });
      }
      return true;
    }
    console.warn(`[Telegram Auth Denied] Username: @${context.username ?? 'none'} (ID: ${context.userId})`);
    await context.reply('You are not authorized to use this bot.');
    return false;
  }

  private async authorizeAdmin(context: TelegramMessageContext): Promise<boolean> {
    if (!await this.authorize(context)) return false;
    if (this.isAdmin(context.username)) return true;
    console.warn(`[Telegram Admin Denied] Username: @${context.username ?? 'none'} (ID: ${context.userId})`);
    await context.reply('Only admins can manage strategies.');
    return false;
  }

  /** Gives an admin's private chat (chat id = user id) the admin commands in its "/" menu, once per run. */
  private showAdminMenu(userId: string): void {
    if (!this.started || this.adminMenuChatIds.has(userId)) return;
    this.adminMenuChatIds.add(userId);
    void this.bot.api
      .setMyCommands([...USER_COMMAND_MENU, ...ADMIN_COMMAND_MENU], { scope: { type: 'chat', chat_id: Number(userId) } })
      .catch((err) => {
        this.adminMenuChatIds.delete(userId);
        console.error('[Telegram Bot] Failed to set the admin command menu:', err);
      });
  }

  private isAdmin(username?: string): boolean {
    return username !== undefined && this.adminUsernames.has(normalizeUsername(username));
  }

  private isAuthorized(username?: string): boolean {
    if (username === undefined || username.trim().length === 0) return false;
    return this.allowedUsernames.has(normalizeUsername(username));
  }

  private toMessageContext(context: Context): TelegramMessageContext {
    const message = context.message;
    const userId = context.from?.id;
    const username = context.from?.username;
    const text = message?.text;
    if (message === undefined || userId === undefined || text === undefined) {
      throw new Error('Expected a Telegram text message from a user');
    }
    return {
      userId: String(userId),
      username,
      text,
      messageId: message.message_id,
      reply: async (text) => { await context.reply(text); },
      deleteMessage: async () => { await context.deleteMessage(); }
    };
  }
}


function commandArgument(text: string, command: string): string | undefined {
  const match = new RegExp(`^/${command}(?:@\\w+)?\\s+(.+)$`, 'i').exec(text);
  const value = match?.[1]?.trim();
  return value === undefined || value.length === 0 ? undefined : value;
}

/** `main` (mainnet), `demo:main`, `testnet:main`; a legacy `bybit:` prefix means mainnet. */
function connectTarget(value: string | undefined):
  { readonly name: string; readonly exchange: ExchangeName; readonly environment: ExchangeEnvironment } | undefined {
  if (value === undefined) return undefined;
  const prefixed = /^(bybit|mainnet|demo|testnet):(.*)$/i.exec(value);
  const prefix = prefixed?.[1]?.toLowerCase();
  const name = (prefixed === null ? value : prefixed[2] ?? '').trim();
  if (name.length === 0 || /\s/.test(name)) return undefined;
  const environment: ExchangeEnvironment = prefix === 'demo' || prefix === 'testnet' ? prefix : 'mainnet';
  return { name, exchange: 'bybit', environment };
}

function environmentLabel(environment: ExchangeEnvironment): string {
  return environment === 'mainnet' ? 'REAL' : environment.toUpperCase();
}

function normalizeUsername(name: string): string {
  return name.trim().toLowerCase().replace(/^@/, '');
}

/** `1,2,3` | `all` | `<account-name> 1,2,3` | `<account-name> all`. */
function subscriptionTarget(value: string | undefined):
  { readonly accountName?: string; readonly ids: readonly number[] | 'all' } | undefined {
  if (value === undefined) return undefined;
  const parse = (text: string): readonly number[] | 'all' | undefined =>
    text.trim().toLowerCase() === 'all' ? 'all' : parseStrategyIds(text);
  const whole = parse(value);
  if (whole !== undefined) return { ids: whole };
  const match = /^(\S+)\s+(.+)$/s.exec(value);
  if (match === null) return undefined;
  const ids = parse(match[2]!);
  return ids === undefined ? undefined : { accountName: match[1]!, ids };
}
