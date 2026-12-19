import { describe, expect, it, vi } from 'vitest';
import type {
  BitgetCancelExitPlans,
  BitgetCancelExitPlansResult,
  BitgetContractConfig,
  BitgetExitPlan,
  BitgetMarket,
  BitgetMarketEntry,
  BitgetOrderDetail,
  BitgetTradingClient
} from '../src/exchanges/bitget/bitget-client.js';
import {
  BitgetExitPlanReconciler,
  parseBitgetExitPlanEvent
} from '../src/exchanges/bitget/bitget-exit-plan-reconciler.js';
import type {
  AccountExitPlan,
  AccountOrder,
  AccountOrderRepository,
  CreateAccountExitPlan,
  CreateAccountOrder,
  UpdateAccountExitPlanFromExchangeEvent
} from '../src/orders/account-order-repository.js';

class FakeOrderRepository implements AccountOrderRepository {
  readonly orders: AccountOrder[] = [accountOrder()];
  readonly exitPlans: AccountExitPlan[] = [];
  updateAttempts = 0;

  public async createOrder(order: CreateAccountOrder): Promise<AccountOrder> {
    const created = { id: `order-${this.orders.length + 1}`, ...order, status: 'pending' as const };
    this.orders.push(created);
    return created;
  }

  public async markOrderAccepted(): Promise<void> {}
  public async markOrderPlaced(): Promise<void> {}
  public async markOrderFailed(): Promise<void> {}

  public async createExitPlan(plan: CreateAccountExitPlan): Promise<AccountExitPlan> {
    const created: AccountExitPlan = {
      id: `created-${this.exitPlans.length + 1}`,
      ...plan,
      filledQuantity: '0',
      status: 'pending'
    };
    this.exitPlans.push(created);
    return created;
  }

  public async markExitPlanPlaced(id: string, planOrderId: string): Promise<void> {
    Object.assign(this.requirePlan(id), { planOrderId, status: 'placed' });
  }

  public async markExitPlanFailed(id: string, errorMessage: string): Promise<void> {
    Object.assign(this.requirePlan(id), { errorMessage, status: 'failed' });
  }

  public async markExitPlanCancelled(id: string): Promise<void> {
    Object.assign(this.requirePlan(id), { status: 'cancelled' });
  }

  public async findOrderById(id: string): Promise<AccountOrder | undefined> {
    return this.orders.find((order) => order.id === id);
  }

  public async findExitPlanByClientOid(clientOid: string): Promise<AccountExitPlan | undefined> {
    return this.exitPlans.find((plan) => plan.clientOid === clientOid);
  }

  public async findExitPlansByAccountOrderId(accountOrderId: string): Promise<readonly AccountExitPlan[]> {
    return this.exitPlans.filter((plan) => plan.accountOrderId === accountOrderId);
  }

  public async updateExitPlanFromExchangeEvent(
    update: UpdateAccountExitPlanFromExchangeEvent
  ): Promise<boolean> {
    this.updateAttempts += 1;
    const plan = this.requirePlan(update.id);
    if (plan.planOrderId !== undefined && plan.planOrderId !== update.planOrderId) return false;
    if (plan.status === 'filled' || plan.status === 'cancelled') return false;
    if (plan.lastEventId === update.lastEventId) return false;
    if (Number(update.filledQuantity) < Number(plan.filledQuantity)) return false;
    Object.assign(plan, {
      planOrderId: plan.planOrderId ?? update.planOrderId,
      lastEventId: update.lastEventId,
      filledQuantity: update.filledQuantity,
      status: update.status
    });
    return true;
  }

  private requirePlan(id: string): AccountExitPlan {
    const plan = this.exitPlans.find((candidate) => candidate.id === id);
    if (plan === undefined) throw new Error(`Missing plan ${id}`);
    return plan;
  }
}

