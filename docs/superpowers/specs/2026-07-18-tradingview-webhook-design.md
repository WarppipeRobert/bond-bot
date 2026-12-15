# TradingView Webhook Design

## Goal

Receive TradingView webhook alerts, authenticate the sender, record each accepted alert, and publish the received signal to Redis for future trading bots.

## Scope

- One Express HTTP service.
- One `POST /webhooks/tradingview` endpoint.
- PostgreSQL stores webhook history.
- Redis Pub/Sub broadcasts accepted signals on `trading:signal`.
- A minimal bot subscriber listens to Redis and invokes an empty signal handler. No order placement is implemented now.

## Security and validation

The service performs exactly two acceptance checks:

1. The request's source IP must be in `TRADINGVIEW_ALLOWED_IPS`.
2. The JSON body field `secret` must equal `WEBHOOK_SECRET`.

No business fields (`market`, price, take-profit, and so on) are validated or transformed. The JSON message must still be parseable so its `secret` can be read.

The initially configured TradingView allowlist is:

- `52.89.214.238`
- `34.212.75.30`
- `54.218.53.128`
- `52.32.178.7`

For a reverse-proxy deployment, the Node process is private to the proxy and Express is configured to trust that proxy, so the source-IP check uses the real client IP rather than the proxy IP.

## Request and response contract

TradingView sends valid JSON such as:

```json
{
  "secret": "configured-secret",
  "market": "ETHUSDT.P",
  "direction": "sell",
  "position": "open",
  "orderType": "market",
  "entryPrice": 1846.63,
  "stopLoss": 1846.96,
  "takeProfit": [{ "price": 1845.97, "size": 100 }],
  "riskPercent": 1,
  "strategy": "AITL MTF Sweep"
}
```

- Disallowed IP or absent/incorrect secret: `401`.
- Invalid JSON: `400`.
- Accepted and published: `200 { "accepted": true, "id": "generated UUID" }`.
- Storage or Redis publishing failure: `500`.

The service removes `secret` before persisting or publishing the payload.

## Data flow

```text
TradingView
  -> Express route (IP and secret checks)
  -> PostgreSQL insert: received
  -> Redis publish: trading:signal
  -> PostgreSQL update: published or failed
  -> HTTP response

Redis: trading:signal
  -> bot subscriber
  -> handleSignal(signal) [empty]
```

`handleSignal` is provided through manual dependency injection. Its first implementation resolves without changing state; a future exchange adapter replaces this implementation without changing the webhook route, repository, or Redis event contract.

## Persistence

The `webhooks` table records:

- generated `id`
- `received_at`
- source `ip`
- sanitized JSON `payload` (never `secret`)
- `status`: `received`, `published`, or `failed`
- nullable `error_message`

PostgreSQL is selected for durable webhook history and leaves room for later bot and order records. Repository boundaries keep the HTTP route and publishing contract independent from the database implementation.

## Code boundaries

- `server`: starts the HTTP server and manages shutdown.
- `app`: composes dependencies through manual dependency injection.
- `tradingview-route`: HTTP parsing and response mapping only.
- `webhook-service`: coordinates authenticate, store, publish, and status update.
- `source-ip-guard`: evaluates allowlisted source addresses.
- `secret-guard`: evaluates the webhook secret.
- `webhook-repository`: PostgreSQL reads and writes only.
- `redis-publisher`: Redis publishing only.
- `bot-subscriber`: receives Redis events and calls the injected handler only.
- `signal-handler`: an empty `handleSignal(signal)` implementation; it is the future order-bot integration point.
- `config`: environment parsing only.

No nested functions. Each module has one responsibility. Dependencies are provided explicitly; no DI framework or container is used.

## Testing

- Reject a request from an unapproved IP.
- Reject a request with an incorrect secret.
- Accept an approved-IP request with the correct secret, store a sanitized payload, and publish it on `trading:signal`.
- Record `failed` when Redis publishing fails.
- Verify the bot subscriber passes a received Redis signal to `handleSignal`.

Tests use injected in-memory fakes for the repository and publisher. They do not require live Redis or PostgreSQL.

## Configuration

- `PORT`
- `WEBHOOK_SECRET`
- `TRADINGVIEW_ALLOWED_IPS`
- `TRUST_PROXY_HOPS` (default `0`; set to `1` only when the Node process is private behind one trusted reverse proxy)
- `REDIS_URL`
- `DATABASE_URL`
