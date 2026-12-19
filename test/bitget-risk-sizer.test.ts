import { describe, expect, it } from 'vitest';
import { BitgetRiskSizer, NO_AVAILABLE_BALANCE_MESSAGE } from '../src/risk/bitget-risk-sizer.js';
import type { BitgetMarket } from '../src/exchanges/bitget/bitget-client.js';

class FakeRiskClient {
  readonly availableRequests: BitgetMarket[] = [];
  readonly capacityRequests: Array<{ market: BitgetMarket; direction: 'long' | 'short' }> = [];
  readonly contractRequests: BitgetMarket[] = [];

  public constructor(
    private readonly availableBalances: string[],
    private readonly maximumOpenableQuantity: string,
    private readonly contract = { sizeMultiplier: '0.005', volumePlace: 3, pricePlace: 2 }
  ) {}

  public async getAvailableBalance(market: BitgetMarket): Promise<string> {
    this.availableRequests.push(market);
    return this.availableBalances.shift() ?? '0';
  }

  public async getMaximumOpenableQuantity(
    market: BitgetMarket,
    direction: 'long' | 'short'
  ): Promise<string> {
    this.capacityRequests.push({ market, direction });
    return this.maximumOpenableQuantity;
  }

  public async getContractConfig(market: BitgetMarket): Promise<{ sizeMultiplier: string; volumePlace: number; pricePlace: number }> {
    this.contractRequests.push(market);
    return this.contract;
  }
}

const market: BitgetMarket = { symbol: 'ETHUSDT', productType: 'USDT-FUTURES', marginCoin: 'USDT' };

describe('BitgetRiskSizer', () => {
  it('uses the current available balance and floors the risk size to the contract multiplier', async () => {
    const client = new FakeRiskClient(['1000', '500'], '100');
    const sizer = new BitgetRiskSizer(client);
    const request = { market, direction: 'short' as const, riskPercent: '1.5', entryPrice: '2000', stopLoss: '1977.8' };

    await expect(sizer.size(request)).resolves.toBe('0.675');
    await expect(sizer.size(request)).resolves.toBe('0.335');

    expect(client.availableRequests).toEqual([market, market]);
    expect(client.contractRequests).toEqual([market, market]);
    expect(client.capacityRequests).toEqual([
      { market, direction: 'short' },
      { market, direction: 'short' }
    ]);
  });

  it('tells the user to fund the account when no balance is available', async () => {
    const sizer = new BitgetRiskSizer(new FakeRiskClient(['0'], '100'));

    await expect(sizer.size({ market, direction: 'long', riskPercent: '1', entryPrice: '2000', stopLoss: '1990' }))
      .rejects.toThrow(NO_AVAILABLE_BALANCE_MESSAGE);
    expect(NO_AVAILABLE_BALANCE_MESSAGE).not.toMatch(/bitget/i);
  });

  it('rejects a contract-quantized risk size above Bitget maximum opening capacity', async () => {
    const client = new FakeRiskClient(['1000'], '0.67');
    const sizer = new BitgetRiskSizer(client);

    await expect(sizer.size({
      market,
      direction: 'long',
      riskPercent: '1.5',
      entryPrice: '2000',
      stopLoss: '1977.8'
    })).rejects.toThrow('maximum opening capacity');
  });
});
