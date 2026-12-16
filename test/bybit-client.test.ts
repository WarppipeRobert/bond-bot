import { describe, expect, it, vi } from 'vitest';
import { BybitClient, BybitRequestError } from '../src/exchanges/bybit/bybit-client.js';

const market = { symbol: 'BTCUSDT', productType: 'USDT-FUTURES', marginCoin: 'USDT' } as const;

interface Call { readonly url: string; readonly init?: RequestInit }

function fakeFetch(responder: (url: URL) => unknown) {
  const calls: Call[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    calls.push({ url, init });
    return new Response(JSON.stringify(responder(new URL(url))), { status: 200 });
  };
  return { fetch, calls };
}

function ok(result: unknown) { return { retCode: 0, retMsg: 'OK', result }; }

function client(fetch: ReturnType<typeof fakeFetch>['fetch'], baseUrl = 'https://api-demo.bybit.com') {
  return new BybitClient({ apiKey: 'key', apiSecret: 'secret' }, fetch, baseUrl, () => 1_700_000_000_000);
}

describe('BybitClient', () => {
  it('sends requests to the configured environment', async () => {
    const { fetch, calls } = fakeFetch(() => ok({ list: [{ symbol: 'BTCUSDT', markPrice: '50000' }] }));
    await client(fetch).getMarkPrice(market);
    expect(calls[0]?.url.startsWith('https://api-demo.bybit.com/v5/market/tickers')).toBe(true);
  });

  it('uses the account-level available balance when availableToWithdraw is empty', async () => {
    const { fetch } = fakeFetch(() => ok({
      list: [{ totalAvailableBalance: '812.5', coin: [{ coin: 'USDT', walletBalance: '1000', availableToWithdraw: '' }] }]
    }));
    await expect(client(fetch).getAvailableBalance(market)).resolves.toBe('812.5');
  });

  it('never falls back to walletBalance, which includes margin in use', async () => {
    const { fetch } = fakeFetch(() => ok({
      list: [{ totalAvailableBalance: '', coin: [{ coin: 'USDT', walletBalance: '1000', availableToWithdraw: '' }] }]
    }));
    await expect(client(fetch).getAvailableBalance(market)).rejects.toThrow('available balance is unavailable');
  });

  it('caps market entries with maxMktOrderQty', async () => {
    const { fetch } = fakeFetch(() => ok({
      list: [{ lotSizeFilter: { qtyStep: '0.001', maxOrderQty: '1190', maxMktOrderQty: '119' }, priceFilter: { tickSize: '0.10' } }]
    }));
    await expect(client(fetch).getMaximumOpenableQuantity(market, 'long')).resolves.toBe('119');
  });

  it('treats a partially filled then cancelled IOC entry as filled for its executed size', async () => {
    const { fetch } = fakeFetch(() => ok({
      list: [{ orderId: 'o1', orderLinkId: 'c1', orderStatus: 'PartiallyFilledCanceled', cumExecQty: '0.4', qty: '1' }]
    }));
    await expect(client(fetch).getOrderDetail(market, 'o1')).resolves.toEqual({ state: 'filled', baseVolume: '0.4' });
  });

  it('treats a PartiallyFilledCanceled entry with nothing executed as cancelled', async () => {
    const { fetch } = fakeFetch(() => ok({
      list: [{ orderId: 'o1', orderLinkId: 'c1', orderStatus: 'PartiallyFilledCanceled', cumExecQty: '0', qty: '1' }]
    }));
    await expect(client(fetch).getOrderDetail(market, 'o1')).resolves.toMatchObject({ state: 'canceled' });
  });

  it('returns closed and open orders for recovery, oldest first, across pages', async () => {
    const { fetch, calls } = fakeFetch((url) => {
      const openOnly = url.searchParams.get('openOnly');
      const cursor = url.searchParams.get('cursor');
      if (openOnly === '1' && cursor === null) {
        return ok({ list: [{ orderId: 'c2', orderLinkId: 'l2', orderStatus: 'Filled', cumExecQty: '1', qty: '1', updatedTime: '30' }], nextPageCursor: 'next' });
      }
      if (openOnly === '1') {
        return ok({ list: [{ orderId: 'c1', orderLinkId: 'l1', orderStatus: 'Cancelled', cumExecQty: '0', qty: '1', updatedTime: '10' }], nextPageCursor: '' });
      }
      return ok({ list: [{ orderId: 'o1', orderLinkId: 'l3', orderStatus: 'Untriggered', cumExecQty: '0', qty: '1', updatedTime: '20' }], nextPageCursor: '' });
    });
    const orders = await client(fetch).getRecoveryOrders();
    expect(orders.map((order) => order.orderId)).toEqual(['c1', 'o1', 'c2']);
    expect(calls.some((call) => call.url.includes('cursor=next'))).toBe(true);
  });

  it('enables hedge mode and accepts an account already in hedge mode', async () => {
    const enabled = fakeFetch(() => ok({}));
    await client(enabled.fetch).enableHedgeMode();
    expect(JSON.parse(String(enabled.calls[0]?.init?.body))).toEqual({ category: 'linear', coin: 'USDT', mode: 3 });

    const already = fakeFetch(() => ({ retCode: 110025, retMsg: 'Position mode is not modified', result: {} }));
    await expect(client(already.fetch).enableHedgeMode()).resolves.toBeUndefined();
  });

  it('surfaces other hedge mode failures with their Bybit code', async () => {
    const { fetch } = fakeFetch(() => ({ retCode: 10003, retMsg: 'API key is invalid.', result: {} }));
    const error = await client(fetch).enableHedgeMode().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BybitRequestError);
    expect((error as BybitRequestError).retCode).toBe(10003);
  });
});

