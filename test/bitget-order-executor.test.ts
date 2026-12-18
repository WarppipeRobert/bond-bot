import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ExchangeAccount } from '../src/accounts/account-repository.js';
import {
  BitgetClient,
  type BitgetOrderDetail,
  type BitgetTradingClient
} from '../src/exchanges/bitget/bitget-client.js';
import { BitgetOrderExecutor } from '../src/exchanges/bitget/bitget-order-executor.js';
import type {
  AccountExitPlan,
  AccountOrder,
  AccountOrderRepository,
  CreateAccountExitPlan,
  CreateAccountOrder,
  UpdateAccountExitPlanFromExchangeEvent
} from '../src/orders/account-order-repository.js';
import type { SignalEvent } from '../src/domain/signal.js';

class FakeOrderRepository implements AccountOrderRepository {
  readonly orders: AccountOrder[] = [];
  readonly exitPlans: AccountExitPlan[] = [];

  public async createOrder(order: CreateAccountOrder): Promise<AccountOrder> {
    const created: AccountOrder = {
      id: `order-${this.orders.length + 1}`,
      ...order,
      entryOrderId: undefined,
      filledQuantity: undefined,
      status: 'pending'
    };
    this.orders.push(created);
    return created;
  }

  public async markOrderPlaced(id: string, entryOrderId: string, filledQuantity: string): Promise<void> {
    const order = this.requireOrder(id);
    Object.assign(order, { entryOrderId, filledQuantity, status: 'placed' });
  }

  public async markOrderAccepted(id: string, entryOrderId: string): Promise<void> {
    Object.assign(this.requireOrder(id), { entryOrderId });
  }

  public async markOrderFailed(id: string, errorMessage: string): Promise<void> {
    Object.assign(this.requireOrder(id), { status: 'failed', errorMessage });
  }

  public async createExitPlan(plan: CreateAccountExitPlan): Promise<AccountExitPlan> {
    const created: AccountExitPlan = {
      id: `plan-${this.exitPlans.length + 1}`,
      ...plan,
      planOrderId: undefined,
      filledQuantity: '0',
      lastEventId: undefined,
      status: 'pending'
    };
    this.exitPlans.push(created);
    return created;
  }

  public async markExitPlanPlaced(id: string, planOrderId: string): Promise<void> {
    Object.assign(this.requirePlan(id), { planOrderId, status: 'placed' });
  }

  public async markExitPlanFailed(id: string, errorMessage: string): Promise<void> {
    Object.assign(this.requirePlan(id), { status: 'failed', errorMessage });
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
    const plan = this.requirePlan(update.id);
    if (plan.lastEventId === update.lastEventId) return false;
    Object.assign(plan, {
      planOrderId: plan.planOrderId ?? update.planOrderId,
      lastEventId: update.lastEventId,
      filledQuantity: update.filledQuantity,
      status: update.status
    });
    return true;
  }

  private requireOrder(id: string): AccountOrder {
    const order = this.orders.find((candidate) => candidate.id === id);
    if (order === undefined) throw new Error(`missing order ${id}`);
    return order;
  }

  private requirePlan(id: string): AccountExitPlan {
    const plan = this.exitPlans.find((candidate) => candidate.id === id);
    if (plan === undefined) throw new Error(`missing plan ${id}`);
    return plan;
  }
}

class FakeBitgetClient implements BitgetTradingClient {
  hedgeMode = true;
  failPlanAt?: number;
  availableBalance = '1000';
  maximumOpenableQuantity = '100';
  contractConfig = { sizeMultiplier: '0.001', volumePlace: 3, pricePlace: 2 };
  markPrice = '2000';
  orderDetail: BitgetOrderDetail = { state: 'filled', baseVolume: '8' };
  readonly orderDetails: Array<BitgetOrderDetail | Error> = [];
  orderDetailError?: Error;
  orderDetailRequests = 0;
  beforeOrderDetail?: () => void;
  readonly entries: unknown[] = [];
  readonly plans: unknown[] = [];
  availableBalanceRequests = 0;
  maximumOpenableQuantityRequests = 0;

