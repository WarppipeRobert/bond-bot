import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import type { ExchangeAccount } from '../../accounts/account-repository.js';
import type { SignalEvent } from '../../domain/signal.js';
import type { AccountOrder, AccountOrderRepository } from '../../orders/account-order-repository.js';
import type { OrderExecutionResult } from '../../orders/order-execution-result.js';
import {
  BitgetRiskSizer,
  type BitgetRiskSizingRequest
} from '../../risk/bitget-risk-sizer.js';
import type {
  BitgetContractConfig,
  BitgetExitPlan,
  BitgetMarket,
  BitgetOrderDetail,
  BitgetTradingClient
} from './bitget-client.js';

export interface EntryReconciliationConfig {
  readonly maxAttempts: number;
  readonly pollIntervalMs: number;
}

export const defaultEntryReconciliationConfig: EntryReconciliationConfig = {
  maxAttempts: 10,
  pollIntervalMs: 500
};

type Sleep = (milliseconds: number) => Promise<void>;

interface TakeProfitTarget {
  readonly price: string;
  readonly percentage: string;
}

interface ExactDecimal {
  readonly coefficient: bigint;
  readonly scale: number;
}

interface SizePolicy {
  readonly step: ExactDecimal;
  readonly volumePlace: number;
  readonly pricePlace: number;
}

interface OpenSignal {
  readonly market: BitgetMarket;
  readonly direction: 'long' | 'short';
  readonly side: 'buy' | 'sell';
  readonly requestedQuantity?: string;
  readonly riskSizing?: Omit<BitgetRiskSizingRequest, 'market' | 'direction'>;
  readonly stopLoss: string;
  readonly takeProfits: readonly TakeProfitTarget[];
}

export type ContractConfigFetcher = (
  market: BitgetMarket,
  client: BitgetTradingClient
) => Promise<BitgetContractConfig>;

export class BitgetOrderExecutor {
  private readonly reconciliation: EntryReconciliationConfig;

  public constructor(
    private readonly orders: AccountOrderRepository,
    private readonly client: BitgetTradingClient,
    reconciliation: EntryReconciliationConfig = defaultEntryReconciliationConfig,
    private readonly sleep: Sleep = (ms) => wait(ms),
    private readonly riskSizer: Pick<BitgetRiskSizer, 'size'> = new BitgetRiskSizer(client),
    private readonly getContractConfig: ContractConfigFetcher = (market, client) => client.getContractConfig(market)
  ) {
    this.reconciliation = validateReconciliationConfig(reconciliation);
  }

  public async execute(account: Pick<ExchangeAccount, 'id'>, signal: SignalEvent): Promise<OrderExecutionResult | undefined> {
    const openSignal = parseOpenSignal(signal);
    if (openSignal === undefined) return;

    const sizePolicy = createSizePolicy(await this.getContractConfig(openSignal.market, this.client));
    const requestedQuantity = openSignal.requestedQuantity === undefined
      ? await this.riskSizer.size({
        market: openSignal.market,
        direction: openSignal.direction,
        ...requireRiskSizing(openSignal)
      })
      : quantizeSize(openSignal.requestedQuantity, sizePolicy, 'Signal quantity');
    // Reject before opening anything: a take-profit too small to place must not
    // leave a position behind. (A partial fill is re-checked after the entry.)
    takeProfitQuantities(openSignal, requestedQuantity, sizePolicy);
    await this.assertStopLossCapacity(openSignal.market);

    const order = await this.orders.createOrder({
      exchangeAccountId: account.id,
      signalId: signal.id,
      clientOid: this.createClientOid(account.id, 'entry'),
      market: openSignal.market.symbol,
      direction: openSignal.direction,
      requestedQuantity
    });

    let entryOrderId: string;
    try {
      const entry = await this.client.placeMarketEntry({
        ...openSignal.market,
        marginMode: 'crossed',
        size: requestedQuantity,
        side: openSignal.side,
        tradeSide: 'open',
        orderType: 'market',
        clientOid: order.clientOid
      });
      entryOrderId = entry.orderId;
    } catch (error) {
      await this.orders.markOrderFailed(order.id, 'Bitget request failed');
      throw error;
    }
    await this.orders.markOrderAccepted(order.id, entryOrderId);

    let detail: BitgetOrderDetail;
    let filledQuantity: string;
    try {
      detail = await this.reconcileEntry(openSignal.market, entryOrderId);
      if (detail.state === 'canceled') throw new Error('Bitget entry was canceled');
      filledQuantity = quantizeSize(detail.baseVolume, sizePolicy, 'Bitget entry fill quantity');
      await this.orders.markOrderPlaced(order.id, entryOrderId, filledQuantity);
    } catch (error) {
      await this.orders.markOrderFailed(order.id, 'Bitget request failed');
      throw error;
    }
    await this.placeExitPlans(account.id, order, openSignal, filledQuantity, sizePolicy);
    return { filledQuantity };
  }

