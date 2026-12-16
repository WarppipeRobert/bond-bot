import { createHmac } from 'node:crypto';
import type { ExchangeCredentials } from '../../accounts/account-service.js';
import type {
  BitgetCancelExitPlans,
  BitgetCancelExitPlansResult,
  BitgetContractConfig,
  BitgetExitPlan,
  BitgetMarket,
  BitgetMarketEntry,
  BitgetOrderDetail,
  BitgetPendingExitPlan,
  BitgetTradingClient
} from '../bitget/bitget-client.js';
import { writeBybitDiagnostic } from './bybit-diagnostics.js';

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export const BYBIT_MAINNET_API_URL = 'https://api.bybit.com';
export const BYBIT_TESTNET_API_URL = 'https://api-testnet.bybit.com';
export const BYBIT_DEMO_API_URL = 'https://api-demo.bybit.com';

interface BybitEnvelope<T> {
  readonly retCode: number;
  readonly retMsg: string;
  readonly result: T;
}

interface InstrumentInfo {
  readonly lotSizeFilter: { readonly qtyStep: string; readonly maxOrderQty: string; readonly maxMktOrderQty?: string };
  readonly priceFilter: { readonly tickSize: string };
}

interface OrderResult { readonly orderId: string; }

interface RealtimeOrder {
  readonly orderId: string;
  readonly orderLinkId: string;
  readonly orderStatus: string;
  readonly cumExecQty: string;
  readonly qty: string;
  readonly updatedTime?: string;
  readonly stopOrderType?: string;
}

interface WalletAccount {
  readonly totalAvailableBalance?: string;
  readonly coin: readonly { readonly coin: string; readonly walletBalance: string; readonly availableToWithdraw?: string }[];
}

/** Bybit caps active conditional (trigger) orders per symbol at 10; limit orders are capped at 500. */
export const BYBIT_MAX_CONDITIONAL_ORDERS_PER_SYMBOL = 10;
/** Bybit: "Position mode is not modified" — the account is already in the requested mode. */
const POSITION_MODE_NOT_MODIFIED = 110025;
const RECOVERY_PAGE_LIMIT = 50;
const MAX_RECOVERY_PAGES = 10;

/** Cancel of an order that is already gone: filled, or cancelled by Bybit (e.g. a reduce-only TP when its position closed). */
export const BYBIT_ORDER_NOT_EXISTS = 110001;

export class BybitRequestError extends Error {
  public constructor(message: string, public readonly retCode: number | undefined) {
    super(message);
    this.name = 'BybitRequestError';
  }
}

/**
 * Bybit V5 adapter exposing the small trading surface used by the existing
 * order executor. It intentionally lives beside Bitget and does not modify
 * Bitget signing or request handling.
 */
export class BybitClient implements BitgetTradingClient {
  public constructor(
    private readonly credentials: ExchangeCredentials,
    private readonly fetch: FetchLike = globalThis.fetch.bind(globalThis),
    private readonly baseUrl = 'https://api.bybit.com',
    private readonly now: () => number = Date.now,
    private readonly recvWindow = '5000'
  ) {}

  public async getAvailableBalance(market: BitgetMarket): Promise<string> {
    const result = await this.get<{ readonly list: readonly WalletAccount[] }>(
      `/v5/account/wallet-balance?accountType=UNIFIED&coin=${encodeURIComponent(market.marginCoin)}`
    );
    const account = result.list[0];
    // Unified accounts report free margin at account level; the coin-level
    // availableToWithdraw field is deprecated and returned as "" there.
    // walletBalance is deliberately not used: it includes margin already in use.
    const coin = account?.coin.find((item) => item.coin === market.marginCoin);
    const balance = nonEmpty(account?.totalAvailableBalance) ?? nonEmpty(coin?.availableToWithdraw);
    if (balance === undefined) throw new Error('Bybit available balance is unavailable');
    return balance;
  }

