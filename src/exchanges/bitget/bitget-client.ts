import { createHmac } from 'node:crypto';
import type { BitgetCredentials } from '../../accounts/account-service.js';

export interface BitgetMarket {
  readonly symbol: string;
  readonly productType: 'USDT-FUTURES';
  readonly marginCoin: 'USDT';
}

export interface BitgetMarketEntry extends BitgetMarket {
  readonly marginMode: 'crossed' | 'isolated';
  readonly size: string;
  readonly side: 'buy' | 'sell';
  readonly tradeSide: 'open';
  readonly orderType: 'market';
  readonly clientOid: string;
}

export interface BitgetExitPlan extends BitgetMarket {
  readonly planType: 'profit_plan' | 'loss_plan';
  readonly triggerPrice: string;
  readonly triggerType: 'mark_price';
  readonly executePrice: '0';
  readonly holdSide: 'long' | 'short';
  readonly size: string;
  readonly clientOid: string;
}

export type BitgetPlanOrderIdentifier =
  | { readonly orderId: string; readonly clientOid?: string }
  | { readonly orderId?: never; readonly clientOid: string };

export interface BitgetCancelExitPlans extends BitgetMarket {
  readonly planType: 'profit_plan' | 'loss_plan';
  readonly orderIdList: readonly BitgetPlanOrderIdentifier[];
}

export interface BitgetCancelledPlan {
  readonly orderId: string;
  readonly clientOid: string;
}

export interface BitgetFailedPlanCancellation extends BitgetCancelledPlan {
  readonly errorCode?: string;
  readonly errorMsg?: string;
}

export interface BitgetCancelExitPlansResult {
  readonly successList: readonly BitgetCancelledPlan[];
  readonly failureList: readonly BitgetFailedPlanCancellation[];
}

export interface BitgetContractConfig {
  readonly sizeMultiplier: string;
  readonly volumePlace: number;
  readonly pricePlace: number;
}

export interface BitgetPendingExitPlan {
  readonly orderId: string;
  readonly clientOid: string;
  readonly size: string;
  readonly planStatus: string;
  readonly cTime: string;
  readonly uTime: string;
}

export interface BitgetPendingExitPlanClient {
  getPendingExitPlans(): Promise<readonly unknown[]>;
}

export interface BitgetTradingClient {
  setPositionMode?(productType?: string, posMode?: string): Promise<void>;
  getAvailableBalance(market: BitgetMarket): Promise<string>;
  getMaximumOpenableQuantity(market: BitgetMarket, direction: 'long' | 'short'): Promise<string>;
  getContractConfig(market: BitgetMarket): Promise<BitgetContractConfig>;
  getMarkPrice(market: BitgetMarket): Promise<string>;
  placeMarketEntry(order: BitgetMarketEntry): Promise<{ readonly orderId: string }>;
  getOrderDetail(market: BitgetMarket, orderId: string): Promise<BitgetOrderDetail>;
  placeExitPlan(plan: BitgetExitPlan): Promise<{ readonly orderId: string }>;
  cancelExitPlans(request: BitgetCancelExitPlans): Promise<BitgetCancelExitPlansResult>;
  /** How many stop-loss (conditional) orders the symbol holds, against the exchange's cap. */
  getStopOrderCapacity?(market: BitgetMarket): Promise<{ readonly used: number; readonly limit: number }>;
  /** Closes part of a position at market, reduce-only. */
  closePosition?(market: BitgetMarket, direction: 'long' | 'short', size: string): Promise<void>;
}

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

interface BitgetResponse<T> {
  readonly code: string;
  readonly msg?: string;
  readonly data: T;
}

interface BitgetAccount {
  readonly posMode: string;
  readonly available: string;
}

interface BitgetMaximumOpenableQuantity {
  readonly maxOpen: string;
}

export interface BitgetOrderDetail {
  readonly state: 'live' | 'partially_filled' | 'filled' | 'canceled';
  readonly baseVolume: string;
}

interface BitgetOrderResponse {
  readonly orderId: string;
}

interface BitgetContractResponse {
  readonly symbol: string;
  readonly sizeMultiplier: string;
  readonly volumePlace: string;
  readonly pricePlace: string;
}

interface BitgetMarketPriceResponse {
  readonly symbol: string;
  readonly markPrice: string;
}

interface BitgetPendingExitPlanResponse {
  readonly entrustedList: readonly BitgetPendingExitPlan[];
  readonly endId?: string;
}

export class BitgetClient implements BitgetTradingClient {
  public constructor(
    private readonly credentials: BitgetCredentials,
    private readonly fetch: FetchLike = globalThis.fetch.bind(globalThis),
    private readonly baseUrl = 'https://api.bitget.com',
    private readonly now: () => number = Date.now
  ) {}

  public async setPositionMode(productType = 'USDT-FUTURES', posMode = 'hedge_mode'): Promise<void> {
    try {
      await this.post('/api/v2/mix/account/set-position-mode', { productType, posMode });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (!msg.toLowerCase().includes('already') && !msg.toLowerCase().includes('unchanged')) {
        throw error;
      }
    }
  }

  public async getAvailableBalance(market: BitgetMarket): Promise<string> {
    const account = await this.get<BitgetAccount>(
      `/api/v2/mix/account/account?symbol=${encodeURIComponent(market.symbol)}&productType=${encodeURIComponent(market.productType)}&marginCoin=${encodeURIComponent(market.marginCoin)}`
    );
    return account.available;
  }

