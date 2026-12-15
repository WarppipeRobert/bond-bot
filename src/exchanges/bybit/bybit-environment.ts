import type { ExchangeEnvironment } from '../../accounts/account-repository.js';
import { BYBIT_DEMO_API_URL, BYBIT_MAINNET_API_URL, BYBIT_TESTNET_API_URL } from './bybit-client.js';
import {
  BYBIT_DEMO_PRIVATE_WEBSOCKET_URL,
  BYBIT_MAINNET_PRIVATE_WEBSOCKET_URL,
  BYBIT_TESTNET_PRIVATE_WEBSOCKET_URL
} from './bybit-private-order-stream.js';

export function bybitApiUrl(environment: ExchangeEnvironment): string {
  if (environment === 'demo') return BYBIT_DEMO_API_URL;
  if (environment === 'testnet') return BYBIT_TESTNET_API_URL;
  return BYBIT_MAINNET_API_URL;
}

export function bybitWebSocketUrl(environment: ExchangeEnvironment): string {
  if (environment === 'demo') return BYBIT_DEMO_PRIVATE_WEBSOCKET_URL;
  if (environment === 'testnet') return BYBIT_TESTNET_PRIVATE_WEBSOCKET_URL;
  return BYBIT_MAINNET_PRIVATE_WEBSOCKET_URL;
}
