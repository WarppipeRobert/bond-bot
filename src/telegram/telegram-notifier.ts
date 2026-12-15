import type { ExchangeAccount } from '../accounts/account-repository.js';
import type { SignalEvent } from '../domain/signal.js';
import type { AccountSignalNotifier } from '../dispatch/account-signal-dispatcher.js';
import type { OrderExecutionResult } from '../orders/order-execution-result.js';

export type TelegramMessageSender = (chatId: string, text: string) => Promise<void>;

export class TelegramNotifier implements AccountSignalNotifier {
  public constructor(private readonly sendMessage: TelegramMessageSender) {}

  public async notifySuccess(account: ExchangeAccount, signal: SignalEvent, result: OrderExecutionResult): Promise<void> {
    const text = successMessage(account, signal, result);
    console.log(`[Telegram Notifier] Sending success message to user ${account.telegramUserId}:`, text);
    await this.sendMessage(account.telegramUserId, text);
  }

  public async notifyFailure(account: ExchangeAccount, signal: SignalEvent, error: unknown): Promise<void> {
    const text = failureMessage(account, signal, error);
    console.log(`[Telegram Notifier] Sending failure message to user ${account.telegramUserId}:`, text);
    await this.sendMessage(account.telegramUserId, text);
  }

  public async notifySignalReceived(account: ExchangeAccount, signal: SignalEvent): Promise<void> {
    const text = signalReceivedMessage(account, signal);
    console.log(`[Telegram Notifier] Sending signal received message to user ${account.telegramUserId}:`, text);
    await this.sendMessage(account.telegramUserId, text);
  }

  public async notifyUnassignedSignal(chatId: string, signal: SignalEvent): Promise<void> {
    const text = unassignedSignalMessage(signal);
    console.log(`[Telegram Notifier] Sending unassigned signal message to user ${chatId}:`, text);
    await this.sendMessage(chatId, text);
  }
}

function unassignedSignalMessage(signal: SignalEvent): string {
  const p = signal.payload as Record<string, any>;
  const rawDir = p.direction ?? p.action;
  const directionLabel = rawDir === 'buy' ? 'Long' : rawDir === 'sell' ? 'Short' : String(rawDir ?? '');
  const positionLabel = p.position === 'open' ? 'Open' : p.position === 'close' ? 'Close' : p.position ? String(p.position) : '';
  const actionText = positionLabel ? `${positionLabel} ${directionLabel}`.trim() : directionLabel;

  const lines = [
    '📩 *Signal Received (Monitor Mode)*',
    `• Market: \`${p.market ?? ''}\``,
    `• Action: *${actionText}*`
  ];

  if (p.quantity !== undefined) {
    lines.push(`• Quantity: \`${p.quantity}\``);
  } else if (p.riskPercent !== undefined) {
    lines.push(`• Risk Percent: \`${p.riskPercent}%\``);
  }

  if (p.entryPrice !== undefined) {
    lines.push(`• Entry Price: \`${p.entryPrice}\``);
  }

  if (p.stopLoss !== undefined) {
    lines.push(`• Stop Loss: \`${p.stopLoss}\``);
  }

  if (Array.isArray(p.takeProfit) && p.takeProfit.length > 0) {
    const tpLines = p.takeProfit.map((tp: any, index: number) => {
      return `  - TP${index + 1}: \`${tp.price}\` (${tp.size}%)`;
    });
    lines.push(`• Take Profit:\n${tpLines.join('\n')}`);
  }

  if (p.strategy !== undefined) {
    lines.push(`• Strategy: \`${p.strategy}\``);
  }

  lines.push('');
  lines.push('ℹ️ *Note: No active exchange accounts connected for automated trading.*');

  return lines.join('\n');
}

