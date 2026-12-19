import { randomUUID } from 'node:crypto';
import type {
  AccountExitPlan,
  AccountOrder,
  AccountOrderRepository,
  AccountExitPlanStatus
} from '../../orders/account-order-repository.js';
import type {
  BitgetCancelExitPlans,
  BitgetCancelledPlan,
  BitgetExitPlan,
  BitgetPlanOrderIdentifier,
  BitgetTradingClient
} from './bitget-client.js';

export interface ExitPlanNotification {
  readonly exchangeAccountId: string;
  readonly accountOrderId: string;
  readonly market: string;
  readonly direction: string;
  readonly kind: 'tp' | 'sl';
  readonly triggerPrice: string;
  readonly filledQuantity: string;
}

export type ExitPlanNotifier = (notification: ExitPlanNotification) => void;

export type BitgetExitPlanEventStatus =
  | 'live'
  | 'executing'
  | 'executed'
  | 'fail_execute'
  | 'cancelled';

export interface BitgetExitPlanEvent {
  readonly eventId: string;
  readonly clientOid: string;
  readonly orderId: string;
  readonly status: BitgetExitPlanEventStatus;
  readonly actualSize: string;
  /** Bybit's reason for a cancellation, when the exchange reports one. */
  readonly cancelType?: string;
}

/** Bybit cancels reduce-only orders on its own once their total exceeds a shrunken position. */
export const EXCHANGE_TRIMMED_CANCEL_TYPE = 'CancelByReduceOnly';

export interface TakeProfitRestoreOptions {
  /** Waits before each attempt; the first lets the bot cancel the closed trade's own TPs. */
  readonly delaysMs: readonly number[];
  readonly wait: (ms: number) => Promise<void>;
}

const defaultTakeProfitRestore: TakeProfitRestoreOptions = {
  delaysMs: [3_000, 10_000, 30_000],
  wait: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); })
};

export type TakeProfitRestoreResult = 'restored' | 'skipped';

interface ExactDecimal {
  readonly coefficient: bigint;
  readonly scale: number;
}

type AsyncOperation<T> = () => Promise<T>;

class KeyedSerialQueue {
  private readonly tails = new Map<string, Promise<void>>();