  public async getMaximumOpenableQuantity(market: BitgetMarket, _direction: 'long' | 'short'): Promise<string> {
    const info = await this.instrument(market);
    // Entries are market orders, which Bybit caps separately from limit orders.
    return nonEmpty(info.lotSizeFilter.maxMktOrderQty) ?? info.lotSizeFilter.maxOrderQty;
  }

  public async getContractConfig(market: BitgetMarket): Promise<BitgetContractConfig> {
    const info = await this.instrument(market);
    return {
      sizeMultiplier: info.lotSizeFilter.qtyStep,
      volumePlace: decimalPlaces(info.lotSizeFilter.qtyStep),
      pricePlace: decimalPlaces(info.priceFilter.tickSize)
    };
  }

  public async getMarkPrice(market: BitgetMarket): Promise<string> {
    const result = await this.get<{ readonly list: readonly { readonly symbol: string; readonly markPrice: string }[] }>(
      `/v5/market/tickers?category=linear&symbol=${encodeURIComponent(market.symbol)}`
    );
    const price = result.list.find((item) => item.symbol === market.symbol)?.markPrice;
    if (price === undefined) throw new Error('Bybit mark price is unavailable');
    return price;
  }

  public async placeMarketEntry(order: BitgetMarketEntry): Promise<{ readonly orderId: string }> {
    const result = await this.post<OrderResult>('/v5/order/create', {
      category: 'linear', symbol: order.symbol, side: titleCase(order.side), orderType: 'Market',
      qty: order.size, timeInForce: 'IOC', positionIdx: positionIndex(order.side),
      orderLinkId: order.clientOid
    });
    return result;
  }

  public async getOrderDetail(market: BitgetMarket, orderId: string): Promise<BitgetOrderDetail> {
    const result = await this.get<{ readonly list: readonly RealtimeOrder[] }>(
      `/v5/order/realtime?category=linear&symbol=${encodeURIComponent(market.symbol)}&orderId=${encodeURIComponent(orderId)}`
    );
    const order = result.list[0];
    if (order === undefined) throw new Error('Bybit order detail is unavailable');
    return {
      state: bybitState(order.orderStatus, order.cumExecQty),
      baseVolume: order.cumExecQty || '0'
    };
  }

  public async placeExitPlan(plan: BitgetExitPlan): Promise<{ readonly orderId: string }> {
    const isLong = plan.holdSide === 'long';
    if (plan.planType === 'profit_plan') {
      // A take-profit sits on the profitable side of the book, so a resting
      // reduce-only limit works and stays clear of the 10-per-symbol cap on
      // conditional orders, leaving those for stop-losses.
      return this.post<OrderResult>('/v5/order/create', {
        category: 'linear', symbol: plan.symbol, side: isLong ? 'Sell' : 'Buy', orderType: 'Limit',
        qty: plan.size, price: plan.triggerPrice, timeInForce: 'GTC',
        reduceOnly: true, positionIdx: isLong ? 1 : 2, orderLinkId: plan.clientOid
      });
    }
    // A stop-loss is on the losing side: a limit there would fill at once, so it
    // has to be a conditional order that waits for the trigger.
    return this.post<OrderResult>('/v5/order/create', {
      category: 'linear', symbol: plan.symbol, side: isLong ? 'Sell' : 'Buy', orderType: 'Market',
      qty: plan.size, triggerPrice: plan.triggerPrice,
      triggerDirection: triggerDirection(plan.planType, isLong), triggerBy: 'MarkPrice',
      // In hedge mode positionIdx names the position being closed, not the order side:
      // a long (idx 1) is closed with Sell on idx 1. Using the opposite index leaves
      // a reduce-only order that can never close anything.
      reduceOnly: true, positionIdx: isLong ? 1 : 2, orderLinkId: plan.clientOid
    });
  }