  public async assertHedgeMode(): Promise<void> {
    if (!this.hedgeMode) throw new Error('Bitget account must use hedge mode');
  }

  public async placeMarketEntry(request: unknown): Promise<{ readonly orderId: string }> {
    this.entries.push(request);
    return { orderId: 'entry-1' };
  }

  public async getContractConfig(): Promise<{ readonly sizeMultiplier: string; readonly volumePlace: number; readonly pricePlace: number }> {
    return this.contractConfig;
  }

  public async getMarkPrice(): Promise<string> {
    return this.markPrice;
  }

  public async getAvailableBalance(): Promise<string> {
    this.availableBalanceRequests += 1;
    return this.availableBalance;
  }

  public async getMaximumOpenableQuantity(): Promise<string> {
    this.maximumOpenableQuantityRequests += 1;
    return this.maximumOpenableQuantity;
  }

  public async getOrderDetail(): Promise<BitgetOrderDetail> {
    this.orderDetailRequests += 1;
    this.beforeOrderDetail?.();
    const detail = this.orderDetails.shift();
    if (detail instanceof Error) throw detail;
    if (detail !== undefined) return detail;
    if (this.orderDetailError !== undefined) throw this.orderDetailError;
    return this.orderDetail;
  }

  public async placeExitPlan(request: unknown): Promise<{ readonly orderId: string }> {
    this.plans.push(request);
    if (this.plans.length === this.failPlanAt) throw new Error('plan rejected');
    return { orderId: `plan-${this.plans.length}` };
  }

  public async cancelExitPlans(): Promise<{ readonly successList: readonly []; readonly failureList: readonly [] }> {
    return { successList: [], failureList: [] };
  }
}

const account = { id: 'account-1' } as ExchangeAccount;

function openSellSignal(): SignalEvent {
  return {
    id: 'signal-1',
    receivedAt: '2026-07-20T00:00:00.000Z',
    sourceIp: '127.0.0.1',
    payload: {
      market: 'ETHUSDT.P',
      direction: 'sell',
      position: 'open',
      orderType: 'market',
      quantity: '10',
      stopLoss: 2100,
      takeProfit: [
        { price: 1900, size: 25 },
        { price: 1800, size: 50 }
      ]
    }
  };
}