  public async run<T>(key: string, operation: AsyncOperation<T>): Promise<T> {
    const previous = this.tails.get(key);
    let releaseCurrent = noop;
    const current = new Promise<void>((resolve) => { releaseCurrent = resolve; });
    const tail = previous === undefined ? current : previous.then(() => current);
    this.tails.set(key, tail);
    if (previous !== undefined) await previous;
    try {
      return await operation();
    } finally {
      releaseCurrent();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}

export function parseBitgetExitPlanEvent(value: unknown): BitgetExitPlanEvent | undefined {
  if (!isRecord(value)) return undefined;
  const eventId = readNonEmptyString(value.eventId ?? value.uTime);
  const clientOid = readNonEmptyString(value.clientOid);
  const orderId = readNonEmptyString(value.orderId);
  const status = parseEventStatus(value.status);
  const actualSize = readQuantity(value.actualSize);
  if (
    eventId === undefined || clientOid === undefined || orderId === undefined
    || status === undefined || actualSize === undefined
  ) return undefined;
  const cancelType = readNonEmptyString(value.cancelType);
  return { eventId, clientOid, orderId, status, actualSize, ...(cancelType === undefined ? {} : { cancelType }) };
}

export class BitgetExitPlanReconciler {
  private readonly serialQueue = new KeyedSerialQueue();

  public constructor(
    private readonly orders: AccountOrderRepository,
    private readonly client: BitgetTradingClient,
    private readonly onExitPlanTriggered?: ExitPlanNotifier,
    private readonly takeProfitRestore: TakeProfitRestoreOptions = defaultTakeProfitRestore
  ) {}

  /**
   * Places a take-profit again, for its unfilled quantity, after the exchange cancelled
   * or shrank it although its trade is still open (its stop-loss is active).
   * Retries on the configured delays.
   */
  public async restoreTakeProfit(exchangeAccountId: string, clientOid: string): Promise<TakeProfitRestoreResult> {
    let lastError: unknown;
    for (const delay of this.takeProfitRestore.delaysMs) {
      await this.takeProfitRestore.wait(delay);
      const plan = await this.orders.findExitPlanByClientOid(clientOid);
      if (plan === undefined) return 'skipped';
      try {
        return await this.serialQueue.run(
          plan.accountOrderId,
          () => this.tryRestoreTakeProfit(exchangeAccountId, clientOid)
        );
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError ?? new Error('Take-profit restore has no attempts configured');
  }

  private async tryRestoreTakeProfit(exchangeAccountId: string, clientOid: string): Promise<TakeProfitRestoreResult> {
    const plan = await this.orders.findExitPlanByClientOid(clientOid);
    if (plan === undefined || plan.kind !== 'tp' || plan.tpIndex === undefined) return 'skipped';
    if (plan.status !== 'cancelled' && plan.status !== 'filled') return 'skipped';
    const order = await this.orders.findOrderById(plan.accountOrderId);
    if (order === undefined || order.exchangeAccountId !== exchangeAccountId || order.filledQuantity === undefined) return 'skipped';
    const plans = await this.orders.findExitPlansByAccountOrderId(order.id);
    // No active stop-loss: the trade has closed, so there is nothing left to take profit on.
    if (!plans.some(isActiveStopLoss)) return 'skipped';
    if (plans.some((other) => isActiveTakeProfit(other) && other.tpIndex === plan.tpIndex)) return 'skipped';
    const planned = parseDecimal(plan.plannedQuantity);
    const filled = parseDecimal(plan.filledQuantity);
    if (compareDecimals(filled, planned) >= 0) return 'skipped';
    const quantity = formatDecimal(subtractDecimals(planned, filled));

    const replacement = await this.orders.createExitPlan({
      accountOrderId: order.id,
      kind: 'tp',
      tpIndex: plan.tpIndex,
      clientOid: this.createTakeProfitClientOid(plan.tpIndex),
      triggerPrice: plan.triggerPrice,
      plannedQuantity: quantity
    });
    try {
      const result = await this.client.placeExitPlan({
        ...toBitgetMarket(order),
        planType: 'profit_plan',
        triggerPrice: plan.triggerPrice,
        triggerType: 'mark_price',
        executePrice: '0',
        holdSide: order.direction,
        size: quantity,
        clientOid: replacement.clientOid
      });
      await this.orders.markExitPlanPlaced(replacement.id, result.orderId);
    } catch (error) {
      await this.orders.markExitPlanFailed(replacement.id, safeErrorMessage(error));
      throw error;
    }
    console.log(`[Reconciler] Re-placed TP${plan.tpIndex + 1} ${quantity} @ ${plan.triggerPrice} for ${order.market} ${order.direction} order ${order.id.slice(0, 8)} after the exchange cancelled or shrank it`);
    return 'restored';
  }

  private scheduleTakeProfitRestore(exchangeAccountId: string, clientOid: string): void {
    void this.restoreTakeProfit(exchangeAccountId, clientOid).catch((error) => {
      console.error(`[Reconciler] Could not re-place take-profit ${clientOid}; the trade keeps only its stop-loss:`, error);
    });
  }

  private createTakeProfitClientOid(tpIndex: number): string {
    return `tp-${tpIndex}-r-${randomUUID().replace(/-/g, '').slice(0, 24)}`;
  }

  public async reconcile(exchangeAccountId: string, value: unknown): Promise<boolean> {
    const event = parseBitgetExitPlanEvent(value);
    if (event === undefined) return false;
    const plan = await this.orders.findExitPlanByClientOid(event.clientOid);
    if (plan === undefined) return false;
    const order = await this.orders.findOrderById(plan.accountOrderId);
    if (order === undefined || order.exchangeAccountId !== exchangeAccountId) return false;
    assertMatchingPlanOrderId(plan, event);
    return this.serialQueue.run(
      plan.accountOrderId,
      () => this.reconcileSerialized(exchangeAccountId, event)
    );
  }

  private async reconcileSerialized(
    exchangeAccountId: string,
    event: BitgetExitPlanEvent
  ): Promise<boolean> {
    const plan = await this.orders.findExitPlanByClientOid(event.clientOid);
    if (plan === undefined) return false;
    const order = await this.orders.findOrderById(plan.accountOrderId);
    if (order === undefined || order.exchangeAccountId !== exchangeAccountId) return false;
    assertMatchingPlanOrderId(plan, event);
    if (!canProcessEvent(plan, event)) return false;

    if (plan.kind === 'tp' && quantityIncreased(plan.filledQuantity, event.actualSize)) {
      await this.reconcileTakeProfit(plan.accountOrderId, plan.id, event.actualSize);
    } else if (plan.kind === 'sl' && event.status === 'executed') {
      await this.reconcileStopLoss(plan.accountOrderId);
    }

    const updated = await this.orders.updateExitPlanFromExchangeEvent({
      id: plan.id,
      planOrderId: event.orderId,
      lastEventId: event.eventId,
      filledQuantity: event.actualSize,
      status: toAccountExitPlanStatus(event.status)
    });

    if (updated && plan.kind === 'tp' && (
      (event.status === 'cancelled' && event.cancelType === EXCHANGE_TRIMMED_CANCEL_TYPE)
      // Bybit may instead shrink a reduce-only TP to fit the position, so it ends
      // filled for less than planned; the rest of the trade then has no TP.
      || (event.status === 'executed' && compareDecimals(parseDecimal(event.actualSize), parseDecimal(plan.plannedQuantity)) < 0)
    )) {
      this.scheduleTakeProfitRestore(exchangeAccountId, plan.clientOid);
    }

    if (updated && (event.status === 'executed') && this.onExitPlanTriggered !== undefined) {
      try {
        this.onExitPlanTriggered({
          exchangeAccountId,
          accountOrderId: plan.accountOrderId,
          market: order.market,
          direction: order.direction,
          kind: plan.kind,
          triggerPrice: plan.triggerPrice,
          filledQuantity: event.actualSize
        });
      } catch {
        // Notification must not break reconciliation.
      }
    }

    return updated;
  }

  private async reconcileTakeProfit(
    accountOrderId: string,
    sourcePlanId: string,
    incomingFilledQuantity: string
  ): Promise<void> {
    const order = await this.requireOrder(accountOrderId);
    const plans = await this.orders.findExitPlansByAccountOrderId(accountOrderId);
    const remainingQuantity = calculateRemainingQuantity(
      order,
      plans,
      sourcePlanId,
      incomingFilledQuantity
    );
    const activeStopLoss = plans.find(isActiveStopLoss);
    const triggerPrice = activeStopLoss?.triggerPrice ?? findMostRecentStopLossTriggerPrice(plans);

    if (activeStopLoss !== undefined) {
      await this.cancelPlans(order, [activeStopLoss], 'loss_plan');
    }
    if (remainingQuantity === '0') return;
    if (triggerPrice === undefined) throw new Error('Stop-loss trigger price is unavailable');
    await this.placeReplacementStopLoss(order, triggerPrice, remainingQuantity);
  }

  private async reconcileStopLoss(accountOrderId: string): Promise<void> {
    const order = await this.requireOrder(accountOrderId);
    const plans = await this.orders.findExitPlansByAccountOrderId(accountOrderId);
    const activeTakeProfits = plans.filter(isActiveTakeProfit);
    await this.cancelPlans(order, activeTakeProfits, 'profit_plan');
  }

  private async requireOrder(accountOrderId: string): Promise<AccountOrder> {
    const order = await this.orders.findOrderById(accountOrderId);
    if (order === undefined || order.filledQuantity === undefined) {
      throw new Error('Filled account order is unavailable for exit reconciliation');
    }
    return order;
  }

  private async cancelPlans(
    order: AccountOrder,
    plans: readonly AccountExitPlan[],
    planType: BitgetCancelExitPlans['planType']
  ): Promise<void> {
    const activePlans = plans.filter(isActivePlan);
    if (activePlans.length > 0) {
      try {
        const result = await this.client.cancelExitPlans({
          ...toBitgetMarket(order),
          planType,
          orderIdList: activePlans.map(toPlanOrderIdentifier)
        });
        for (const plan of activePlans) {
          const isSuccess = result.successList.some((cancelled) => cancellationMatchesPlan(cancelled, plan));
          const isFailed = result.failureList.some((failed) => cancellationMatchesPlan(failed, plan));
          const isAlreadyInactive = !isSuccess && !isFailed;
          const isInactiveFailure = isFailed && result.failureList.some((failed) =>
            cancellationMatchesPlan(failed, plan) && isAlreadyInactiveError(failed.errorCode ?? '', failed.errorMsg ?? '')
          );
          if (isSuccess || isAlreadyInactive || isInactiveFailure) {
            await this.orders.markExitPlanCancelled(plan.id);
          }
        }
        const allActivePlansResolved = activePlans.every((plan) => {
          const isSuccess = result.successList.some((cancelled) => cancellationMatchesPlan(cancelled, plan));
          const isFailed = result.failureList.some((failed) => cancellationMatchesPlan(failed, plan));
          const isAlreadyInactive = !isSuccess && !isFailed;
          const isInactiveFailure = isFailed && result.failureList.some((failed) =>
            cancellationMatchesPlan(failed, plan) && isAlreadyInactiveError(failed.errorCode ?? '', failed.errorMsg ?? '')
          );
          return isSuccess || isAlreadyInactive || isInactiveFailure;
        });
        if (!allActivePlansResolved) {
          throw new Error('Bitget plan cancellation failed');
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (
          msg.includes('order does not exist') ||
          msg.includes('not found') ||
          msg.includes('status is invalid') ||
          msg.includes('plan order status error') ||
          msg.includes('order status error')
        ) {
          console.warn('[Reconciler] ⚠️ Bitget plan cancellation failed because plans are already inactive:', msg);
          for (const plan of activePlans) {
            await this.orders.markExitPlanCancelled(plan.id);
          }
          return;
        }
        throw error;
      }
      return;
    }
    for (const plan of plans) await this.orders.markExitPlanCancelled(plan.id);
  }

  private async placeReplacementStopLoss(
    order: AccountOrder,
    triggerPrice: string,
    quantity: string
  ): Promise<void> {
    const replacement = await this.orders.createExitPlan({
      accountOrderId: order.id,
      kind: 'sl',
      clientOid: this.createStopLossClientOid(),
      triggerPrice,
      plannedQuantity: quantity
    });
    const request: BitgetExitPlan = {
      ...toBitgetMarket(order),
      planType: 'loss_plan',
      triggerPrice,
      triggerType: 'mark_price',
      executePrice: '0',
      holdSide: order.direction,
      size: quantity,
      clientOid: replacement.clientOid
    };
    try {
      const result = await this.client.placeExitPlan(request);
      await this.orders.markExitPlanPlaced(replacement.id, result.orderId);
    } catch (error) {
      await this.orders.markExitPlanFailed(replacement.id, safeErrorMessage(error));
      throw error;
    }
  }

  private createStopLossClientOid(): string {
    return `sl-${randomUUID().replace(/-/g, '').slice(0, 29)}`;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function noop(): void {}

function assertMatchingPlanOrderId(plan: AccountExitPlan, event: BitgetExitPlanEvent): void {
  if (plan.planOrderId !== undefined && plan.planOrderId !== event.orderId) {
    throw new Error('Bitget exit plan order ID does not match the stored order ID');
  }
}

function cancellationMatchesPlan(
  cancellation: BitgetCancelledPlan,
  plan: AccountExitPlan
): boolean {
  if (plan.planOrderId !== undefined && cancellation.orderId.length > 0) {
    return cancellation.orderId === plan.planOrderId;
  }
  return cancellation.clientOid.length > 0 && cancellation.clientOid === plan.clientOid;
}

function canProcessEvent(plan: AccountExitPlan, event: BitgetExitPlanEvent): boolean {
  if (plan.lastEventId === event.eventId) return false;
  if (plan.status === 'filled' || plan.status === 'cancelled') return false;
  return compareDecimals(parseDecimal(event.actualSize), parseDecimal(plan.filledQuantity)) >= 0;
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const result = String(value).trim();
  return result.length === 0 ? undefined : result;
}

function readQuantity(value: unknown): string | undefined {
  const quantity = readNonEmptyString(value);
  if (quantity === undefined || !/^\d+(?:\.\d+)?$/.test(quantity)) return undefined;
  return quantity;
}

function parseEventStatus(value: unknown): BitgetExitPlanEventStatus | undefined {
  if (value === 'live' || value === 'placed') return 'live';
  if (value === 'executing' || value === 'partially_filled') return 'executing';
  if (value === 'executed' || value === 'filled') return 'executed';
  if (value === 'fail_execute' || value === 'failed') return 'fail_execute';
  if (value === 'cancelled' || value === 'canceled') return 'cancelled';
  return undefined;
}

function toAccountExitPlanStatus(status: BitgetExitPlanEventStatus): Extract<
AccountExitPlanStatus,
'placed' | 'filled' | 'cancelled' | 'failed'
> {
  if (status === 'executed') return 'filled';
  if (status === 'fail_execute') return 'failed';
  if (status === 'cancelled') return 'cancelled';
  return 'placed';
}

function isActiveStopLoss(plan: AccountExitPlan): boolean {
  return plan.kind === 'sl' && isActivePlan(plan);
}

function isActiveTakeProfit(plan: AccountExitPlan): boolean {
  return plan.kind === 'tp' && isActivePlan(plan);
}

function isActivePlan(plan: AccountExitPlan): boolean {
  return plan.status === 'pending' || plan.status === 'placed';
}

function toPlanOrderIdentifier(plan: AccountExitPlan): BitgetPlanOrderIdentifier {
  return plan.planOrderId === undefined
    ? { clientOid: plan.clientOid }
    : { orderId: plan.planOrderId, clientOid: plan.clientOid };
}

function toBitgetMarket(order: AccountOrder): BitgetExitPlanMarket {
  return { symbol: order.market, productType: 'USDT-FUTURES', marginCoin: 'USDT' };
}

type BitgetExitPlanMarket = Pick<BitgetExitPlan, 'symbol' | 'productType' | 'marginCoin'>;

function calculateRemainingQuantity(
  order: AccountOrder,
  plans: readonly AccountExitPlan[],
  sourcePlanId: string,
  incomingFilledQuantity: string
): string {
  if (order.filledQuantity === undefined) {
    throw new Error('Filled account order is unavailable for exit reconciliation');
  }
  const entryQuantity = parseDecimal(order.filledQuantity);
  let takeProfitFilledQuantity = parseDecimal('0');
  for (const plan of plans) {
    if (plan.kind === 'tp') {
      takeProfitFilledQuantity = addDecimals(
        takeProfitFilledQuantity,
        parseDecimal(plan.id === sourcePlanId ? incomingFilledQuantity : plan.filledQuantity)
      );
    }
  }
  return formatDecimal(subtractDecimals(entryQuantity, takeProfitFilledQuantity));
}

function findMostRecentStopLossTriggerPrice(
  plans: readonly AccountExitPlan[]
): string | undefined {
  for (let index = plans.length - 1; index >= 0; index -= 1) {
    const plan = plans[index];
    if (plan?.kind === 'sl') return plan.triggerPrice;
  }
  return undefined;
}

function quantityIncreased(previous: string, current: string): boolean {
  return compareDecimals(parseDecimal(current), parseDecimal(previous)) > 0;
}

function parseDecimal(value: string): ExactDecimal {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (match === null) throw new Error('Exit plan quantity is invalid');
  return normalizeDecimal({
    coefficient: BigInt(`${match[1]}${match[2] ?? ''}`),
    scale: (match[2] ?? '').length
  });
}

function addDecimals(left: ExactDecimal, right: ExactDecimal): ExactDecimal {
  const scale = Math.max(left.scale, right.scale);
  return normalizeDecimal({
    coefficient: left.coefficient * powerOfTen(scale - left.scale)
      + right.coefficient * powerOfTen(scale - right.scale),
    scale
  });
}

function subtractDecimals(left: ExactDecimal, right: ExactDecimal): ExactDecimal {
  const scale = Math.max(left.scale, right.scale);
  const leftCoefficient = left.coefficient * powerOfTen(scale - left.scale);
  const rightCoefficient = right.coefficient * powerOfTen(scale - right.scale);
  if (rightCoefficient > leftCoefficient) {
    throw new Error('Take-profit fills exceed the entry filled quantity');
  }
  return normalizeDecimal({ coefficient: leftCoefficient - rightCoefficient, scale });
}

function compareDecimals(left: ExactDecimal, right: ExactDecimal): number {
  const scale = Math.max(left.scale, right.scale);
  const leftCoefficient = left.coefficient * powerOfTen(scale - left.scale);
  const rightCoefficient = right.coefficient * powerOfTen(scale - right.scale);
  return leftCoefficient < rightCoefficient ? -1 : leftCoefficient > rightCoefficient ? 1 : 0;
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
  if (decimal.scale === 0) return decimal.coefficient.toString();
  const digits = decimal.coefficient.toString().padStart(decimal.scale + 1, '0');
  return `${digits.slice(0, -decimal.scale)}.${digits.slice(-decimal.scale)}`;
}

function powerOfTen(exponent: number): bigint {
  return 10n ** BigInt(exponent);
}

function safeErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.includes('hedge mode')) return 'Bitget account must use hedge mode';
  return 'Bitget request failed';
}

function isAlreadyInactiveError(code: string, msg: string): boolean {
  const codeNum = Number(code);
  if ([30014, 30075, 38032, 40012].includes(codeNum)) return true;
  const lowerMsg = msg.toLowerCase();
  return lowerMsg.includes('not found') ||
         lowerMsg.includes('not exist') ||
         lowerMsg.includes('status is invalid') ||
         lowerMsg.includes('status error') ||
         lowerMsg.includes('already');
}
