import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/config.js';

describe('loadConfig', () => {
  it('uses zero trusted proxy hops by default', () => {
    const config = loadConfig({
      WEBHOOK_SECRET: 'secret',
      REDIS_URL: 'redis://localhost:6379',
      DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/bond_bot',
      TRADINGVIEW_ALLOWED_IPS: '52.89.214.238',
      CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
      TELEGRAM_ALLOWED_USER_NAMES: '101,202',
      TELEGRAM_BOT_TOKEN: 'test-token'
    });

    expect(config.trustProxyHops).toBe(0);
    expect(config.bybitEnvironment).toBe('demo');
    expect(config.telegramAllowedUserNames).toEqual(['101', '202']);
  });

  it('uses five concurrent account workflows by default', () => {
    const config = loadConfig({
      WEBHOOK_SECRET: 'secret',
      REDIS_URL: 'redis://localhost:6379',
      DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/bond_bot',
      TRADINGVIEW_ALLOWED_IPS: '52.89.214.238',
      CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
      TELEGRAM_ALLOWED_USER_NAMES: '101',
      TELEGRAM_BOT_TOKEN: 'test-token'
    });

    expect(config.accountDispatchConcurrency).toBe(5);
  });

  it('parses the Bybit testnet flag', () => {
    const config = loadConfig({
      WEBHOOK_SECRET: 'secret', REDIS_URL: 'redis://localhost:6379',
      DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/bond_bot',
      TRADINGVIEW_ALLOWED_IPS: '52.89.214.238',
      CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
      TELEGRAM_ALLOWED_USER_NAMES: '101', TELEGRAM_BOT_TOKEN: 'test-token',
      BYBIT_TESTNET: 'true'
    });
    expect(config.bybitEnvironment).toBe('testnet');
  });
});