  private async assertStopLossCapacity(market: BitgetMarket): Promise<void> {
    if (this.client.getStopOrderCapacity === undefined) return;
    const { used, limit } = await this.client.getStopOrderCapacity(market);
    if (used >= limit) {
      throw new Error(
        `Signal skipped: ${market.symbol} already has ${used}/${limit} open stop-loss orders, the exchange limit. ` +
        'No new position is opened until one closes.'
      );
    }
  }

  private async closeUnprotectedEntry(openSignal: OpenSignal, filledQuantity: string, cause: unknown): Promise<never> {
    const reason = cause instanceof Error ? cause.message : String(cause);
    try {
      await this.client.closePosition!(openSignal.market, openSignal.direction, filledQuantity);
    } catch (closeError) {
      const closeReason = closeError instanceof Error ? closeError.message : String(closeError);
      throw new Error(
        `Stop-loss could not be placed (${reason}) and closing the ${filledQuantity} ${openSignal.market.symbol} entry also failed ` +
        `(${closeReason}). The position is UNPROTECTED: close it manually.`
      );
    }
    throw new Error(`Stop-loss could not be placed (${reason}), so the ${filledQuantity} ${openSignal.market.symbol} entry was closed at market.`);
  }

  private async reconcileEntry(market: BitgetMarket, entryOrderId: string): Promise<BitgetOrderDetail> {
    for (let attempt = 1; attempt <= this.reconciliation.maxAttempts; attempt += 1) {
      try {
        const detail = await this.client.getOrderDetail(market, entryOrderId);
        if (detail.state === 'filled' || detail.state === 'canceled') return detail;
      } catch {
        // A detail read may fail transiently after Bitget has accepted the entry.
      }
      if (attempt < this.reconciliation.maxAttempts) {
        await this.sleep(this.reconciliation.pollIntervalMs);
      }
    }
    throw new Error(`Bitget entry reconciliation failed after ${this.reconciliation.maxAttempts} attempts`);
  }

  private async placeExitPlans(
    accountId: string,
    order: AccountOrder,
    openSignal: OpenSignal,
    filledQuantity: string,
    sizePolicy: SizePolicy
  ): Promise<void> {
    // The stop-loss goes first and never depends on the take-profits: a position
    // is open now, so it must be protected even if a take-profit cannot be sized.
    let firstError: unknown;
    try {
      await this.placeExitPlan(accountId, order, openSignal, {
        kind: 'sl',
        triggerPrice: quantizeTriggerPrice(openSignal.stopLoss, sizePolicy.pricePlace, openSignal.direction, 'sl'),
        plannedQuantity: filledQuantity
      });
    } catch (error) {
      if (this.client.closePosition === undefined) {
        firstError = error;
      } else {
        // Never leave a position without a stop-loss: undo the entry instead.
        await this.closeUnprotectedEntry(openSignal, filledQuantity, error);
      }
    }

    let quantities: readonly string[] = [];
    try {
      quantities = takeProfitQuantities(openSignal, filledQuantity, sizePolicy);
    } catch (error) {
      firstError ??= error;
    }
    for (const [index, quantity] of quantities.entries()) {
      try {
        const target = openSignal.takeProfits[index]!;
        await this.placeExitPlan(accountId, order, openSignal, {
          kind: 'tp',
          tpIndex: index,
          triggerPrice: quantizeTriggerPrice(target.price, sizePolicy.pricePlace, openSignal.direction, 'tp'),
          plannedQuantity: quantity
        });
      } catch (error) {
        firstError ??= error;
      }
    }
    if (firstError !== undefined) throw firstError;
  }

