import type { Redis } from 'ioredis';
import type { BitgetContractConfig, BitgetMarket, BitgetTradingClient } from '../exchanges/bitget/bitget-client.js';

export class RedisContractConfigCache {
  public static readonly TTL_SECONDS = 86400; // 24 hours

  /**
   * @param namespace exchange name used in the key: Bitget and Bybit have
   * different size steps for the same symbol, so they must not share entries.
   */
  public constructor(
    private readonly redis: Pick<Redis, 'get' | 'set'>,
    private readonly namespace: string = 'bitget'
  ) {}

  public async getContractConfig(
    market: BitgetMarket,
    client: Pick<BitgetTradingClient, 'getContractConfig'>
  ): Promise<BitgetContractConfig> {
    const key = `${this.namespace}:contract_config:${market.symbol}`;
    try {
      const cached = await this.redis.get(key);
      if (cached) {
        const parsed = JSON.parse(cached) as BitgetContractConfig;
        if (
          typeof parsed.sizeMultiplier === 'string'
          && typeof parsed.volumePlace === 'number'
          && typeof parsed.pricePlace === 'number'
        ) {
          return parsed;
        }
      }
    } catch {
      // Fallback to client fetch if Redis get fails
    }

    const config = await client.getContractConfig(market);

    try {
      await this.redis.set(key, JSON.stringify(config), 'EX', RedisContractConfigCache.TTL_SECONDS);
    } catch {
      // Ignore cache write errors
    }

    return config;
  }
}