  public async cancelExitPlans(request: BitgetCancelExitPlans): Promise<BitgetCancelExitPlansResult> {
    const successList: { orderId: string; clientOid: string }[] = [];
    const failureList: { orderId: string; clientOid: string; errorMsg: string }[] = [];
    for (const item of request.orderIdList) {
      const orderId = item.orderId;
      const clientOid = item.clientOid ?? orderId ?? '';
      try {
        await this.post(
          '/v5/order/cancel',
          { category: 'linear', symbol: request.symbol, orderId, orderLinkId: item.clientOid },
          [BYBIT_ORDER_NOT_EXISTS]
        );
        successList.push({ orderId: orderId ?? '', clientOid });
      } catch (error) {
        failureList.push({
          orderId: orderId ?? '',
          clientOid,
          ...(error instanceof BybitRequestError && error.retCode !== undefined ? { errorCode: String(error.retCode) } : {}),
          errorMsg: error instanceof Error ? error.message : String(error)
        });
      }
    }
    return { successList, failureList };
  }

  public async getStopOrderCapacity(market: BitgetMarket): Promise<{ readonly used: number; readonly limit: number }> {
    const orders = await this.listOrders(0, market.symbol);
    const used = orders.filter((order) => nonEmpty(order.stopOrderType) !== undefined && order.orderStatus === 'Untriggered').length;
    return { used, limit: BYBIT_MAX_CONDITIONAL_ORDERS_PER_SYMBOL };
  }

  public async closePosition(market: BitgetMarket, direction: 'long' | 'short', size: string): Promise<void> {
    const isLong = direction === 'long';
    await this.post<OrderResult>('/v5/order/create', {
      category: 'linear', symbol: market.symbol, side: isLong ? 'Sell' : 'Buy', orderType: 'Market',
      qty: size, timeInForce: 'IOC', reduceOnly: true, positionIdx: isLong ? 1 : 2
    });
  }

  /** Open (untriggered or working) orders, including conditional TP/SL orders. */
  public async getPendingExitPlans(): Promise<readonly BitgetPendingExitPlan[]> {
    const orders = await this.listOrders(0);
    return orders.map((order) => ({
      orderId: order.orderId, clientOid: order.orderLinkId, size: order.qty,
      planStatus: order.orderStatus, cTime: '', uTime: order.updatedTime ?? ''
    }));
  }

  /**
   * Raw Bybit order records for stream recovery: recently closed orders (to catch
   * TP/SL fills missed while disconnected) followed by open ones, oldest first.
   * Each record keeps orderStatus, cumExecQty and updatedTime for the reconciler.
   */
  public async getRecoveryOrders(): Promise<readonly RealtimeOrder[]> {
    const [closed, open] = await Promise.all([this.listOrders(1), this.listOrders(0)]);
    return [...closed, ...open].sort((left, right) => Number(left.updatedTime ?? 0) - Number(right.updatedTime ?? 0));
  }

  /** Switches USDT linear contracts to hedge mode, which positionIdx 1/2 requires. */
  public async enableHedgeMode(): Promise<void> {
    try {
      await this.post('/v5/position/switch-mode', { category: 'linear', coin: 'USDT', mode: 3 });
    } catch (error) {
      if (error instanceof BybitRequestError && error.retCode === POSITION_MODE_NOT_MODIFIED) return;
      throw error;
    }
  }

  private async listOrders(openOnly: 0 | 1, symbol?: string): Promise<readonly RealtimeOrder[]> {
    const orders: RealtimeOrder[] = [];
    let cursor = '';
    for (let page = 0; page < MAX_RECOVERY_PAGES; page += 1) {
      const result = await this.get<{ readonly list: readonly RealtimeOrder[]; readonly nextPageCursor?: string }>(
        `/v5/order/realtime?category=linear&${symbol === undefined ? 'settleCoin=USDT' : `symbol=${encodeURIComponent(symbol)}`}&openOnly=${openOnly}&limit=${RECOVERY_PAGE_LIMIT}`
          + (cursor.length > 0 ? `&cursor=${encodeURIComponent(cursor)}` : '')
      );
      orders.push(...result.list);
      cursor = result.nextPageCursor ?? '';
      if (cursor.length === 0 || result.list.length === 0) break;
    }
    return orders;
  }

