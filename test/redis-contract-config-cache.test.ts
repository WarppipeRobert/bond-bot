import { describe, expect, it, vi } from 'vitest';
import { RedisContractConfigCache } from '../src/cache/redis-contract-config-cache.js';
import type { BitgetMarket } from '../src/exchanges/bitget/bitget-client.js';

describe('RedisContractConfigCache', () => {
  const market: BitgetMarket = {
    symbol: 'ETHUSDT',
    productType: 'USDT-FUTURES',
    marginCoin: 'USDT'
  };

  it('fetches from client API and stores in Redis on cache miss', async () => {
    const redis = {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockResolvedValue('OK')
    };
    const client = {
      getContractConfig: vi.fn().mockResolvedValue({ sizeMultiplier: '0.005', volumePlace: 3, pricePlace: 2 })
    };
    const cache = new RedisContractConfigCache(redis as any);

    const result = await cache.getContractConfig(market, client as any);

    expect(result).toEqual({ sizeMultiplier: '0.005', volumePlace: 3, pricePlace: 2 });
    expect(redis.get).toHaveBeenCalledWith('bitget:contract_config:ETHUSDT');
    expect(client.getContractConfig).toHaveBeenCalledWith(market);
    expect(redis.set).toHaveBeenCalledWith(
      'bitget:contract_config:ETHUSDT',
      JSON.stringify({ sizeMultiplier: '0.005', volumePlace: 3, pricePlace: 2 }),
      'EX',
      86400
    );
  });

  it('returns cached config without calling client API on cache hit', async () => {
    const redis = {
    get: vi.fn().mockResolvedValue(JSON.stringify({ sizeMultiplier: '0.001', volumePlace: 3, pricePlace: 2 })),
      set: vi.fn()
    };
    const client = {
      getContractConfig: vi.fn()
    };
    const cache = new RedisContractConfigCache(redis as any);

    const result = await cache.getContractConfig(market, client as any);

    expect(result).toEqual({ sizeMultiplier: '0.001', volumePlace: 3, pricePlace: 2 });
    expect(client.getContractConfig).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('refreshes a cache entry created before price precision was stored', async () => {
    const redis = {
      get: vi.fn().mockResolvedValue(JSON.stringify({ sizeMultiplier: '0.01', volumePlace: 2 })),
      set: vi.fn().mockResolvedValue('OK')
    };
    const client = {
      getContractConfig: vi.fn().mockResolvedValue({ sizeMultiplier: '0.01', volumePlace: 2, pricePlace: 2 })
    };
    const cache = new RedisContractConfigCache(redis as any);

    await expect(cache.getContractConfig(market, client as any)).resolves.toEqual({
      sizeMultiplier: '0.01', volumePlace: 2, pricePlace: 2
    });
    expect(client.getContractConfig).toHaveBeenCalledWith(market);
  });

  it('falls back to client API if Redis throws an error', async () => {
    const redis = {
      get: vi.fn().mockRejectedValue(new Error('Redis connection error')),
      set: vi.fn().mockRejectedValue(new Error('Redis set error'))
    };
    const client = {
      getContractConfig: vi.fn().mockResolvedValue({ sizeMultiplier: '0.01', volumePlace: 2, pricePlace: 2 })
    };
    const cache = new RedisContractConfigCache(redis as any);

    const result = await cache.getContractConfig(market, client as any);

    expect(result).toEqual({ sizeMultiplier: '0.01', volumePlace: 2, pricePlace: 2 });
    expect(client.getContractConfig).toHaveBeenCalledWith(market);
  });
});

describe('RedisContractConfigCache namespaces', () => {
  it('keeps each exchange in its own key so size steps never leak across exchanges', async () => {
    const store = new Map<string, string>();
    const redis = {
      get: async (key: string) => store.get(key) ?? null,
      set: async (key: string, value: string) => { store.set(key, value); return 'OK' as const; }
    };
    const market = { symbol: 'BTCUSDT', productType: 'USDT-FUTURES', marginCoin: 'USDT' } as const;
    const bitget = { sizeMultiplier: '0.0001', volumePlace: 4, pricePlace: 1 };
    const bybit = { sizeMultiplier: '0.001', volumePlace: 3, pricePlace: 1 };

    await new RedisContractConfigCache(redis as never, 'bitget').getContractConfig(market, { getContractConfig: async () => bitget });
    const result = await new RedisContractConfigCache(redis as never, 'bybit-demo')
      .getContractConfig(market, { getContractConfig: async () => bybit });

    expect(result).toEqual(bybit);
    expect([...store.keys()].sort()).toEqual(['bitget:contract_config:BTCUSDT', 'bybit-demo:contract_config:BTCUSDT']);
  });
});
