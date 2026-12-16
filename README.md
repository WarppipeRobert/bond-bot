# Bond Bot

TradingView webhook service that receives alerts, stores them in PostgreSQL, publishes signals via Redis, and executes market entries with TP/SL plans on Bitget USDT-M futures for multiple exchange accounts. Each account owner manages their own connection through a Telegram bot and receives execution notifications.

## Local setup

1. `cp .env.example .env`, then fill in all required values (see [Environment variables](#environment-variables)).
2. `docker compose up -d`
3. `npm install`
4. `npm run dev`

Run type-checking and tests with `npm run typecheck` and `npm test`.

## Environment variables

| Variable | Required | Description |
|---|---|---|
| `WEBHOOK_SECRET` | ✅ | Shared secret included in every TradingView alert body |
| `DATABASE_URL` | ✅ | PostgreSQL connection string |
| `REDIS_URL` | ✅ | Redis connection string |
| `CREDENTIAL_ENCRYPTION_KEY` | ✅ | Base64-encoded 32-byte key used to encrypt stored Bitget API credentials |
| `TELEGRAM_BOT_TOKEN` | ✅ | Token for the Telegram bot (from BotFather) |
| `TELEGRAM_ALLOWED_USER_NAMES` | ✅ | Comma-separated list of Telegram usernames allowed to use the bot (e.g. `alice,bob`) |
| `TRADINGVIEW_ALLOWED_IPS` | ✅ | Comma-separated list of TradingView server IPs that may POST to `/webhook` |
| `PORT` | — | HTTP server port (default `3000`) |
| `TRUST_PROXY_HOPS` | — | Number of trusted reverse-proxy hops in front of the service (default `0`; set to `1` if behind one trusted reverse proxy) |
| `ACCOUNT_DISPATCH_CONCURRENCY` | — | Maximum number of accounts executing a signal concurrently (default `5`) |
| `TELEGRAM_ADMIN_USER_NAMES` | — | Comma-separated Telegram usernames allowed to register strategies with `/add_strategy` and `/remove_strategy`. Admins can also use every user command |

## Telegram bot

Only usernames listed in `TELEGRAM_ALLOWED_USER_NAMES` can use the bot. Each user manages their own Bitget accounts independently.

| Command | Description |
|---|---|
| `/start` | Show help and confirm authorization |
| `/connect <account-name>` | Connect a **real (mainnet)** Bybit account. Use `/connect demo:<account-name>` for a Bybit demo-trading account or `/connect testnet:<account-name>` for testnet. The bot prompts for the API key and secret (of that environment), deletes each credential message after reading it, and switches the account to hedge mode. Account names cannot contain spaces |
| `/accounts` | List connected accounts with their environment (REAL, DEMO or TESTNET), status and strategies |
| `/disconnect <account-name>` | Disconnect an account |
| `/strategies` | List the registered strategies with their IDs; ✅ marks the ones your accounts trade (`/accounts` shows which account) |
| `/subscribe <ids\|all>` | Make all your accounts trade strategies, e.g. `/subscribe 1,2,3`. `/subscribe <account-name> <ids\|all>` targets one account |
| `/unsubscribe <ids\|all>` | Stop trading strategies (also `/unsubscribe <account-name> <ids\|all>`) |
| `/add_strategy <strategy name>` | **Admin.** Register a strategy, e.g. `/add_strategy AI TopLife Sniper`; it gets the next ID |
| `/remove_strategy <id>` | **Admin.** Remove a strategy and every subscription to it |

### Exits on Bybit

Each entry gets one stop-loss and its take-profits. Take-profits are resting **reduce-only limit orders**; the stop-loss is a **conditional (trigger) order**, because a limit on the losing side would fill at once. Bybit allows at most **10 active conditional orders per symbol**, so before entering, the bot counts them: when a symbol already has 10, the signal is **skipped** and the owner is told why. If an entry fills but its stop-loss is still rejected, the bot **closes that entry at market** rather than leave it unprotected.

### Strategy subscriptions

Admins register each TradingView strategy with `/add_strategy <strategy name>`; alerts whose `strategy` field equals that name belong to it. Users see the strategies and their IDs with `/strategies` and pick them with `/subscribe 1,2,3`. Each account trades only the strategies it is subscribed to. **A new account trades nothing until you run `/subscribe`.** `/accounts` shows each account's strategies. Disconnecting an account removes its subscriptions.

When an account is connected, the bot immediately opens a private WebSocket stream for that account — no service restart required. When a signal is received for that account, the bot sends a confirmation with the signal details before execution, then reports success or failure after.

## TradingView alert body

Send a JSON body to `POST /webhooks/tradingview`. All open signals must use `"orderType": "market"`. Every alert must carry its indicator name in `strategy`, matching a strategy an admin registered with `/add_strategy` (case and extra spaces are ignored, but the name must otherwise match exactly: `AI TopLife` and `AI TopLife Sniper` are different strategies). An alert with a missing or unknown `strategy` gets HTTP 400 and is not traded.

### Fixed quantity

Specify the exact contract size in `quantity`:

```json
{
  "secret": "replace-with-WEBHOOK_SECRET",
  "strategy": "AI TopLife Sniper",
  "market": "XRPUSDT",
  "direction": "buy",
  "position": "open",
  "orderType": "market",
  "quantity": "10",
  "stopLoss": "1.315",
  "takeProfit": [
    { "price": "1.33", "size": "100" }
  ]
}
```

### Risk-based sizing

Omit `quantity` and provide `riskPercent` + `entryPrice` instead. The service calculates the position size so that a stop-loss hit loses at most `riskPercent`% of the available balance:

```json
{
  "secret": "replace-with-WEBHOOK_SECRET",
  "strategy": "AI TopLife Sniper",
  "market": "ETHUSDT",
  "direction": "sell",
  "position": "open",
  "orderType": "market",
  "riskPercent": "1",
  "entryPrice": "3500",
  "stopLoss": "3550",
  "takeProfit": [
    { "price": "3400", "size": "50" },
    { "price": "3300", "size": "50" }
  ]
}
```

`takeProfit` is an array of targets. Each target's `size` is the percentage of the filled quantity to close at that price. The sum of all `size` values must equal `100`.

Signals with `"position": "open"` and any `orderType` other than `"market"` are rejected. Signals with any other `position` value are silently ignored (no entry is placed).

## Bitget requirements

Bitget accounts must be set to **hedge mode** (`posMode: hedge_mode`). The service verifies this on every entry and rejects the signal if the account is not in hedge mode.

All positions use **isolated margin** on **USDT-M futures** (`productType: USDT-FUTURES`, `marginCoin: USDT`).

## Exit-plan reconciliation

When a Telegram account is connected, the server opens an account-authenticated private WebSocket stream before making the account active for signal dispatch. Credentials are decrypted only when the stream is created.

Each stream logs in to Bitget's [`wss://ws.bitget.com/v2/ws/private` private WebSocket](https://www.bitget.com/api-doc/classic/quickStart/websocket-intro), restores current TP/SL plan state with [`GET /api/v2/mix/order/orders-plan-pending`](https://www.bitget.com/api-doc/classic/contract/plan/get-orders-plan-pending) using `planType=profit_loss` and `productType=USDT-FUTURES`, then subscribes to the [`orders-algo` trigger-order channel](https://www.bitget.com/api-doc/classic/contract/websocket/private/Plan-Order-Channel). Recovery finishes before live plan updates are accepted. Connections send the required heartbeat and reconnect with capped backoff after a close or error.

Exit updates are correlated only by the locally generated `clientOid`. This lifecycle does not open a market-price stream or change the Bitget account's position mode.

If the service was offline when a TP or SL triggered, run `npx tsx scripts/reconcile-database.ts` to sync local plan state from Bitget history and send any missed notifications.
