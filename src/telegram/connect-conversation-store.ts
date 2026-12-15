export type ConnectConversationStep = 'api-key' | 'api-secret' | 'passphrase';

import type { ExchangeEnvironment, ExchangeName } from '../accounts/account-repository.js';

interface ConnectConversation {
  readonly name: string;
  readonly exchange: ExchangeName;
  readonly environment: ExchangeEnvironment;
  readonly apiKey?: string;
  readonly apiSecret?: string;
}

export type ConnectConversationResult =
  | { readonly step: 'api-key' | 'api-secret' }
  | { readonly step: 'passphrase' }
  | { readonly step: 'complete'; readonly name: string; readonly exchange: ExchangeName; readonly environment: ExchangeEnvironment; readonly apiKey: string; readonly apiSecret: string; readonly passphrase: string };

export class ConnectConversationStore {
  private readonly conversations = new Map<string, ConnectConversation>();

  public begin(
    telegramUserId: string,
    name: string,
    exchange: ExchangeName = 'bybit',
    environment: ExchangeEnvironment = 'mainnet'
  ): void {
    this.conversations.set(telegramUserId, { name, exchange, environment });
  }

  public has(telegramUserId: string): boolean {
    return this.conversations.has(telegramUserId);
  }

  public acceptCredential(telegramUserId: string, value: string): ConnectConversationResult | undefined {
    const conversation = this.conversations.get(telegramUserId);
    if (conversation === undefined) return undefined;
    const normalizedValue = normalizeCredential(value);

    if (conversation.apiKey === undefined) {
      this.conversations.set(telegramUserId, { ...conversation, apiKey: normalizedValue });
      return { step: 'api-secret' };
    }
    if (conversation.apiSecret === undefined) {
      this.conversations.set(telegramUserId, { ...conversation, apiSecret: normalizedValue });
      if (conversation.exchange === 'bybit') {
        return {
          step: 'complete',
          name: conversation.name,
          exchange: conversation.exchange,
          environment: conversation.environment,
          apiKey: conversation.apiKey!,
          apiSecret: normalizedValue,
          passphrase: ''
        };
      }
      return { step: 'passphrase' };
    }
    if (conversation.apiKey === undefined || conversation.apiSecret === undefined) return undefined;
    return {
      step: 'complete',
      name: conversation.name,
      exchange: conversation.exchange,
      environment: conversation.environment,
      apiKey: conversation.apiKey,
      apiSecret: conversation.apiSecret,
      passphrase: normalizedValue
    };
  }

  public clear(telegramUserId: string): void {
    this.conversations.delete(telegramUserId);
  }
}

function normalizeCredential(value: string): string {
  return value
    .trim()
    .replace(/^`|`$/g, '')
    .replace(/^(?:api\s*)?(?:key|secret)\s*[:=]\s*/i, '')
    .trim();
}