describe('BybitClient exit plans', () => {
  const plan = {
    symbol: 'ETHUSDT', productType: 'USDT-FUTURES', marginCoin: 'USDT', planType: 'loss_plan', triggerPrice: '1366',
    triggerType: 'mark_price', executePrice: '0', size: '0.02', clientOid: 'c1'
  } as const;

  it.each([
    ['long', 'Sell', 1, 2],
    ['short', 'Buy', 2, 1]
  ] as const)('closes a %s with %s on the position\'s own index', async (holdSide, side, positionIdx, triggerDirection) => {
    const { fetch, calls } = fakeFetch(() => ok({ orderId: 'p1' }));
    await client(fetch).placeExitPlan({ ...plan, holdSide });
    expect(JSON.parse(String(calls[0]?.init?.body))).toMatchObject({ side, positionIdx, reduceOnly: true, triggerDirection });
  });

  it.each([
    ['long', 'Sell', 1],
    ['short', 'Buy', 2]
  ] as const)('places a %s take-profit as a resting reduce-only limit, not a conditional order', async (holdSide, side, positionIdx) => {
    const { fetch, calls } = fakeFetch(() => ok({ orderId: 'p1' }));
    await client(fetch).placeExitPlan({ ...plan, planType: 'profit_plan', triggerPrice: '1500', holdSide });
    const body = JSON.parse(String(calls[0]?.init?.body));
    expect(body).toMatchObject({ side, positionIdx, orderType: 'Limit', price: '1500', timeInForce: 'GTC', reduceOnly: true, orderLinkId: 'c1' });
    expect(body.triggerPrice).toBeUndefined();
  });

  it('reports a cancel of an order that is already gone as a failure with its code, without logging an error', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { fetch } = fakeFetch(() => ({ retCode: 110001, retMsg: 'order not exists or too late to cancel', result: {} }));
      const result = await client(fetch).cancelExitPlans({
        symbol: 'ETHUSDT', productType: 'USDT-FUTURES', marginCoin: 'USDT', planType: 'profit_plan',
        orderIdList: [{ orderId: 'o1', clientOid: 'c1' }]
      });
      expect(result.successList).toEqual([]);
      expect(result.failureList).toEqual([
        { orderId: 'o1', clientOid: 'c1', errorCode: '110001', errorMsg: 'Bybit request failed: order not exists or too late to cancel' }
      ]);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  it('still logs other cancel failures', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { fetch } = fakeFetch(() => ({ retCode: 10002, retMsg: 'invalid request', result: {} }));
      const result = await client(fetch).cancelExitPlans({
        symbol: 'ETHUSDT', productType: 'USDT-FUTURES', marginCoin: 'USDT', planType: 'profit_plan',
        orderIdList: [{ orderId: 'o1', clientOid: 'c1' }]
      });
      expect(result.failureList[0]).toMatchObject({ errorCode: '10002' });
      expect(errors).toHaveBeenCalledOnce();
    } finally {
      errors.mockRestore();
    }
  });

  it('counts only untriggered conditional orders on the symbol against the cap of 10', async () => {
    const { fetch, calls } = fakeFetch(() => ok({
      list: [
        { orderId: '1', orderLinkId: 'a', orderStatus: 'Untriggered', stopOrderType: 'Stop', cumExecQty: '0', qty: '1' },
        { orderId: '2', orderLinkId: 'b', orderStatus: 'Untriggered', stopOrderType: 'StopLoss', cumExecQty: '0', qty: '1' },
        { orderId: '3', orderLinkId: 'c', orderStatus: 'New', stopOrderType: '', cumExecQty: '0', qty: '1' }
      ],
      nextPageCursor: ''
    }));
    await expect(client(fetch).getStopOrderCapacity(market)).resolves.toEqual({ used: 2, limit: 10 });
    expect(calls[0]?.url).toContain('symbol=BTCUSDT');
  });

  it('closes part of a position with a reduce-only market order on its own index', async () => {
    const { fetch, calls } = fakeFetch(() => ok({ orderId: 'x' }));
    await client(fetch).closePosition(market, 'short', '0.5');
    expect(JSON.parse(String(calls[0]?.init?.body))).toMatchObject({
      symbol: 'BTCUSDT', side: 'Buy', orderType: 'Market', qty: '0.5', reduceOnly: true, positionIdx: 2
    });
  });
});