  private async placeExitPlan(
    accountId: string,
    order: AccountOrder,
    openSignal: OpenSignal,
    plan: { readonly kind: 'tp' | 'sl'; readonly tpIndex?: number; readonly triggerPrice: string; readonly plannedQuantity: string }
  ): Promise<void> {
    const exitPlan = await this.orders.createExitPlan({
      accountOrderId: order.id,
      kind: plan.kind,
      tpIndex: plan.tpIndex,
      clientOid: this.createClientOid(accountId, plan.kind === 'tp' ? `tp-${plan.tpIndex}` : 'sl'),
      triggerPrice: plan.triggerPrice,
      plannedQuantity: plan.plannedQuantity
    });

    const request: BitgetExitPlan = {
      ...openSignal.market,
      planType: plan.kind === 'tp' ? 'profit_plan' : 'loss_plan',
      triggerPrice: plan.triggerPrice,
      triggerType: 'mark_price',
      executePrice: '0',
      holdSide: openSignal.direction,
      size: plan.plannedQuantity,
      clientOid: exitPlan.clientOid
    };

    try {
      const markPrice = await this.client.getMarkPrice(openSignal.market);
      assertExitTriggerPrice(plan.kind, openSignal.direction, plan.triggerPrice, markPrice);
      const result = await this.client.placeExitPlan(request);
      await this.orders.markExitPlanPlaced(exitPlan.id, result.orderId);
    } catch (error) {
      await this.orders.markExitPlanFailed(exitPlan.id, 'Bitget request failed');
      throw error;
    }
  }

  private createClientOid(accountId: string, kind: string): string {
    const accountToken = accountId.length <= 9 && /^[0-9A-Za-z_:#\-+\s]+$/.test(accountId)
      ? accountId
      : createHash('sha256').update(accountId).digest('hex').slice(0, 9);
    const prefix = `${accountToken}-${kind}-`;
    return `${prefix}${randomUUID().replace(/-/g, '').slice(0, 32 - prefix.length)}`;
  }
}

function parseOpenSignal(signal: SignalEvent): OpenSignal | undefined {
  const p = signal.payload;
  if (p.position !== 'open') return undefined;
  if (p.orderType !== 'market') throw new Error('Only market open signals are supported');
  if (p.direction !== 'buy' && p.direction !== 'sell') throw new Error('Signal direction must be buy or sell');

  const rawMarket = typeof p.market === 'string' ? p.market : '';
  if (!rawMarket.toUpperCase().includes('USDT')) {
    throw new Error('Signal market must be a valid USDT pair');
  }

  const market = rawMarket.replace(/\.P$/i, '');
  const requestedQuantity = p.quantity !== undefined ? requirePositiveDecimal(p.quantity, 'Signal quantity') : undefined;
  const stopLoss = requirePositiveDecimal(p.stopLoss, 'Signal stop loss');
  const takeProfits = parseTakeProfits(p.takeProfit);

  const riskSizing = requestedQuantity === undefined
    ? {
      riskPercent: requirePositiveDecimal(p.riskPercent, 'Signal riskPercent'),
      entryPrice: requirePositiveDecimal(p.entryPrice, 'Signal entryPrice'),
      stopLoss
    }
    : undefined;

  return {
    market: { symbol: market, productType: 'USDT-FUTURES', marginCoin: 'USDT' },
    direction: p.direction === 'buy' ? 'long' : 'short',
    side: p.direction,
    requestedQuantity,
    riskSizing,
    stopLoss,
    takeProfits
  };
}

function takeProfitQuantities(openSignal: OpenSignal, quantity: string, policy: SizePolicy): readonly string[] {
  const quantities = openSignal.takeProfits.map((target) => allocatePercentage(quantity, target.percentage, policy));
  // Rounding each level down leaves a step or two unallocated. When the levels close the
  // whole position, the last one takes that remainder, so no stub is left behind.
  const totalPercentage = openSignal.takeProfits.reduce(
    (sum, target) => addDecimals(sum, parsePositiveDecimal(target.percentage, 'Take-profit percentage')),
    { coefficient: 0n, scale: 0 } as ExactDecimal
  );
  if (quantities.length > 1 && compareDecimals(totalPercentage, { coefficient: 100n, scale: 0 }) === 0) {
    const allocatedBeforeLast = quantities.slice(0, -1).reduce(
      (sum, allocated) => addDecimals(sum, parseNonNegativeDecimal(allocated, 'Take-profit quantity')),
      { coefficient: 0n, scale: 0 } as ExactDecimal
    );
    quantities[quantities.length - 1] = formatDecimal(subtractDecimals(
      parsePositiveDecimal(quantity, 'Entry fill quantity'),
      allocatedBeforeLast
    ));
  }
  quantities.forEach((allocated, index) => {
    if (allocated === '0') throw new Error(`Take-profit quantity ${index} is below the contract size multiplier`);
  });
  return quantities;
}

function subtractDecimals(left: ExactDecimal, right: ExactDecimal): ExactDecimal {
  const scale = Math.max(left.scale, right.scale);
  const coefficient = left.coefficient * powerOfTen(scale - left.scale) - right.coefficient * powerOfTen(scale - right.scale);
  if (coefficient < 0n) throw new Error('Take-profit quantities exceed the entry quantity');
  return normalizeDecimal({ coefficient, scale });
}

function requireRiskSizing(openSignal: OpenSignal): Omit<BitgetRiskSizingRequest, 'market' | 'direction'> {
  if (openSignal.riskSizing === undefined) throw new Error('Signal quantity or riskPercent is required');
  return openSignal.riskSizing;
}

function parseTakeProfits(value: unknown): readonly TakeProfitTarget[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error('Signal takeProfit must contain at least one target');
  const targets = value.map((target, index) => {
    if (typeof target !== 'object' || target === null) throw new Error(`Invalid takeProfit target ${index}`);
    const record = target as Record<string, unknown>;
    const percentage = requirePositiveDecimal(record.size, `Invalid takeProfit percentage ${index}`);
    return { price: requirePositiveDecimal(record.price, `takeProfit price ${index}`), percentage };
  });
  const total = targets.reduce(
    (sum, target) => addDecimals(sum, parsePositiveDecimal(target.percentage, 'Take-profit percentage')),
    { coefficient: 0n, scale: 0 } as ExactDecimal
  );
  if (compareDecimals(total, { coefficient: 100n, scale: 0 }) > 0) {
    throw new Error('Take-profit percentages cannot exceed 100 percent');
  }
  return targets;
}

function requirePositiveDecimal(value: unknown, name: string): string {
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new Error(`${name} must be a positive number`);
  }
  return formatDecimal(parsePositiveDecimal(String(value), name));
}