class FakeBitgetClient implements BitgetTradingClient {
  readonly cancellations: BitgetCancelExitPlans[] = [];
  readonly placements: BitgetExitPlan[] = [];
  readonly cancellationResults: BitgetCancelExitPlansResult[] = [];
  cancellationFailuresRemaining = 0;
  placementFailuresRemaining = 0;
  delayCancellations = false;
  cancellationsInFlight = 0;
  maxCancellationsInFlight = 0;

  public async assertHedgeMode(): Promise<void> {}
  public async getAvailableBalance(): Promise<string> { return '0'; }
  public async getMaximumOpenableQuantity(): Promise<string> { return '0'; }
  public async getContractConfig(): Promise<BitgetContractConfig> {
    return { sizeMultiplier: '0.001', volumePlace: 3, pricePlace: 2 };
  }

  public async getMarkPrice(): Promise<string> { return '2000'; }
  public async placeMarketEntry(_order: BitgetMarketEntry): Promise<{ readonly orderId: string }> {
    return { orderId: 'entry' };
  }
  public async getOrderDetail(_market: BitgetMarket, _orderId: string): Promise<BitgetOrderDetail> {
    return { state: 'filled', baseVolume: '0' };
  }
  public async placeExitPlan(plan: BitgetExitPlan): Promise<{ readonly orderId: string }> {
    this.placements.push(plan);
    if (this.placementFailuresRemaining > 0) {
      this.placementFailuresRemaining -= 1;
      throw new Error('replacement rejected');
    }
    return { orderId: `replacement-${this.placements.length}` };
  }
  public async cancelExitPlans(request: BitgetCancelExitPlans): Promise<BitgetCancelExitPlansResult> {
    this.cancellations.push(request);
    this.cancellationsInFlight += 1;
    this.maxCancellationsInFlight = Math.max(
      this.maxCancellationsInFlight,
      this.cancellationsInFlight
    );
    if (this.delayCancellations) await new Promise((resolve) => setTimeout(resolve, 5));
    this.cancellationsInFlight -= 1;
    if (this.cancellationFailuresRemaining > 0) {
      this.cancellationFailuresRemaining -= 1;
      throw new Error('cancellation rejected');
    }
    return this.cancellationResults.shift() ?? successfulCancellation(request);
  }
}

describe('parseBitgetExitPlanEvent', () => {
  it('parses the account-scoped plan event fields and cumulative actual size', () => {
    expect(parseBitgetExitPlanEvent(exchangeEvent({ status: 'executing', actualSize: '1.25' }))).toEqual({
      eventId: 'event-1', clientOid: 'tp-1', orderId: 'bitget-tp-1',
      status: 'executing', actualSize: '1.25'
    });
  });
});

