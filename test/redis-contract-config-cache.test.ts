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