function createSizePolicy(config: BitgetContractConfig): SizePolicy {
  if (!Number.isInteger(config.volumePlace) || config.volumePlace < 0 || config.volumePlace > 100) {
    throw new Error('Bitget contract size precision is invalid');
  }
  const step = parsePositiveDecimal(config.sizeMultiplier, 'Bitget contract size multiplier');
  if (step.scale > config.volumePlace) {
    throw new Error('Bitget contract size multiplier exceeds size precision');
  }
  if (!Number.isInteger(config.pricePlace) || config.pricePlace < 0 || config.pricePlace > 100) {
    throw new Error('Bitget contract price precision is invalid');
  }
  return { step, volumePlace: config.volumePlace, pricePlace: config.pricePlace };
}

function quantizeTriggerPrice(
  value: string,
  pricePlace: number,
  direction: 'long' | 'short',
  kind: 'tp' | 'sl'
): string {
  const decimal = parsePositiveDecimal(value, 'Exit trigger price');
  const factor = powerOfTen(pricePlace);
  const scaled = decimal.coefficient * factor;
  const divisor = powerOfTen(decimal.scale);
  const roundUp = (direction === 'long' && kind === 'tp') || (direction === 'short' && kind === 'sl');
  const quantized = roundUp ? (scaled + divisor - 1n) / divisor : scaled / divisor;
  if (quantized === 0n) throw new Error('Exit trigger price is below the contract price precision');
  return formatDecimal(normalizeDecimal({ coefficient: quantized, scale: pricePlace }));
}

function assertExitTriggerPrice(
  kind: 'tp' | 'sl',
  direction: 'long' | 'short',
  triggerPrice: string,
  markPrice: string
): void {
  const trigger = parsePositiveDecimal(triggerPrice, 'Exit trigger price');
  const mark = parsePositiveDecimal(markPrice, 'Bitget mark price');
  const mustBeAboveMark = (direction === 'long' && kind === 'tp') || (direction === 'short' && kind === 'sl');
  const comparison = compareDecimals(trigger, mark);
  if ((mustBeAboveMark && comparison <= 0) || (!mustBeAboveMark && comparison >= 0)) {
    const relation = mustBeAboveMark ? 'above' : 'below';
    throw new Error(`${kind === 'tp' ? 'Take-profit' : 'Stop-loss'} trigger price must be ${relation} the current mark price`);
  }
}