describe('BitgetExitPlanReconciler', () => {
  it('maps strictly by clientOid and ignores an unknown clientOid without side effects', async () => {
    const repository = repositoryWithPlans();
    const client = new FakeBitgetClient();
    const reconciler = new BitgetExitPlanReconciler(repository, client);

    await expect(reconciler.reconcile('account-1', exchangeEvent({
      clientOid: 'unknown', orderId: 'bitget-tp-1', instId: 'ETHUSDT', actualSize: '2'
    }))).resolves.toBe(false);

    expect(repository.updateAttempts).toBe(0);
    expect(client.cancellations).toEqual([]);
    expect(client.placements).toEqual([]);
  });

  it('rejects a cross-account clientOid collision before persistence or exchange side effects', async () => {
    const repository = repositoryWithPlans();
    const client = new FakeBitgetClient();
    const reconciler = new BitgetExitPlanReconciler(repository, client);
    const event = exchangeEvent({ status: 'live', actualSize: '0' });

    await expect(reconciler.reconcile('account-2', event)).resolves.toBe(false);
    expect(repository.updateAttempts).toBe(0);
    expect(client.cancellations).toEqual([]);
    expect(client.placements).toEqual([]);

    await expect(reconciler.reconcile('account-1', event)).resolves.toBe(true);
    expect(repository.updateAttempts).toBe(1);
  });

  it('stores an exchange order ID that was previously unknown on a live event', async () => {
    const repository = repositoryWithPlans();
    Object.assign(repository.exitPlans[0]!, { planOrderId: undefined, status: 'pending' });
    const client = new FakeBitgetClient();
    const reconciler = new BitgetExitPlanReconciler(repository, client);

    await expect(reconciler.reconcile('account-1', exchangeEvent({ status: 'live', actualSize: '0' }))).resolves.toBe(true);

    expect(repository.exitPlans[0]).toMatchObject({
      planOrderId: 'bitget-tp-1', lastEventId: 'event-1', filledQuantity: '0', status: 'placed'
    });
    expect(client.cancellations).toEqual([]);
    expect(client.placements).toEqual([]);
  });

  it('persists a failed execution status and event ID without exchange side effects', async () => {
    const repository = repositoryWithPlans();
    const client = new FakeBitgetClient();
    const reconciler = new BitgetExitPlanReconciler(repository, client);

    await expect(reconciler.reconcile('account-1', exchangeEvent({
      status: 'fail_execute', actualSize: '0', uTime: 'event-failed'
    }))).resolves.toBe(true);

    expect(repository.exitPlans[0]).toMatchObject({ status: 'failed', lastEventId: 'event-failed' });
    expect(client.cancellations).toEqual([]);
    expect(client.placements).toEqual([]);
  });

  it('rejects a mismatched exchange order ID before persistence or exchange side effects', async () => {
    const repository = repositoryWithPlans();
    const client = new FakeBitgetClient();
    const reconciler = new BitgetExitPlanReconciler(repository, client);

    await expect(reconciler.reconcile('account-1', exchangeEvent({ orderId: 'wrong-order', actualSize: '2' })))
      .rejects.toThrow('order ID');

    expect(repository.updateAttempts).toBe(0);
    expect(client.cancellations).toEqual([]);
    expect(client.placements).toEqual([]);
  });

  it('suppresses a duplicate TP event before repeating cancellation or replacement', async () => {
    const repository = repositoryWithPlans();
    const client = new FakeBitgetClient();
    const reconciler = new BitgetExitPlanReconciler(repository, client);
    const event = exchangeEvent({ status: 'executed', actualSize: '2' });

    await expect(reconciler.reconcile('account-1', event)).resolves.toBe(true);
    await expect(reconciler.reconcile('account-1', event)).resolves.toBe(false);

    expect(repository.updateAttempts).toBe(1);
    expect(client.cancellations).toHaveLength(1);
    expect(client.placements).toHaveLength(1);
  });

  it('rejects a regressed cumulative fill during preflight without persistence or REST action', async () => {
    const repository = repositoryWithPlans();
    Object.assign(repository.exitPlans[0]!, { filledQuantity: '1' });
    const client = new FakeBitgetClient();
    const reconciler = new BitgetExitPlanReconciler(repository, client);

    await expect(reconciler.reconcile('account-1', exchangeEvent({ actualSize: '0.5' }))).resolves.toBe(false);

    expect(repository.updateAttempts).toBe(0);
    expect(client.cancellations).toEqual([]);
    expect(client.placements).toEqual([]);
  });

  it('rejects a terminal source plan during preflight without persistence or REST action', async () => {
    const repository = repositoryWithPlans();
    Object.assign(repository.exitPlans[0]!, { status: 'filled', filledQuantity: '1' });
    const client = new FakeBitgetClient();
    const reconciler = new BitgetExitPlanReconciler(repository, client);

    await expect(reconciler.reconcile('account-1', exchangeEvent({ uTime: 'later-event', actualSize: '2' })))
      .resolves.toBe(false);

    expect(repository.updateAttempts).toBe(0);
    expect(client.cancellations).toEqual([]);
    expect(client.placements).toEqual([]);
  });

  it('replaces the active SL after a partial TP execution using all TP cumulative fills', async () => {
    const repository = repositoryWithPlans();
    Object.assign(repository.exitPlans[1]!, { filledQuantity: '2' });
    const client = new FakeBitgetClient();
    const reconciler = new BitgetExitPlanReconciler(repository, client);

    await reconciler.reconcile('account-1', exchangeEvent({ status: 'executing', actualSize: '1' }));

    expect(repository.exitPlans[0]).toMatchObject({ filledQuantity: '1', status: 'placed' });
    expect(client.cancellations).toEqual([{
      symbol: 'ETHUSDT', productType: 'USDT-FUTURES', marginCoin: 'USDT', planType: 'loss_plan',
      orderIdList: [{ orderId: 'bitget-sl-1', clientOid: 'sl-1' }]
    }]);
    expect(repository.exitPlans[2]).toMatchObject({ status: 'cancelled' });
    expect(client.placements).toEqual([expect.objectContaining({
      symbol: 'ETHUSDT', productType: 'USDT-FUTURES', marginCoin: 'USDT',
      planType: 'loss_plan', triggerPrice: '2100', holdSide: 'short', size: '5'
    })]);
    expect(repository.exitPlans[3]).toMatchObject({
      kind: 'sl', triggerPrice: '2100', plannedQuantity: '5',
      planOrderId: 'replacement-1', status: 'placed'
    });
  });

  it('cancels an active locally pending SL by clientOid before placing its replacement', async () => {
    const repository = repositoryWithPlans();
    Object.assign(repository.exitPlans[2]!, { status: 'pending', planOrderId: undefined });
    const client = new FakeBitgetClient();
    const reconciler = new BitgetExitPlanReconciler(repository, client);

    await reconciler.reconcile('account-1', exchangeEvent({ status: 'executing', actualSize: '1' }));

    expect(client.cancellations).toEqual([{
      symbol: 'ETHUSDT', productType: 'USDT-FUTURES', marginCoin: 'USDT', planType: 'loss_plan',
      orderIdList: [{ clientOid: 'sl-1' }]
    }]);
    expect(client.placements).toEqual([expect.objectContaining({ size: '7' })]);
  });

  it('retries a TP event after replacement failure and recovers from the cancelled historical SL', async () => {
    const repository = repositoryWithPlans();
    const client = new FakeBitgetClient();
    client.placementFailuresRemaining = 1;
    const reconciler = new BitgetExitPlanReconciler(repository, client);
    const event = exchangeEvent({ status: 'executing', actualSize: '1' });

    await expect(reconciler.reconcile('account-1', event)).rejects.toThrow('replacement rejected');

    expect(repository.exitPlans[0]).toMatchObject({ status: 'placed', filledQuantity: '0' });
    expect(repository.exitPlans[0]?.lastEventId).toBeUndefined();
    expect(repository.exitPlans[2]).toMatchObject({ status: 'cancelled' });
    expect(repository.exitPlans[3]).toMatchObject({
      kind: 'sl', triggerPrice: '2100', plannedQuantity: '7', status: 'failed'
    });

    await expect(reconciler.reconcile('account-1', event)).resolves.toBe(true);

    expect(client.cancellations).toHaveLength(1);
    expect(client.placements).toHaveLength(2);
    expect(repository.exitPlans[0]).toMatchObject({
      status: 'placed', filledQuantity: '1', lastEventId: 'event-1'
    });
    expect(repository.exitPlans.filter((plan) => plan.kind === 'sl' && plan.status === 'placed'))
      .toEqual([expect.objectContaining({ triggerPrice: '2100', plannedQuantity: '7' })]);
  });

  it('cancels the active SL without replacement when cumulative TP fills close the entry', async () => {
    const repository = repositoryWithPlans();
    Object.assign(repository.exitPlans[1]!, { filledQuantity: '6' });
    const client = new FakeBitgetClient();
    const reconciler = new BitgetExitPlanReconciler(repository, client);

    await reconciler.reconcile('account-1', exchangeEvent({ status: 'executed', actualSize: '2' }));

    expect(client.cancellations).toHaveLength(1);
    expect(client.placements).toEqual([]);
    expect(repository.exitPlans).toHaveLength(3);
    expect(repository.exitPlans[2]).toMatchObject({ status: 'cancelled' });
  });

  it('cancels and records every live TP when the SL executes while preserving cancellation history', async () => {
    const repository = repositoryWithPlans();
    repository.exitPlans.push(exitPlan({
      id: 'tp-old', kind: 'tp', tpIndex: 2, clientOid: 'tp-old', planOrderId: 'bitget-tp-old',
      plannedQuantity: '1', status: 'cancelled'
    }));
    const client = new FakeBitgetClient();
    const reconciler = new BitgetExitPlanReconciler(repository, client);

    await reconciler.reconcile('account-1', exchangeEvent({
      clientOid: 'sl-1', orderId: 'bitget-sl-1', status: 'executed', actualSize: '8'
    }));

    expect(client.cancellations).toEqual([{
      symbol: 'ETHUSDT', productType: 'USDT-FUTURES', marginCoin: 'USDT', planType: 'profit_plan',
      orderIdList: [
        { orderId: 'bitget-tp-1', clientOid: 'tp-1' },
        { orderId: 'bitget-tp-2', clientOid: 'tp-2' }
      ]
    }]);
    expect(repository.exitPlans).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'sl', status: 'filled' }),
      expect.objectContaining({ id: 'tp-1', status: 'cancelled' }),
      expect.objectContaining({ id: 'tp-2', status: 'cancelled' }),
      expect.objectContaining({ id: 'tp-old', status: 'cancelled' })
    ]));
    expect(client.placements).toEqual([]);
  });

  it('leaves an SL execution event retryable until TP cancellation succeeds', async () => {
    const repository = repositoryWithPlans();
    const client = new FakeBitgetClient();
    client.cancellationFailuresRemaining = 1;
    const reconciler = new BitgetExitPlanReconciler(repository, client);
    const event = exchangeEvent({
      clientOid: 'sl-1', orderId: 'bitget-sl-1', status: 'executed', actualSize: '8'
    });

    await expect(reconciler.reconcile('account-1', event)).rejects.toThrow('cancellation rejected');
    expect(repository.exitPlans[2]).toMatchObject({ status: 'placed' });
    expect(repository.exitPlans[2]?.lastEventId).toBeUndefined();
    expect(repository.exitPlans.slice(0, 2).map((plan) => plan.status)).toEqual(['placed', 'placed']);

    await expect(reconciler.reconcile('account-1', event)).resolves.toBe(true);
    expect(client.cancellations).toHaveLength(2);
    expect(repository.exitPlans[2]).toMatchObject({ status: 'filled', lastEventId: 'event-1' });
    expect(repository.exitPlans.slice(0, 2).map((plan) => plan.status)).toEqual(['cancelled', 'cancelled']);
  });

  it('persists successful plans from a partial batch cancellation and retries only failures', async () => {
    const repository = repositoryWithPlans();
    const client = new FakeBitgetClient();
    client.cancellationResults.push({
      successList: [{ orderId: 'bitget-tp-1', clientOid: 'tp-1' }],
      failureList: [{
        orderId: 'bitget-tp-2', clientOid: 'tp-2',
        errorCode: '43001', errorMsg: 'cancel failed'
      }]
    });
    const reconciler = new BitgetExitPlanReconciler(repository, client);
    const event = exchangeEvent({
      clientOid: 'sl-1', orderId: 'bitget-sl-1', status: 'executed', actualSize: '8'
    });

    await expect(reconciler.reconcile('account-1', event)).rejects.toThrow('plan cancellation failed');

    expect(repository.exitPlans[0]).toMatchObject({ status: 'cancelled' });
    expect(repository.exitPlans[1]).toMatchObject({ status: 'placed' });
    expect(repository.exitPlans[2]?.lastEventId).toBeUndefined();

    await expect(reconciler.reconcile('account-1', event)).resolves.toBe(true);

    expect(client.cancellations).toHaveLength(2);
    expect(client.cancellations[1]?.orderIdList).toEqual([
      { orderId: 'bitget-tp-2', clientOid: 'tp-2' }
    ]);
    expect(repository.exitPlans[1]).toMatchObject({ status: 'cancelled' });
    expect(repository.exitPlans[2]).toMatchObject({ status: 'filled', lastEventId: 'event-1' });
  });

  it('serializes concurrent TP events for one account order before replacing its SL', async () => {
    const repository = repositoryWithPlans();
    const client = new FakeBitgetClient();
    client.delayCancellations = true;
    const reconciler = new BitgetExitPlanReconciler(repository, client);

    await Promise.all([
      reconciler.reconcile('account-1', exchangeEvent({ clientOid: 'tp-1', orderId: 'bitget-tp-1', actualSize: '1' })),
      reconciler.reconcile('account-1', exchangeEvent({ clientOid: 'tp-2', orderId: 'bitget-tp-2', actualSize: '2' }))
    ]);

    expect(client.maxCancellationsInFlight).toBe(1);
    expect(client.cancellations).toHaveLength(2);
    expect(client.cancellations[1]?.orderIdList).toEqual([
      { orderId: 'replacement-1', clientOid: repository.exitPlans[3]?.clientOid }
    ]);
    expect(client.placements.map((plan) => plan.size)).toEqual(['7', '5']);
    expect(repository.exitPlans.filter((plan) => plan.kind === 'sl' && plan.status === 'placed'))
      .toEqual([expect.objectContaining({ plannedQuantity: '5' })]);
  });

  it('keeps reconciliation for different account orders independent', async () => {
    const repository = repositoryWithPlans();
    addSecondOrderWithPlans(repository);
    const client = new FakeBitgetClient();
    client.delayCancellations = true;
    const reconciler = new BitgetExitPlanReconciler(repository, client);

    await Promise.all([
      reconciler.reconcile('account-1', exchangeEvent({ clientOid: 'tp-1', orderId: 'bitget-tp-1', actualSize: '1' })),
      reconciler.reconcile('account-1', exchangeEvent({
        clientOid: 'other-tp', orderId: 'other-bitget-tp', actualSize: '1', uTime: 'other-event'
      }))
    ]);

    expect(client.maxCancellationsInFlight).toBe(2);
    expect(repository.exitPlans.filter((plan) => plan.kind === 'sl' && plan.status === 'placed'))
      .toHaveLength(2);
  });
});