function signalReceivedMessage(account: ExchangeAccount, signal: SignalEvent): string {
  const p = signal.payload as Record<string, any>;
  const rawDir = p.direction ?? p.action;
  const directionLabel = rawDir === 'buy' ? 'Long' : rawDir === 'sell' ? 'Short' : String(rawDir ?? '');
  const positionLabel = p.position === 'open' ? 'Open' : p.position === 'close' ? 'Close' : p.position ? String(p.position) : '';
  const actionText = positionLabel ? `${positionLabel} ${directionLabel}`.trim() : directionLabel;

  const lines = [
    `📩 *Signal Received for ${safeAccountName(account.name, account.environment)}*`,
    `• Market: \`${p.market ?? ''}\``,
    `• Action: *${actionText}*`
  ];

  if (p.quantity !== undefined) {
    lines.push(`• Quantity: \`${p.quantity}\``);
  } else if (p.riskPercent !== undefined) {
    lines.push(`• Risk Percent: \`${p.riskPercent}%\``);
  }

  if (p.entryPrice !== undefined) {
    lines.push(`• Entry Price: \`${p.entryPrice}\``);
  }

  if (p.stopLoss !== undefined) {
    lines.push(`• Stop Loss: \`${p.stopLoss}\``);
  }

  if (Array.isArray(p.takeProfit) && p.takeProfit.length > 0) {
    const tpLines = p.takeProfit.map((tp: any, index: number) => {
      return `  - TP${index + 1}: \`${tp.price}\` (${tp.size}%)`;
    });
    lines.push(`• Take Profit:\n${tpLines.join('\n')}`);
  }

  if (p.strategy !== undefined) {
    lines.push(`• Strategy: \`${p.strategy}\``);
  }

  return lines.join('\n');
}

function successMessage(account: ExchangeAccount, signal: SignalEvent, result: OrderExecutionResult): string {
  const details = signalDetails(signal);
  return [
    `Order placed for ${safeAccountName(account.name, account.environment)}.`,
    `Market: ${details.market}`,
    `Direction: ${details.direction}`,
    `Quantity: ${safeDecimal(result.filledQuantity)}`,
    `TP/SL: ${details.exitSummary}`
  ].join('\n');
}

function failureMessage(account: ExchangeAccount, signal: SignalEvent, error: unknown): string {
  const details = signalDetails(signal);
  const rawReason = error instanceof Error ? error.message : String(error);
  // Sanitize message to prevent leaking secrets/JSON
  const isSensitive = rawReason.includes('{') || rawReason.includes('apiKey') || rawReason.includes('ACCESS-KEY') || rawReason.includes('signature');
  const reason = isSensitive ? 'Request failed (please verify API permissions/keys)' : rawReason;

  return [
    `Order for ${safeAccountName(account.name, account.environment)} could not be completed.`,
    `Market: ${details.market}`,
    `Reason: ${reason}`,
    'Please check the account configuration and try again.'
  ].join('\n');
}

function signalDetails(signal: SignalEvent): {
  readonly market: string;
  readonly direction: string;
  readonly quantity: string;
  readonly exitSummary: string;
} {
  const payload = signal.payload;
  const direction = payload.direction === 'buy' ? 'long' : payload.direction === 'sell' ? 'short' : 'unknown';
  return {
    market: safeIdentifier(payload.market),
    direction,
    quantity: safeDecimal(payload.quantity),
    exitSummary: exitSummary(payload)
  };
}

function exitSummary(payload: SignalEvent['payload']): string {
  const stopLoss = safeDecimal(payload.stopLoss);
  const targets = Array.isArray(payload.takeProfit)
    ? payload.takeProfit.map((target) => {
      if (typeof target !== 'object' || target === null) return undefined;
      const values = target as Record<string, unknown>;
      return `${safeDecimal(values.price)} (${safeDecimal(values.size)}%)`;
    }).filter((target): target is string => target !== undefined)
    : [];
  const takeProfitSummary = targets.length === 0 ? 'none' : targets.join(', ');
  return `TP ${takeProfitSummary}; SL ${stopLoss}`;
}

function safeAccountName(value: string, environment?: string): string {
  const name = /^[A-Za-z0-9 _.-]{1,64}$/.test(value) ? value : 'account';
  // Flag practice accounts so nobody mistakes their fills for real trades.
  return environment === 'demo' || environment === 'testnet' ? `${name} [${environment.toUpperCase()}]` : name;
}

function safeIdentifier(value: unknown): string {
  return typeof value === 'string' && /^[A-Za-z0-9._-]{1,40}$/.test(value) ? value : 'unknown';
}

function safeDecimal(value: unknown): string {
  const decimal = typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  return /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(decimal) ? decimal : 'unknown';
}