function quantizeSize(value: string, policy: SizePolicy, name: string): string {
  const decimal = parsePositiveDecimal(value, name);
  const commonScale = Math.max(decimal.scale, policy.step.scale);
  const valueAtScale = decimal.coefficient * powerOfTen(commonScale - decimal.scale);
  const stepAtScale = policy.step.coefficient * powerOfTen(commonScale - policy.step.scale);
  const multiples = valueAtScale / stepAtScale;
  if (multiples === 0n) throw new Error(`${name} is below the contract size multiplier`);
  return formatDecimal(normalizeDecimal({ coefficient: multiples * policy.step.coefficient, scale: policy.step.scale }));
}

function allocatePercentage(filledQuantity: string, percentage: string, policy: SizePolicy): string {
  const filled = parsePositiveDecimal(filledQuantity, 'Bitget entry fill quantity');
  const percent = parsePositiveDecimal(percentage, 'Take-profit percentage');
  const numerator = filled.coefficient * percent.coefficient * powerOfTen(policy.step.scale);
  const denominator = powerOfTen(filled.scale) * powerOfTen(percent.scale) * 100n * policy.step.coefficient;
  const multiples = numerator / denominator;
  return formatDecimal(normalizeDecimal({ coefficient: multiples * policy.step.coefficient, scale: policy.step.scale }));
}

function addDecimals(left: ExactDecimal, right: ExactDecimal): ExactDecimal {
  const scale = Math.max(left.scale, right.scale);
  return normalizeDecimal({
    coefficient: left.coefficient * powerOfTen(scale - left.scale)
      + right.coefficient * powerOfTen(scale - right.scale),
    scale
  });
}

function compareDecimals(left: ExactDecimal, right: ExactDecimal): number {
  const scale = Math.max(left.scale, right.scale);
  const leftCoefficient = left.coefficient * powerOfTen(scale - left.scale);
  const rightCoefficient = right.coefficient * powerOfTen(scale - right.scale);
  return leftCoefficient < rightCoefficient ? -1 : leftCoefficient > rightCoefficient ? 1 : 0;
}

function parsePositiveDecimal(value: string, name: string): ExactDecimal {
  const decimal = parseNonNegativeDecimal(value, name);
  if (decimal.coefficient === 0n) throw new Error(`${name} must be a positive number`);
  return decimal;
}

function parseNonNegativeDecimal(value: string, name: string): ExactDecimal {
  const match = /^\+?(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(value.trim());
  if (match === null) throw new Error(`${name} must be a positive number`);
  const fraction = match[2] ?? '';
  const exponent = Number(match[3] ?? '0');
  if (!Number.isInteger(exponent) || Math.abs(exponent) > 100 || fraction.length > 100) {
    throw new Error(`${name} must be a positive number`);
  }
  let coefficient = BigInt(`${match[1]}${fraction}`);
  let scale = fraction.length - exponent;
  if (scale < 0) {
    coefficient *= powerOfTen(-scale);
    scale = 0;
  }
  return normalizeDecimal({ coefficient, scale });
}

function normalizeDecimal(decimal: ExactDecimal): ExactDecimal {
  let { coefficient, scale } = decimal;
  while (scale > 0 && coefficient % 10n === 0n) {
    coefficient /= 10n;
    scale -= 1;
  }
  return { coefficient, scale };
}

function formatDecimal(decimal: ExactDecimal): string {
  const normalized = normalizeDecimal(decimal);
  if (normalized.scale === 0) return normalized.coefficient.toString();
  const digits = normalized.coefficient.toString().padStart(normalized.scale + 1, '0');
  return `${digits.slice(0, -normalized.scale)}.${digits.slice(-normalized.scale)}`;
}

function powerOfTen(exponent: number): bigint {
  return 10n ** BigInt(exponent);
}

function validateReconciliationConfig(config: EntryReconciliationConfig): EntryReconciliationConfig {
  const maxAttempts = Number.isInteger(config.maxAttempts) && config.maxAttempts > 0 ? config.maxAttempts : 10;
  const pollIntervalMs = Number.isFinite(config.pollIntervalMs) && config.pollIntervalMs >= 0 ? config.pollIntervalMs : 500;
  return { maxAttempts, pollIntervalMs };
}
