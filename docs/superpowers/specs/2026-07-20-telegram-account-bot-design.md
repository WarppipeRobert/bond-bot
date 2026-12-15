# Telegram Account Bot Design

## Goal

Allow approved Telegram users to connect multiple Bitget accounts. Every active account receives each TradingView signal, attempts the configured Bitget entry and TP/SL workflow, and receives a Telegram success or failure notification.

## Scope

- Telegram long polling runs in the existing Node process.
- Only IDs in `TELEGRAM_ALLOWED_USER_IDS` may use the bot.
- A user may connect multiple named Bitget accounts.
- Credentials are encrypted before PostgreSQL storage.
- The existing Redis `trading:signal` subscriber dispatches to all active accounts.
- Order execution uses Bitget hedge mode and creates only entries plus exchange-native TP/SL plans.

## Telegram commands

- `/start`: confirms the user is authorized.
- `/connect <account-name>`: begins a three-step conversation: API key, API secret, then passphrase.
- `/accounts`: lists account names and active state only.
- `/disconnect <account-name>`: permanently removes the named account.

The bot deletes each credential message after reading it. Account names are unique per Telegram user. Credentials never appear in logs, responses, account listings, or notifications.

## Security

- Reject every Telegram update whose sender ID is absent from `TELEGRAM_ALLOWED_USER_IDS`.
- Encrypt API key, API secret, and passphrase using AES-256-GCM.
- Store ciphertext, IV, and authentication tag in PostgreSQL; keep the 32-byte base64 `CREDENTIAL_ENCRYPTION_KEY` only in environment configuration.
- Store the Telegram user ID as a database value, not as a credential.
- Decryption occurs only immediately before invoking the Bitget API.

## Data model

`exchange_accounts` records:

- UUID `id`
- bigint `telegram_user_id`
- unique-per-user `name`
- `exchange` fixed to `bitget`
- encrypted API key, API secret, and passphrase values
- `is_active`
- `created_at`

`account_orders` records one entry attempt per account and source signal:

- UUID `id`
- `exchange_account_id`, referencing `exchange_accounts`
- source `signal_id`, referencing the webhook UUID
- unique `client_oid` sent to Bitget
- nullable Bitget `entry_order_id`
- `market`, `direction`, and requested `quantity`
- nullable filled `quantity`
- `status`: `pending`, `placed`, `failed`
- nullable sanitized `error_message`
- `created_at` and `updated_at`

The unique `(exchange_account_id, signal_id)` constraint prevents the same Redis signal from opening the same account twice.

`account_exit_plans` records every exchange-native TP or SL plan belonging to one account order:

- UUID `id`
- `account_order_id`, referencing `account_orders`
- `kind`: `tp` or `sl`
- nullable `tp_index` for multi-target take profit
- unique `client_oid` sent to Bitget
- nullable Bitget `plan_order_id`
- trigger `price` and planned `quantity`
- cumulative `filled_quantity`, default `0`
- nullable latest Bitget `event_id`
- `status`: `pending`, `placed`, `cancelled`, `filled`, `failed`
- nullable sanitized `error_message`
- `created_at` and `updated_at`

The existing `webhooks` table retains the source signal. Telegram connect conversation state remains in memory and is intentionally not persisted.

## Exit-plan reconciliation

Each active Bitget account has a private WebSocket subscription to `orders-algo`. The WebSocket account connection determines `exchange_account_id`; every exit event maps first by its Bitget `clientOid` to `account_exit_plans.client_oid`. The bot verifies the supplied `orderId` against `plan_order_id`, or stores it when it was not persisted yet. It does not map by market, price, or position side.

The reconciler processes each unique exchange event once, using the event/fill ID and cumulative filled quantity. On a TP fill, it marks the target filled, calculates the position quantity still owned by the account order, cancels the existing SL plan, and creates a replacement SL plan sized to the remaining quantity. On an SL fill, it marks the SL filled and cancels every still-live TP plan for that account order. Partial fills use the actual cumulative filled quantity to resize remaining exit protection.