  public async getMaximumOpenableQuantity(
    market: BitgetMarket,
    direction: 'long' | 'short'
  ): Promise<string> {
    const result = await this.get<BitgetMaximumOpenableQuantity>(
      `/api/v2/mix/account/max-open?symbol=${encodeURIComponent(market.symbol)}&productType=${encodeURIComponent(market.productType)}&marginCoin=${encodeURIComponent(market.marginCoin)}&posSide=${direction}&orderType=market`
    );
    return result.maxOpen;
  }

  public async getContractConfig(market: BitgetMarket): Promise<BitgetContractConfig> {
    const contracts = await this.get<readonly BitgetContractResponse[]>(
      `/api/v2/mix/market/contracts?productType=${encodeURIComponent(market.productType)}&symbol=${encodeURIComponent(market.symbol)}`
    );
    const contract = contracts.find((candidate) => candidate.symbol === market.symbol);
    if (contract === undefined) throw new Error('Bitget contract configuration is unavailable');
    const volumePlace = Number(contract.volumePlace);
    const pricePlace = Number(contract.pricePlace);
    if (!Number.isInteger(volumePlace) || volumePlace < 0 || !Number.isInteger(pricePlace) || pricePlace < 0) {
      throw new Error('Bitget contract precision is invalid');
    }
    return { sizeMultiplier: contract.sizeMultiplier, volumePlace, pricePlace };
  }

  public async getMarkPrice(market: BitgetMarket): Promise<string> {
    const prices = await this.get<readonly BitgetMarketPriceResponse[]>(
      `/api/v2/mix/market/symbol-price?productType=${encodeURIComponent(market.productType)}&symbol=${encodeURIComponent(market.symbol)}`
    );
    const price = prices.find((candidate) => candidate.symbol === market.symbol)?.markPrice;
    if (price === undefined || !/^\d+(?:\.\d+)?$/.test(price) || Number(price) <= 0) {
      throw new Error('Bitget mark price is unavailable');
    }
    return price;
  }

  public async placeMarketEntry(order: BitgetMarketEntry): Promise<{ readonly orderId: string }> {
    return this.post<BitgetOrderResponse>('/api/v2/mix/order/place-order', order);
  }

  public async getOrderDetail(market: BitgetMarket, orderId: string): Promise<BitgetOrderDetail> {
    return this.get<BitgetOrderDetail>(
      `/api/v2/mix/order/detail?symbol=${encodeURIComponent(market.symbol)}&productType=${encodeURIComponent(market.productType)}&orderId=${encodeURIComponent(orderId)}`
    );
  }

  public async placeExitPlan(plan: BitgetExitPlan): Promise<{ readonly orderId: string }> {
    return this.post<BitgetOrderResponse>('/api/v2/mix/order/place-tpsl-order', plan);
  }

  public async cancelExitPlans(request: BitgetCancelExitPlans): Promise<BitgetCancelExitPlansResult> {
    return this.post<BitgetCancelExitPlansResult>(
      '/api/v2/mix/order/cancel-plan-order',
      request
    );
  }

  public async getPendingExitPlans(): Promise<readonly BitgetPendingExitPlan[]> {
    const plans: BitgetPendingExitPlan[] = [];
    let idLessThan: string | undefined;
    do {
      const path = '/api/v2/mix/order/orders-plan-pending'
        + '?planType=profit_loss&productType=USDT-FUTURES&limit=100'
        + (idLessThan === undefined ? '' : `&idLessThan=${encodeURIComponent(idLessThan)}`);
      const page = await this.get<BitgetPendingExitPlanResponse>(path);
      const entrustedList = page.entrustedList ?? [];
      plans.push(...entrustedList);
      const nextId = entrustedList.length === 100 ? page.endId : undefined;
      idLessThan = nextId !== undefined && nextId !== idLessThan ? nextId : undefined;
    } while (idLessThan !== undefined);
    return plans;
  }

  private async get<T>(path: string): Promise<T> {
    return this.request<T>('GET', path);
  }

  private async post<T>(path: string, body: object): Promise<T> {
    return this.request<T>('POST', path, JSON.stringify(body));
  }

  private async request<T>(method: 'GET' | 'POST', path: string, body = ''): Promise<T> {
    const timestamp = String(this.now());
    const signature = createHmac('sha256', this.credentials.apiSecret)
      .update(`${timestamp}${method}${path}${body}`)
      .digest('base64');
    const response = await this.fetch(`${this.baseUrl.replace(/\/$/, '')}${path}`, {
      method,
      headers: {
        'ACCESS-KEY': this.credentials.apiKey,
        'ACCESS-SIGN': signature,
        'ACCESS-PASSPHRASE': this.credentials.passphrase,
        'ACCESS-TIMESTAMP': timestamp,
        'Content-Type': 'application/json',
        locale: 'en-US'
      },
      ...(body.length === 0 ? {} : { body })
    });
    const payload = await response.json() as BitgetResponse<T>;
    const codeStr = String(payload.code ?? '');
    if (!response.ok || (codeStr !== '00000' && codeStr !== '0')) {
      const msg = payload.msg ?? `HTTP ${response.status}`;
      throw new Error(`Bitget request failed: ${msg}`);
    }
    return payload.data;
  }
}
