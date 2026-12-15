import { Bot, type Context } from 'grammy';
import type { ExchangeAccount } from '../accounts/account-repository.js';
import type { ExchangeName } from '../accounts/account-repository.js';
import type { ExchangeCredentials } from '../accounts/account-service.js';
import { ConnectConversationStore } from './connect-conversation-store.js';
import { credentialFingerprint, writeBybitDiagnostic } from '../exchanges/bybit/bybit-diagnostics.js';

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
    exchange?: ExchangeName
  ): Promise<ExchangeAccount>;
  list(telegramUserId: string): Promise<readonly ExchangeAccount[]>;
  disconnect(telegramUserId: string, name: string): Promise<boolean>;
}

export class TelegramAccountBot {
  public readonly bot: Bot;
  private readonly allowedUsernames: ReadonlySet<string>;
  private readonly authorizedChatIds = new Set<string>();

  public constructor(
    token: string,
    allowedUsernames: readonly string[],
    private readonly accountService: TelegramAccountService,
    private readonly conversations = new ConnectConversationStore(),
    private readonly onUserAuthorized?: (userId: string, username?: string) => Promise<void>
  ) {
    this.allowedUsernames = new Set(
      allowedUsernames.map((name) => name.trim().toLowerCase().replace(/^@/, ''))
    );
    this.bot = new Bot(token);
    this.bot.command('start', (context) => this.handleStart(this.toMessageContext(context)));
    this.bot.command('connect', (context) => this.handleConnect(this.toMessageContext(context)));
    this.bot.command('accounts', (context) => this.handleAccounts(this.toMessageContext(context)));
    this.bot.command('disconnect', (context) => this.handleDisconnect(this.toMessageContext(context)));
    this.bot.on('message:text', (context) => this.handleText(this.toMessageContext(context)));
  }

  public async start(): Promise<void> {
    await this.bot.start({ allowed_updates: ['message'] });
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
      'Connect Bybit: /connect main',
      'The bot will prompt you for the required API credentials.',
      '',
      '🔹 /accounts',
      'List all your connected exchange accounts and their status.',
      '',
      '🔹 /disconnect <account-name>',
      'Disconnect an exchange account (e.g., /disconnect main).',
      '',
      '🔹 /start',
      'Show this help menu and check authorization status.'
    ].join('\n');
    await context.reply(helpMessage);
  }

  public async handleConnect(context: TelegramMessageContext): Promise<void> {
    if (!await this.authorize(context)) return;
    const target = connectTarget(commandArgument(context.text, 'connect'));
    if (target === undefined) {
      await context.reply('Usage: /connect <account-name>');
      return;
    }
    console.log(`[Telegram Bot] User @${context.username ?? context.userId} initiated /connect for ${target.exchange} account "${target.name}"`);
    this.conversations.begin(context.userId, target.name, target.exchange);
    await context.reply('Send the API key for this account.');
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
          }, next.exchange);
        console.log(`[Telegram Bot] Account "${next.name}" successfully connected for user @${context.username ?? context.userId}`);
        await context.reply(`Account ${next.name} connected.`);
      } catch (error) {
        console.log(`[Telegram Bot Error] Connecting account "${next.name}" failed:`, error);
        await context.reply('Could not connect account. Please start again.');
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
    await context.reply(`Accounts:\n${accounts.map((account) => `- ${account.name} (${account.isActive ? 'active' : 'inactive'})`).join('\n')}`);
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

  public getAuthorizedChatIds(): readonly string[] {
    return Array.from(this.authorizedChatIds);
  }

  private async authorize(context: TelegramMessageContext): Promise<boolean> {
    if (this.isAuthorized(context.username)) {
      this.authorizedChatIds.add(context.userId);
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

  private isAuthorized(username?: string): boolean {
    if (username === undefined || username.trim().length === 0) return false;
    const normalized = username.trim().toLowerCase().replace(/^@/, '');
    return this.allowedUsernames.has(normalized);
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

function connectTarget(value: string | undefined): { readonly name: string; readonly exchange: ExchangeName } | undefined {
  if (value === undefined) return undefined;
  const bybitPrefix = /^bybit:(.+)$/i.exec(value);
  if (bybitPrefix !== null) {
    const name = bybitPrefix[1]?.trim();
    return name === undefined || name.length === 0 ? undefined : { name, exchange: 'bybit' };
  }
  return { name: value, exchange: 'bybit' };
}