describe('BitgetOrderExecutor', () => {
  it('places a short hedge entry, sizes TP and SL plans from the fill, and persists their exchange IDs', async () => {
    const repository = new FakeOrderRepository();
    const client = new FakeBitgetClient();
    const executor = new BitgetOrderExecutor(repository, client);

    const result = await executor.execute(account, openSellSignal());

    expect(client.entries).toEqual([expect.objectContaining({
      symbol: 'ETHUSDT', side: 'sell', tradeSide: 'open', orderType: 'market', marginMode: 'crossed', size: '10'
    })]);
    expect(repository.orders).toEqual([expect.objectContaining({
      exchangeAccountId: 'account-1', signalId: 'signal-1', market: 'ETHUSDT', direction: 'short',
      requestedQuantity: '10', entryOrderId: 'entry-1', filledQuantity: '8', status: 'placed'
    })]);
    expect(result).toEqual({ filledQuantity: '8' });
    expect(repository.orders[0]?.clientOid).toContain('account-1');
    expect(client.plans).toEqual([
      expect.objectContaining({ planType: 'loss_plan', holdSide: 'short', triggerPrice: '2100', size: '8' }),
      expect.objectContaining({ planType: 'profit_plan', holdSide: 'short', triggerPrice: '1900', size: '2' }),
      expect.objectContaining({ planType: 'profit_plan', holdSide: 'short', triggerPrice: '1800', size: '4' })
    ]);
    expect(repository.exitPlans).toEqual([
      expect.objectContaining({ kind: 'sl', tpIndex: undefined, plannedQuantity: '8', planOrderId: 'plan-1', status: 'placed' }),
      expect.objectContaining({ kind: 'tp', tpIndex: 0, plannedQuantity: '2', planOrderId: 'plan-2', status: 'placed' }),
      expect.objectContaining({ kind: 'tp', tpIndex: 1, plannedQuantity: '4', planOrderId: 'plan-3', status: 'placed' })
    ]);
    expect(new Set([
      repository.orders[0]?.clientOid,
      ...repository.exitPlans.map((plan) => plan.clientOid)
    ]).size).toBe(4);
    for (const clientOid of [
      repository.orders[0]?.clientOid,
      ...repository.exitPlans.map((plan) => plan.clientOid)
    ]) {
      expect(clientOid).toMatch(/^[0-9A-Za-z_:#\-+\s]{1,32}$/);
    }
  });

  it('protects the complete entry with the initial SL when TP allocations total 100 percent', async () => {
    const repository = new FakeOrderRepository();
    const client = new FakeBitgetClient();
    const signal = openSellSignal();
    const fullyAllocatedSignal = {
      ...signal,
      payload: {
        ...signal.payload,
        takeProfit: [
          { price: 1900, size: 40 },
          { price: 1800, size: 60 }
        ]
      }
    };
    const executor = new BitgetOrderExecutor(repository, client);

    await executor.execute(account, fullyAllocatedSignal);

    expect(client.plans).toEqual([
      expect.objectContaining({ planType: 'loss_plan', size: '8' }),
      expect.objectContaining({ planType: 'profit_plan', size: '3.2' }),
      expect.objectContaining({ planType: 'profit_plan', size: '4.8' })
    ]);
  });

  it('does not process close signals', async () => {
    const repository = new FakeOrderRepository();
    const client = new FakeBitgetClient();
    const executor = new BitgetOrderExecutor(repository, client);
    const signal = openSellSignal();
    const closeSignal = { ...signal, payload: { ...signal.payload, position: 'close' } };

    await expect(executor.execute(account, closeSignal)).resolves.toBeUndefined();

    expect(client.entries).toEqual([]);
    expect(client.plans).toEqual([]);
    expect(repository.orders).toEqual([]);
  });

  it('uses risk sizing for an entry with riskPercent and no explicit quantity', async () => {
    const repository = new FakeOrderRepository();
    const client = new FakeBitgetClient();
    client.contractConfig = { sizeMultiplier: '0.005', volumePlace: 3, pricePlace: 2 };
    client.markPrice = '1950';
    const signal = openSellSignal();
    const riskSizedSignal = {
      ...signal,
      payload: {
        ...signal.payload,
        quantity: undefined,
        riskPercent: '1.5',
        entryPrice: '2000',
        stopLoss: '1977.8'
      }
    };
    const executor = new BitgetOrderExecutor(repository, client);

    await executor.execute(account, riskSizedSignal);

    expect(client.entries).toEqual([expect.objectContaining({ size: '0.675' })]);
    expect(repository.orders[0]).toMatchObject({ requestedQuantity: '0.675' });
    expect(client.availableBalanceRequests).toBe(1);
    expect(client.maximumOpenableQuantityRequests).toBe(1);
  });

  it('quantizes entry and exit quantities to contract precision and multiplier using exact decimals', async () => {
    const repository = new FakeOrderRepository();
    const client = new FakeBitgetClient();
    client.contractConfig = { sizeMultiplier: '0.005', volumePlace: 3, pricePlace: 2 };
    client.orderDetail = { state: 'filled', baseVolume: '0.1' };
    const signal = openSellSignal();
    const exactDecimalSignal = {
      ...signal,
      payload: {
        ...signal.payload,
        quantity: '0.103',
        takeProfit: [
          { price: 1900, size: 33.3 },
          { price: 1800, size: 33.3 }
        ]
      }
    };
    const executor = new BitgetOrderExecutor(repository, client);

    await executor.execute(account, exactDecimalSignal);

    expect(client.entries).toEqual([expect.objectContaining({ size: '0.1' })]);
    expect(repository.orders[0]).toMatchObject({
      requestedQuantity: '0.1', filledQuantity: '0.1', status: 'placed'
    });
    expect(client.plans).toEqual([
      expect.objectContaining({ planType: 'loss_plan', size: '0.1' }),
      expect.objectContaining({ planType: 'profit_plan', size: '0.03' }),
      expect.objectContaining({ planType: 'profit_plan', size: '0.03' })
    ]);
    expect(repository.exitPlans.map((plan) => plan.plannedQuantity)).toEqual(['0.1', '0.03', '0.03']);
  });

  it('rounds exit trigger prices to the contract precision in the safe direction', async () => {
    const repository = new FakeOrderRepository();
    const client = new FakeBitgetClient();
    const signal = openSellSignal();
    const fractionalPriceSignal = {
      ...signal,
      payload: {
        ...signal.payload,
        stopLoss: '2100.123',
        takeProfit: [{ price: '1900.129', size: 100 }]
      }
    };

    await new BitgetOrderExecutor(repository, client).execute(account, fractionalPriceSignal);

    expect(client.plans).toEqual([
      expect.objectContaining({ planType: 'loss_plan', triggerPrice: '2100.13' }),
      expect.objectContaining({ planType: 'profit_plan', triggerPrice: '1900.12' })
    ]);
    expect(repository.exitPlans.map((plan) => plan.triggerPrice)).toEqual(['2100.13', '1900.12']);
  });

  it('does not submit an exit plan whose trigger is already on the wrong side of mark price', async () => {
    const repository = new FakeOrderRepository();
    const client = new FakeBitgetClient();
    client.markPrice = '2200';

    await expect(new BitgetOrderExecutor(repository, client).execute(account, openSellSignal()))
      .rejects.toThrow('Stop-loss trigger price must be above the current mark price');

    expect(client.plans).toEqual([
      expect.objectContaining({ planType: 'profit_plan', triggerPrice: '1900' }),
      expect.objectContaining({ planType: 'profit_plan', triggerPrice: '1800' })
    ]);
    expect(repository.exitPlans[0]).toMatchObject({ kind: 'sl', status: 'failed' });
  });

  it('polls live and partial entries until the final fill, then protects the final filled quantity', async () => {
    const repository = new FakeOrderRepository();
    const client = new FakeBitgetClient();
    client.orderDetails.push(
      { state: 'live', baseVolume: '0' },
      { state: 'partially_filled', baseVolume: '4' },
      { state: 'filled', baseVolume: '8' }
    );
    client.beforeOrderDetail = () => {
      expect(repository.orders[0]).toMatchObject({
        status: 'pending', entryOrderId: 'entry-1'
      });
    };
    const pollIntervals: number[] = [];
    const executor = new BitgetOrderExecutor(
      repository,
      client,
      { maxAttempts: 3, pollIntervalMs: 25 },
      async (milliseconds) => { pollIntervals.push(milliseconds); }
    );

    await executor.execute(account, openSellSignal());

    expect(repository.orders[0]).toMatchObject({
      status: 'placed', entryOrderId: 'entry-1', filledQuantity: '8'
    });
    expect(client.orderDetailRequests).toBe(3);
    expect(pollIntervals).toEqual([25, 25]);
    expect(repository.exitPlans).toHaveLength(3);
    expect(client.plans).toEqual([
      expect.objectContaining({ planType: 'loss_plan', size: '8' }),
      expect.objectContaining({ planType: 'profit_plan', size: '2' }),
      expect.objectContaining({ planType: 'profit_plan', size: '4' })
    ]);
  });

  it('retries a transient detail failure and protects a later fill', async () => {
    const repository = new FakeOrderRepository();
    const client = new FakeBitgetClient();
    client.orderDetails.push(
      new Error('detail temporarily unavailable'),
      { state: 'filled', baseVolume: '8' }
    );
    const pollIntervals: number[] = [];
    const executor = new BitgetOrderExecutor(
      repository,
      client,
      { maxAttempts: 2, pollIntervalMs: 10 },
      async (milliseconds) => { pollIntervals.push(milliseconds); }
    );

    await executor.execute(account, openSellSignal());

    expect(repository.orders[0]).toMatchObject({
      status: 'placed', entryOrderId: 'entry-1', filledQuantity: '8'
    });
    expect(client.orderDetailRequests).toBe(2);
    expect(pollIntervals).toEqual([10]);
    expect(repository.exitPlans).toHaveLength(3);
  });

  it.each([
    {
      name: 'a nonterminal order',
      configure(client: FakeBitgetClient): void {
        client.orderDetail = { state: 'live', baseVolume: '0' };
      }
    },
    {
      name: 'repeated detail errors',
      configure(client: FakeBitgetClient): void {
        client.orderDetailError = new Error('raw exchange response with sensitive details');
      }
    }
  ])('fails $name after the configured bound without leaving an orphan pending row', async ({ configure }) => {
    const repository = new FakeOrderRepository();
    const client = new FakeBitgetClient();
    configure(client);
    const pollIntervals: number[] = [];
    const executor = new BitgetOrderExecutor(
      repository,
      client,
      { maxAttempts: 3, pollIntervalMs: 15 },
      async (milliseconds) => { pollIntervals.push(milliseconds); }
    );

    await expect(executor.execute(account, openSellSignal())).rejects.toThrow(
      'Bitget entry reconciliation failed after 3 attempts'
    );

    expect(repository.orders[0]).toMatchObject({
      status: 'failed', entryOrderId: 'entry-1', errorMessage: 'Bitget request failed'
    });
    expect(client.orderDetailRequests).toBe(3);
    expect(pollIntervals).toEqual([15, 15]);
    expect(repository.exitPlans).toEqual([]);
    expect(client.plans).toEqual([]);
  });

  it('protects the stop loss first and continues remaining plans when a take profit fails', async () => {
    const repository = new FakeOrderRepository();
    const client = new FakeBitgetClient();
    client.failPlanAt = 2;
    const executor = new BitgetOrderExecutor(repository, client);

    await expect(executor.execute(account, openSellSignal())).rejects.toThrow('plan rejected');

    expect(repository.orders[0]).toMatchObject({ status: 'placed', entryOrderId: 'entry-1', filledQuantity: '8' });
    expect(client.plans).toEqual([
      expect.objectContaining({ planType: 'loss_plan', size: '8' }),
      expect.objectContaining({ planType: 'profit_plan', size: '2' }),
      expect.objectContaining({ planType: 'profit_plan', size: '4' })
    ]);
    expect(repository.exitPlans).toEqual([
      expect.objectContaining({ kind: 'sl', status: 'placed', planOrderId: 'plan-1' }),
      expect.objectContaining({ kind: 'tp', tpIndex: 0, status: 'failed', errorMessage: 'Bitget request failed' }),
      expect.objectContaining({ kind: 'tp', tpIndex: 1, status: 'placed', planOrderId: 'plan-3' })
    ]);
  });
});

describe('BitgetClient', () => {
  it('loads pending TP/SL plans from the documented Futures recovery endpoint', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      requests.push({ url: String(url), init });
      return new Response(JSON.stringify({ code: '00000', data: {
        entrustedList: [{
          orderId: 'plan-1', clientOid: 'tp-client-oid', size: '2', planStatus: 'live',
          cTime: '1700000000000', uTime: '1700000000001'
        }],
        endId: 'plan-1'
      } }));
    };
    const client = new BitgetClient(
      { apiKey: 'key', apiSecret: 'secret', passphrase: 'passphrase' },
      fetch,
      'https://example.bitget.test',
      () => 123
    );

    await expect(client.getPendingExitPlans()).resolves.toEqual([{
      orderId: 'plan-1', clientOid: 'tp-client-oid', size: '2', planStatus: 'live',
      cTime: '1700000000000', uTime: '1700000000001'
    }]);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(
      'https://example.bitget.test/api/v2/mix/order/orders-plan-pending?planType=profit_loss&productType=USDT-FUTURES&limit=100'
    );
    expect(requests[0]?.init?.method).toBe('GET');
  });

  it('continues pending-plan recovery through Bitget pagination', async () => {
    const requests: string[] = [];
    const firstPage = Array.from({ length: 100 }, (_, index) => ({
      orderId: `plan-${index}`, clientOid: `client-${index}`, size: '1', planStatus: 'live',
      cTime: '1700000000000', uTime: '1700000000001'
    }));
    const fetch = async (url: string | URL | Request): Promise<Response> => {
      requests.push(String(url));
      const secondPage = String(url).includes('idLessThan=plan-99');
      return new Response(JSON.stringify({ code: '00000', data: secondPage
        ? { entrustedList: [{
            orderId: 'plan-100', clientOid: 'client-100', size: '1', planStatus: 'live',
            cTime: '1700000000000', uTime: '1700000000001'
          }], endId: 'plan-100' }
        : { entrustedList: firstPage, endId: 'plan-99' }
      }));
    };
    const client = new BitgetClient(
      { apiKey: 'key', apiSecret: 'secret', passphrase: 'passphrase' },
      fetch,
      'https://example.bitget.test',
      () => 123
    );

    await expect(client.getPendingExitPlans()).resolves.toHaveLength(101);
    expect(requests).toEqual([
      'https://example.bitget.test/api/v2/mix/order/orders-plan-pending?planType=profit_loss&productType=USDT-FUTURES&limit=100',
      'https://example.bitget.test/api/v2/mix/order/orders-plan-pending?planType=profit_loss&productType=USDT-FUTURES&limit=100&idLessThan=plan-99'
    ]);
  });

  it('posts a typed contract plan cancellation with the plan identifiers', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      requests.push({ url: String(url), init });
      return new Response(JSON.stringify({ code: '00000', data: {
        successList: [{ orderId: 'plan-1', clientOid: 'sl-client-oid' }],
        failureList: [{
          orderId: 'plan-2', clientOid: 'other-sl', errorCode: '43001', errorMsg: 'not found'
        }]
      } }));
    };
    const client = new BitgetClient(
      { apiKey: 'key', apiSecret: 'secret', passphrase: 'passphrase' },
      fetch,
      'https://example.bitget.test',
      () => 123
    );

    const result = await client.cancelExitPlans({
      symbol: 'ETHUSDT', productType: 'USDT-FUTURES', marginCoin: 'USDT', planType: 'loss_plan',
      orderIdList: [{ orderId: 'plan-1', clientOid: 'sl-client-oid' }]
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe('https://example.bitget.test/api/v2/mix/order/cancel-plan-order');
    expect(requests[0]?.init?.method).toBe('POST');
    expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({
      symbol: 'ETHUSDT', productType: 'USDT-FUTURES', marginCoin: 'USDT', planType: 'loss_plan',
      orderIdList: [{ orderId: 'plan-1', clientOid: 'sl-client-oid' }]
    });
    expect(result).toEqual({
      successList: [{ orderId: 'plan-1', clientOid: 'sl-client-oid' }],
      failureList: [{
        orderId: 'plan-2', clientOid: 'other-sl', errorCode: '43001', errorMsg: 'not found'
      }]
    });
  });

  it('loads fresh available balance and maximum opening capacity through signed Futures requests', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      requests.push({ url: String(url), init });
      const data = String(url).includes('/max-open?') ? { maxOpen: '0.67' } : { available: '1000' };
      return new Response(JSON.stringify({ code: '00000', data }));
    };
    const client = new BitgetClient(
      { apiKey: 'key', apiSecret: 'secret', passphrase: 'passphrase' },
      fetch,
      'https://example.bitget.test',
      () => 123
    );
    const market = { symbol: 'ETHUSDT', productType: 'USDT-FUTURES' as const, marginCoin: 'USDT' as const };

    await expect(client.getAvailableBalance(market)).resolves.toBe('1000');
    await expect(client.getMaximumOpenableQuantity(market, 'short')).resolves.toBe('0.67');

    expect(requests.map((request) => request.url)).toEqual([
      'https://example.bitget.test/api/v2/mix/account/account?symbol=ETHUSDT&productType=USDT-FUTURES&marginCoin=USDT',
      'https://example.bitget.test/api/v2/mix/account/max-open?symbol=ETHUSDT&productType=USDT-FUTURES&marginCoin=USDT&posSide=short&orderType=market'
    ]);
  });

  it('loads the contract size multiplier and precision for the requested symbol', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      requests.push({ url: String(url), init });
      return new Response(JSON.stringify({
        code: '00000',
        data: [
          { symbol: 'BTCUSDT', sizeMultiplier: '0.001', volumePlace: '3', pricePlace: '1' },
          { symbol: 'ETHUSDT', sizeMultiplier: '0.005', volumePlace: '3', pricePlace: '2' }
        ]
      }));
    };
    const client = new BitgetClient(
      { apiKey: 'key', apiSecret: 'secret', passphrase: 'passphrase' },
      fetch,
      'https://example.bitget.test',
      () => 123
    );

    await expect(client.getContractConfig({
      symbol: 'ETHUSDT', productType: 'USDT-FUTURES', marginCoin: 'USDT'
    })).resolves.toEqual({ sizeMultiplier: '0.005', volumePlace: 3, pricePlace: 2 });

    expect(requests[0]?.url).toBe(
      'https://example.bitget.test/api/v2/mix/market/contracts?productType=USDT-FUTURES&symbol=ETHUSDT'
    );
  });

  it('loads the current mark price for a Futures symbol', async () => {
    const requests: string[] = [];
    const fetch = async (url: string | URL | Request): Promise<Response> => {
      requests.push(String(url));
      return new Response(JSON.stringify({ code: '00000', data: [{ symbol: 'ETHUSDT', markPrice: '1885.99' }] }));
    };
    const client = new BitgetClient(
      { apiKey: 'key', apiSecret: 'secret', passphrase: 'passphrase' },
      fetch,
      'https://example.bitget.test',
      () => 123
    );

    await expect(client.getMarkPrice({
      symbol: 'ETHUSDT', productType: 'USDT-FUTURES', marginCoin: 'USDT'
    })).resolves.toBe('1885.99');
    expect(requests).toEqual([
      'https://example.bitget.test/api/v2/mix/market/symbol-price?productType=USDT-FUTURES&symbol=ETHUSDT'
    ]);
  });

  it('posts to set-position-mode endpoint to configure hedge mode', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      requests.push({ url: String(url), init });
      return new Response(JSON.stringify({ code: '00000', data: {} }));
    };
    const client = new BitgetClient(
      { apiKey: 'key', apiSecret: 'secret', passphrase: 'passphrase' },
      fetch,
      'https://example.bitget.test',
      () => 123
    );

    await client.setPositionMode('USDT-FUTURES', 'hedge_mode');

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe('https://example.bitget.test/api/v2/mix/account/set-position-mode');
    expect(requests[0]?.init?.method).toBe('POST');
    expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({
      productType: 'USDT-FUTURES',
      posMode: 'hedge_mode'
    });
  });
});

