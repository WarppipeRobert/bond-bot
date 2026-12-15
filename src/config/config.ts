export interface AppConfig {
  readonly accountDispatchConcurrency: number;
  readonly bybitEnvironment: 'demo' | 'testnet' | 'mainnet';
  readonly credentialEncryptionKey: string;
  readonly databaseUrl: string;
  readonly port: number;
  readonly processRole: 'all' | 'gateway' | 'bitget-worker' | 'bybit-worker';
  readonly redisUrl: string;
  readonly telegramAllowedUserNames: readonly string[];
  readonly telegramBotToken: string;
  readonly tradingViewAllowedIps: readonly string[];
  readonly trustProxyHops: number;
  readonly webhookSecret: string;
}

export function loadConfig(environment: NodeJS.ProcessEnv): AppConfig {
  return {
    accountDispatchConcurrency: optionalPositiveInteger(environment, 'ACCOUNT_DISPATCH_CONCURRENCY', 5),
    bybitEnvironment: bybitEnvironment(environment),
    credentialEncryptionKey: requireCredentialEncryptionKey(environment),
    databaseUrl: requireValue(environment, 'DATABASE_URL'),
    port: Number(environment.PORT ?? '3000'),
    processRole: processRole(environment),
    redisUrl: requireValue(environment, 'REDIS_URL'),
    telegramAllowedUserNames: requireValue(environment, 'TELEGRAM_ALLOWED_USER_NAMES').split(',').map((id) => id.trim()).filter(Boolean),
    telegramBotToken: requireValue(environment, 'TELEGRAM_BOT_TOKEN'),
    tradingViewAllowedIps: requireValue(environment, 'TRADINGVIEW_ALLOWED_IPS').split(','),
    trustProxyHops: Number(environment.TRUST_PROXY_HOPS ?? '0'),
    webhookSecret: requireValue(environment, 'WEBHOOK_SECRET')
  };
}

function processRole(environment: NodeJS.ProcessEnv): AppConfig['processRole'] {
  const value = environment.PROCESS_ROLE ?? 'all';
  if (value !== 'all' && value !== 'gateway' && value !== 'bitget-worker' && value !== 'bybit-worker') {
    throw new Error('PROCESS_ROLE must be all, gateway, bitget-worker, or bybit-worker');
  }
  return value;
}

function bybitEnvironment(environment: NodeJS.ProcessEnv): AppConfig['bybitEnvironment'] {
  const value = environment.BYBIT_ENV ?? (environment.BYBIT_TESTNET === 'true' ? 'testnet' : 'demo');
  if (value !== 'demo' && value !== 'testnet' && value !== 'mainnet') {
    throw new Error('BYBIT_ENV must be demo, testnet, or mainnet');
  }
  return value;
}

function optionalPositiveInteger(environment: NodeJS.ProcessEnv, key: string, defaultValue: number): number {
  const value = environment[key];
  if (value === undefined || value.length === 0) return defaultValue;
  if (!/^\d+$/.test(value) || Number(value) < 1 || !Number.isSafeInteger(Number(value))) {
    throw new Error(`${key} must be a positive integer`);
  }
  return Number(value);
}

function requireCredentialEncryptionKey(environment: NodeJS.ProcessEnv): string {
  const key = requireValue(environment, 'CREDENTIAL_ENCRYPTION_KEY');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(key) || key.length % 4 !== 0) {
    throw new Error('CREDENTIAL_ENCRYPTION_KEY must be a base64-encoded 32-byte key');
  }
  const decoded = Buffer.from(key, 'base64');
  if (decoded.length !== 32 || decoded.toString('base64') !== key) {
    throw new Error('CREDENTIAL_ENCRYPTION_KEY must be a base64-encoded 32-byte key');
  }
  return key;
}

export function requireValue(environment: NodeJS.ProcessEnv, key: string): string {
  const value = environment[key];
  if (value === undefined || value.length === 0) {
    throw new Error(`Missing ${key}`);
  }
  return value;
}
