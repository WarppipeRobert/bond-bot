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
  readonly lotSizeFilter: { readonly qtyStep: string; readonly maxOrderQty: string };
  readonly priceFilter: { readonly tickSize: string };
}

interface OrderResult { readonly orderId: string; }

interface RealtimeOrder {
  readonly orderId: string;
  readonly orderLinkId: string;
  readonly orderStatus: string;
  readonly cumExecQty: string;
  readonly qty: string;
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
    const result = await this.get<{ readonly list: readonly { readonly coin: readonly { readonly coin: string; readonly walletBalance: string; readonly availableToWithdraw?: string }[] }[] }>(
      `/v5/account/wallet-balance?accountType=UNIFIED&coin=${encodeURIComponent(market.marginCoin)}`
    );
    const coin = result.list[0]?.coin.find((item) => item.coin === market.marginCoin);
    const balance = coin?.availableToWithdraw ?? coin?.walletBalance;
    if (balance === undefined) throw new Error('Bybit available balance is unavailable');
    return balance;
  }

  public async getMaximumOpenableQuantity(market: BitgetMarket, _direction: 'long' | 'short'): Promise<string> {
    const info = await this.instrument(market);
    return info.lotSizeFilter.maxOrderQty;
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
      state: bybitState(order.orderStatus),
      baseVolume: order.cumExecQty || '0'
    };
  }

  public async placeExitPlan(plan: BitgetExitPlan): Promise<{ readonly orderId: string }> {
    const isLong = plan.holdSide === 'long';
    return this.post<OrderResult>('/v5/order/create', {
      category: 'linear', symbol: plan.symbol, side: isLong ? 'Sell' : 'Buy', orderType: 'Market',
      qty: plan.size, triggerPrice: plan.triggerPrice,
      triggerDirection: triggerDirection(plan.planType, isLong), triggerBy: 'MarkPrice',
      reduceOnly: true, positionIdx: positionIndex(isLong ? 'sell' : 'buy'), orderLinkId: plan.clientOid
    });
  }

  public async cancelExitPlans(request: BitgetCancelExitPlans): Promise<BitgetCancelExitPlansResult> {
    const successList: { orderId: string; clientOid: string }[] = [];
    const failureList: { orderId: string; clientOid: string; errorMsg: string }[] = [];
    for (const item of request.orderIdList) {
      const orderId = item.orderId;
      const clientOid = item.clientOid ?? orderId ?? '';
      try {
        await this.post('/v5/order/cancel', { category: 'linear', symbol: request.symbol, orderId, orderLinkId: item.clientOid });
        successList.push({ orderId: orderId ?? '', clientOid });
      } catch (error) {
        failureList.push({ orderId: orderId ?? '', clientOid, errorMsg: error instanceof Error ? error.message : String(error) });
      }
    }
    return { successList, failureList };
  }

  public async getPendingExitPlans(): Promise<readonly BitgetPendingExitPlan[]> {
    const result = await this.get<{ readonly list: readonly RealtimeOrder[] }>(
      '/v5/order/realtime?category=linear&settleCoin=USDT&openOnly=1'
    );
    return result.list.map((order) => ({
      orderId: order.orderId, clientOid: order.orderLinkId, size: order.qty,
      planStatus: order.orderStatus, cTime: '', uTime: ''
    }));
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
  private async post<T>(path: string, body: object): Promise<T> { return this.request<T>('POST', path, JSON.stringify(body)); }

  private async request<T>(method: 'GET' | 'POST', path: string, body = ''): Promise<T> {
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
    const payload = await response.json() as BybitEnvelope<T>;
    if (!response.ok || payload.retCode !== 0) {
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
      throw new Error(`Bybit request failed: ${payload.retMsg || `HTTP ${response.status}`}`);
    }
    return payload.result;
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
function bybitState(value: string): BitgetOrderDetail['state'] {
  if (value === 'Filled') return 'filled';
  if (value === 'Cancelled' || value === 'Rejected' || value === 'Deactivated') return 'canceled';
  if (value === 'PartiallyFilled') return 'partially_filled';
  return 'live';
}