describe('BitgetExitPlanReconciler take-profit restore', () => {
  const immediately = { delaysMs: [0, 0, 0], wait: async () => undefined };
  const trimmed = (overrides: Record<string, unknown> = {}) => exchangeEvent({
    clientOid: 'tp-2', orderId: 'bitget-tp-2', status: 'cancelled', actualSize: '0',
    cancelType: 'CancelByReduceOnly', ...overrides
  });

  it('parses the exchange cancel reason', () => {
    expect(parseBitgetExitPlanEvent(trimmed())).toMatchObject({ status: 'cancelled', cancelType: 'CancelByReduceOnly' });
  });

  it('re-places a TP the exchange cancelled while its trade is still open', async () => {
    const repository = repositoryWithPlans();
    const client = new FakeBitgetClient();
    const reconciler = new BitgetExitPlanReconciler(repository, client, undefined, immediately);

    await reconciler.reconcile('account-1', trimmed());

    await vi.waitFor(() => expect(client.placements).toHaveLength(1));
    expect(client.placements[0]).toMatchObject({
      symbol: 'ETHUSDT', planType: 'profit_plan', triggerPrice: '1900', holdSide: 'short', size: '6'
    });
    expect(client.placements[0]?.clientOid).toMatch(/^tp-1-r-[0-9a-f]{24}$/);
    expect(repository.exitPlans).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'tp-2', status: 'cancelled' }),
      expect.objectContaining({ kind: 'tp', tpIndex: 1, plannedQuantity: '6', status: 'placed', planOrderId: 'replacement-1' })
    ]));
    expect(client.cancellations).toEqual([]);
  });

  it('re-places only the unfilled part of a partly filled TP', async () => {
    const repository = repositoryWithPlans();
    const client = new FakeBitgetClient();
    const reconciler = new BitgetExitPlanReconciler(repository, client, undefined, immediately);

    await reconciler.reconcile('account-1', trimmed({ actualSize: '2' }));

    // The partial fill first shrinks the stop-loss to the 6 still open, as for any TP fill.
    await vi.waitFor(() => expect(client.placements.filter((plan) => plan.planType === 'profit_plan')).toHaveLength(1));
    expect(client.placements.find((plan) => plan.planType === 'loss_plan')).toMatchObject({ size: '6' });
    expect(client.placements.find((plan) => plan.planType === 'profit_plan')).toMatchObject({ size: '4', triggerPrice: '1900' });
  });

  it.each([
    ['the bot cancelled it', { cancelType: 'CancelByUser' }],
    ['no reason is given', { cancelType: undefined }]
  ])('does not re-place a TP when %s', async (_label, overrides) => {
    const repository = repositoryWithPlans();
    const client = new FakeBitgetClient();
    const reconciler = new BitgetExitPlanReconciler(repository, client, undefined, immediately);

    await reconciler.reconcile('account-1', trimmed(overrides));
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(client.placements).toEqual([]);
  });

  it('does not re-place a TP once the trade\'s stop-loss has closed it', async () => {
    const repository = repositoryWithPlans();
    const client = new FakeBitgetClient();
    let openGate = (): void => undefined;
    const gate = new Promise<void>((resolve) => { openGate = resolve; });
    const reconciler = new BitgetExitPlanReconciler(repository, client, undefined, { delaysMs: [0], wait: () => gate });

    // The restore scheduled by the trimmed TP waits; meanwhile the stop-loss closes the trade.
    await reconciler.reconcile('account-1', trimmed());
    await reconciler.reconcile('account-1', exchangeEvent({
      clientOid: 'sl-1', orderId: 'bitget-sl-1', status: 'executed', actualSize: '8', uTime: 'event-2'
    }));
    const restore = reconciler.restoreTakeProfit('account-1', 'tp-2');
    openGate();
    await expect(restore).resolves.toBe('skipped');
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(client.placements).toEqual([]);
  });

  it('re-places the rest of a TP the exchange shrank and then filled', async () => {
    const repository = repositoryWithPlans();
    const client = new FakeBitgetClient();
    const reconciler = new BitgetExitPlanReconciler(repository, client, undefined, immediately);

    // TP2 was planned for 6 but Bybit cut it to 2 to fit the position, and it filled.
    await reconciler.reconcile('account-1', exchangeEvent({
      clientOid: 'tp-2', orderId: 'bitget-tp-2', status: 'executed', actualSize: '2'
    }));

    await vi.waitFor(() => expect(client.placements.filter((plan) => plan.planType === 'profit_plan')).toHaveLength(1));
    expect(client.placements.find((plan) => plan.planType === 'loss_plan')).toMatchObject({ size: '6' });
    expect(client.placements.find((plan) => plan.planType === 'profit_plan')).toMatchObject({ size: '4', triggerPrice: '1900' });
    expect(repository.exitPlans).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'tp-2', status: 'filled', filledQuantity: '2' })
    ]));
  });

  it('does not re-place a TP that filled in full', async () => {
    const repository = repositoryWithPlans();
    const client = new FakeBitgetClient();
    const reconciler = new BitgetExitPlanReconciler(repository, client, undefined, immediately);

    await reconciler.reconcile('account-1', exchangeEvent({
      clientOid: 'tp-2', orderId: 'bitget-tp-2', status: 'executed', actualSize: '6'
    }));
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(client.placements.map((plan) => plan.planType)).toEqual(['loss_plan']);
  });

  it('retries a rejected re-placement on the next delay', async () => {
    const repository = repositoryWithPlans();
    Object.assign(repository.exitPlans.find((plan) => plan.id === 'tp-2')!, { status: 'cancelled' });
    const client = new FakeBitgetClient();
    client.placementFailuresRemaining = 1;
    const reconciler = new BitgetExitPlanReconciler(repository, client, undefined, immediately);

    await expect(reconciler.restoreTakeProfit('account-1', 'tp-2')).resolves.toBe('restored');

    expect(client.placements).toHaveLength(2);
    const replacements = repository.exitPlans.filter((plan) => plan.kind === 'tp' && plan.tpIndex === 1 && plan.id !== 'tp-2');
    expect(replacements.map((plan) => plan.status)).toEqual(['failed', 'placed']);
  });

  it('does not place a second TP for a level that is already active again', async () => {
    const repository = repositoryWithPlans();
    Object.assign(repository.exitPlans.find((plan) => plan.id === 'tp-2')!, { status: 'cancelled' });
    const client = new FakeBitgetClient();
    const reconciler = new BitgetExitPlanReconciler(repository, client, undefined, immediately);

    await expect(reconciler.restoreTakeProfit('account-1', 'tp-2')).resolves.toBe('restored');
    await expect(reconciler.restoreTakeProfit('account-1', 'tp-2')).resolves.toBe('skipped');

    expect(client.placements).toHaveLength(1);
  });
});