On private WebSocket reconnect, the reconciler retrieves every locally `placed` exit plan from Bitget REST before accepting new events, closing the gap during disconnection. This listens only to exchange order status; it does not subscribe to or act on market price.

## Signal and order flow

```text
TradingView -> Redis trading:signal -> AccountSignalDispatcher
  -> active accounts
  -> decrypt one account's credential
  -> BitgetOrderExecutor
  -> TelegramNotifier success or safe failure message
```

Each account is handled independently. A failure for one account is caught, notified, and does not prevent dispatch to the next account.

`AccountSignalDispatcher` fans out accounts with a bounded global concurrency. `ACCOUNT_DISPATCH_CONCURRENCY` defaults to `5`; it limits in-flight account workflows without changing the per-account order of entry, fill confirmation, TP plans, and SL plan. Telegram notification is sent after the account workflow and never blocks a different account from beginning its own workflow.

The bot verifies Bitget hedge mode when an account is connected and immediately before it creates an entry. A non-hedge account receives a Telegram failure notification and no order is sent. The bot never changes position mode automatically because the setting applies broadly to the futures product type and can fail while positions or pending orders exist.

`BitgetOrderExecutor` receives one signal and creates an entry in hedge mode. It derives long/short from the signal direction, uses actual entry fill quantity, creates TP plans from each `takeProfit` percentage, and creates an SL plan for remaining size. It persists the entry and every TP/SL plan ID in `account_orders` and `account_exit_plans`. It does not act on close signals and does not listen to market prices.

For a signal using `riskPercent`, the executor reads the account's fresh Bitget Futures `available` balance immediately before entry. It computes `riskAmount = available * riskPercent / 100` and `requestedQuantity = riskAmount / abs(entryPrice - stopLoss)`. Contract size precision rounds the quantity down. Before entry, the executor also rejects a quantity that exceeds Bitget's current maximum openable quantity for the account. Account balances are never cached.

## Notifications

Success notifications include account name, market, direction, filled quantity, and the configured TP/SL summary. Failure notifications include account name, market, and a sanitized error message. Neither message contains credentials, headers, signatures, or raw API responses.

## Code boundaries

- `telegram-bot`: long polling, command routing, credential-message deletion, and authorization.
- `telegram-conversation-store`: short-lived `/connect` state in memory.
- `account-service`: account creation, listing, and removal.
- `credential-encryptor`: AES-256-GCM encrypt/decrypt only.
- `account-repository`: PostgreSQL account CRUD only.
- `account-signal-dispatcher`: loops active accounts and isolates per-account errors.
- `bitget-order-executor`: Bitget request signing and entry/TP/SL API calls only.
- `bitget-exit-plan-reconciler`: private order-status events, idempotency, TP/SL replacement, and reconnect reconciliation only.
- `telegram-notifier`: sends safe success/failure messages only.

No DI framework, nested production functions, order retry worker, or market-price listener is added.

## Tests

- Unauthorized Telegram ID cannot start or create an account.
- Each credential input message is deleted after it is read.
- Encryption round-trip succeeds and tampered ciphertext fails authentication.
- Accounts are only listed and removed for their owner.
- The same signal cannot create two entry orders for one account.
- Each multi-target TP and the corresponding SL is persisted against its account order.
- Dispatcher executes each active account and continues after an account failure.
- Dispatcher never exceeds the configured account-workflow concurrency.
- Success and failure notifications contain safe information only.
- Bitget executor maps a sell/open signal to hedge-mode short entry, separate sized TP plans, and an SL plan.
- A non-hedge account is rejected before entry and no mode-changing API call is made.
- Risk sizing uses fresh Bitget `available` balance, rounds down to contract precision, and refuses a quantity beyond the account's opening capacity.
- TP/SL events map by `clientOid`, are idempotent, and reconcile remaining exit quantity after fill.

## Configuration

- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_ALLOWED_USER_IDS`
- `CREDENTIAL_ENCRYPTION_KEY`
- `ACCOUNT_DISPATCH_CONCURRENCY` (default `5`)
- existing `DATABASE_URL`, `REDIS_URL`, and TradingView configuration