describe('BitgetOrderExecutor take-profit sizing safety', () => {
  function tinySignal(): SignalEvent {
    const signal = openSellSignal();
    return { ...signal, payload: { ...signal.payload, quantity: '0.01', takeProfit: [{ price: 1900, size: 50 }, { price: 1800, size: 50 }] } };
  }

  it('rejects a signal whose take-profit is too small before opening any position', async () => {
    const repository = new FakeOrderRepository();
    const client = new FakeBitgetClient();
    client.contractConfig = { sizeMultiplier: '0.01', volumePlace: 2, pricePlace: 2 };
    await expect(new BitgetOrderExecutor(repository, client).execute(account, tinySignal()))
      .rejects.toThrow('Take-profit quantity 0 is below the contract size multiplier');
    expect(client.entries).toEqual([]);
    expect(repository.orders).toEqual([]);
  });

  it('gives the rounding remainder to the last take-profit when the levels close the whole fill', async () => {
    const repository = new FakeOrderRepository();
    const client = new FakeBitgetClient();
    client.contractConfig = { sizeMultiplier: '0.01', volumePlace: 2, pricePlace: 2 };
    client.orderDetail = { state: 'filled', baseVolume: '79.22' };
    const signal = openSellSignal();
    const split = { ...signal, payload: { ...signal.payload, quantity: '79.22', takeProfit: [
      { price: 1900, size: 50 }, { price: 1850, size: 30 }, { price: 1800, size: 20 }
    ] } };

    await new BitgetOrderExecutor(repository, client).execute(account, split);

    // Rounded down alone they would be 39.61 + 23.76 + 15.84 = 79.21, leaving 0.01 open.
    expect((client.plans as { planType: string; size: string }[]).filter((plan) => plan.planType === 'profit_plan').map((plan) => plan.size))
      .toEqual(['39.61', '23.76', '15.85']);
  });

  it('leaves the remainder open when the levels do not add up to 100 percent', async () => {
    const repository = new FakeOrderRepository();
    const client = new FakeBitgetClient();
    client.contractConfig = { sizeMultiplier: '0.01', volumePlace: 2, pricePlace: 2 };
    client.orderDetail = { state: 'filled', baseVolume: '79.22' };
    const signal = openSellSignal();
    const partial = { ...signal, payload: { ...signal.payload, quantity: '79.22', takeProfit: [
      { price: 1900, size: 50 }, { price: 1800, size: 30 }
    ] } };

    await new BitgetOrderExecutor(repository, client).execute(account, partial);

    expect((client.plans as { planType: string; size: string }[]).filter((plan) => plan.planType === 'profit_plan').map((plan) => plan.size))
      .toEqual(['39.61', '23.76']);
  });

  it('still places the stop-loss when a partial fill leaves a take-profit too small', async () => {
    const repository = new FakeOrderRepository();
    const client = new FakeBitgetClient();
    client.contractConfig = { sizeMultiplier: '0.01', volumePlace: 2, pricePlace: 2 };
    client.orderDetail = { state: 'filled', baseVolume: '0.01' };
    const signal = openSellSignal();
    const partial = { ...signal, payload: { ...signal.payload, quantity: '0.02', takeProfit: [{ price: 1900, size: 50 }, { price: 1800, size: 50 }] } };

    await expect(new BitgetOrderExecutor(repository, client).execute(account, partial))
      .rejects.toThrow('Take-profit quantity 0 is below the contract size multiplier');
    expect(client.plans).toEqual([
      expect.objectContaining({ planType: 'loss_plan', triggerPrice: '2100', size: '0.01' })
    ]);
  });
});