  private async instrument(market: BitgetMarket): Promise<InstrumentInfo> {
    const result = await this.get<{ readonly list: readonly InstrumentInfo[] }>(
      `/v5/market/instruments-info?category=linear&symbol=${encodeURIComponent(market.symbol)}`
    );
    const info = result.list[0];
    if (info === undefined) throw new Error('Bybit instrument configuration is unavailable');
    return info;
  }

  private async get<T>(path: string): Promise<T> { return this.request<T>('GET', path); }
  /** `expectedRetCodes` still throw, but are not logged: the caller handles them as a normal outcome. */
  private async post<T>(path: string, body: object, expectedRetCodes: readonly number[] = []): Promise<T> {
    return this.request<T>('POST', path, JSON.stringify(body), expectedRetCodes);
  }

  private async request<T>(method: 'GET' | 'POST', path: string, body = '', expectedRetCodes: readonly number[] = []): Promise<T> {
    const timestamp = String(this.now());
    const query = path.includes('?') ? path.slice(path.indexOf('?') + 1) : '';
    const signature = createHmac('sha256', this.credentials.apiSecret)
      .update(`${timestamp}${this.credentials.apiKey}${this.recvWindow}${body || query}`)
      .digest('hex');
    const response = await this.fetch(`${this.baseUrl.replace(/\/$/, '')}${path}`, {
      method,
      headers: {
        'X-BAPI-API-KEY': this.credentials.apiKey,
        'X-BAPI-SIGN': signature,
        'X-BAPI-SIGN-TYPE': '2',
        'X-BAPI-TIMESTAMP': timestamp,
        'X-BAPI-RECV-WINDOW': this.recvWindow,
        'Content-Type': 'application/json'
      },
      ...(body.length === 0 ? {} : { body })
    });
    let payload: Partial<BybitEnvelope<T>>;
    try {
      payload = await response.json() as BybitEnvelope<T>;
    } catch {
      payload = {};
    }
    if (!response.ok || payload.retCode !== 0) {
      const expected = response.ok && payload.retCode !== undefined && expectedRetCodes.includes(payload.retCode);
      if (expected) throw new BybitRequestError(`Bybit request failed: ${payload.retMsg ?? ''}`, payload.retCode);
      writeBybitDiagnostic({
        event: 'rest-failure', method, path,
        httpStatus: response.status,
        retCode: payload.retCode,
        retMsg: payload.retMsg
      });
      console.error('[Bybit REST] request failed', {
        method,
        path,
        httpStatus: response.status,
        retCode: payload.retCode,
        retMsg: payload.retMsg
      });
      throw new BybitRequestError(`Bybit request failed: ${payload.retMsg || `HTTP ${response.status}`}`, payload.retCode);
    }
    return payload.result as T;
  }
}

function titleCase(value: 'buy' | 'sell'): 'Buy' | 'Sell' { return value === 'buy' ? 'Buy' : 'Sell'; }
function positionIndex(side: 'buy' | 'sell'): 1 | 2 { return side === 'buy' ? 1 : 2; }
function triggerDirection(planType: 'profit_plan' | 'loss_plan', isLong: boolean): 1 | 2 {
  return planType === 'profit_plan' ? (isLong ? 1 : 2) : (isLong ? 2 : 1);
}
function decimalPlaces(value: string): number {
  const fraction = value.split('.')[1];
  return fraction === undefined ? 0 : fraction.replace(/0+$/, '').length;
}
function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value.trim().length === 0 ? undefined : value;
}
function bybitState(value: string, cumExecQty: string): BitgetOrderDetail['state'] {
  if (value === 'Filled') return 'filled';
  // A market IOC entry that only partly fills ends as PartiallyFilledCanceled.
  // The filled part is a real position and still needs its TP/SL.
  if (value === 'PartiallyFilledCanceled') return Number(cumExecQty) > 0 ? 'filled' : 'canceled';
  if (value === 'Cancelled' || value === 'Rejected' || value === 'Deactivated') return 'canceled';
  if (value === 'PartiallyFilled') return 'partially_filled';
  return 'live';
}