function repositoryWithPlans(): FakeOrderRepository {
  const repository = new FakeOrderRepository();
  repository.exitPlans.push(
    exitPlan({ id: 'tp-1', kind: 'tp', tpIndex: 0, clientOid: 'tp-1', planOrderId: 'bitget-tp-1', plannedQuantity: '2' }),
    exitPlan({ id: 'tp-2', kind: 'tp', tpIndex: 1, clientOid: 'tp-2', planOrderId: 'bitget-tp-2', plannedQuantity: '6' }),
    exitPlan({ id: 'sl', kind: 'sl', clientOid: 'sl-1', planOrderId: 'bitget-sl-1', plannedQuantity: '8', triggerPrice: '2100' })
  );
  return repository;
}

function accountOrder(): AccountOrder {
  return {
    id: 'order-1', exchangeAccountId: 'account-1', signalId: 'signal-1', clientOid: 'entry-1',
    entryOrderId: 'bitget-entry-1', market: 'ETHUSDT', direction: 'short',
    requestedQuantity: '8', filledQuantity: '8', status: 'placed'
  };
}

function exitPlan(overrides: Partial<AccountExitPlan>): AccountExitPlan {
  return {
    id: 'plan', accountOrderId: 'order-1', kind: 'tp', tpIndex: 0,
    clientOid: 'client-oid', planOrderId: 'bitget-plan', triggerPrice: '1900',
    plannedQuantity: '2', filledQuantity: '0', status: 'placed', ...overrides
  };
}

function exchangeEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    clientOid: 'tp-1', orderId: 'bitget-tp-1', status: 'executed',
    actualSize: '0', uTime: 'event-1', ...overrides
  };
}

function successfulCancellation(request: BitgetCancelExitPlans): BitgetCancelExitPlansResult {
  return {
    successList: request.orderIdList.map((identifier) => ({
      orderId: identifier.orderId ?? '',
      clientOid: identifier.clientOid ?? ''
    })),
    failureList: []
  };
}

function addSecondOrderWithPlans(repository: FakeOrderRepository): void {
  repository.orders.push({
    ...accountOrder(), id: 'order-2', clientOid: 'other-entry', market: 'BTCUSDT'
  });
  repository.exitPlans.push(
    exitPlan({
      id: 'other-tp', accountOrderId: 'order-2', clientOid: 'other-tp',
      planOrderId: 'other-bitget-tp', plannedQuantity: '8'
    }),
    exitPlan({
      id: 'other-sl', accountOrderId: 'order-2', kind: 'sl', tpIndex: undefined,
      clientOid: 'other-sl', planOrderId: 'other-bitget-sl', triggerPrice: '62000',
      plannedQuantity: '8'
    })
  );
}