describe('BitgetOrderExecutor stop-loss safety', () => {
  class GuardedClient extends FakeBitgetClient {
    stopOrders = { used: 3, limit: 10 };
    readonly closed: unknown[] = [];
    closeFails = false;
    public async getStopOrderCapacity(): Promise<{ readonly used: number; readonly limit: number }> {
      return this.stopOrders;
    }
    public async closePosition(market: unknown, direction: string, size: string): Promise<void> {
      this.closed.push({ market, direction, size });
      if (this.closeFails) throw new Error('close rejected');
    }
  }

  it('skips the signal without entering when the symbol has no stop-order capacity left', async () => {
    const repository = new FakeOrderRepository();
    const client = new GuardedClient();
    client.stopOrders = { used: 10, limit: 10 };
    await expect(new BitgetOrderExecutor(repository, client).execute(account, openSellSignal()))
      .rejects.toThrow('Signal skipped: ETHUSDT already has 10/10 open stop-loss orders');
    expect(client.entries).toEqual([]);
    expect(repository.orders).toEqual([]);
  });

  it('closes the entry and places no take-profits when the stop-loss is rejected', async () => {
    const repository = new FakeOrderRepository();
    const client = new GuardedClient();
    client.failPlanAt = 1;
    await expect(new BitgetOrderExecutor(repository, client).execute(account, openSellSignal()))
      .rejects.toThrow('Stop-loss could not be placed (plan rejected), so the 8 ETHUSDT entry was closed at market.');
    expect(client.closed).toEqual([{ market: expect.objectContaining({ symbol: 'ETHUSDT' }), direction: 'short', size: '8' }]);
    expect(client.plans).toEqual([expect.objectContaining({ planType: 'loss_plan' })]);
  });

  it('reports an unprotected position when closing after a stop-loss rejection also fails', async () => {
    const client = new GuardedClient();
    client.failPlanAt = 1;
    client.closeFails = true;
    await expect(new BitgetOrderExecutor(new FakeOrderRepository(), client).execute(account, openSellSignal()))
      .rejects.toThrow('The position is UNPROTECTED: close it manually.');
  });
});
