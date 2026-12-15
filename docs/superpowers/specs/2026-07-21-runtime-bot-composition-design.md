# Runtime Bot Composition Design

## Goal

Run the existing Telegram account bot and account-level Bitget order dispatcher in the same process as the webhook service.

## Architecture

`RedisBotSubscriber` receives a persisted TradingView signal and delegates it to `AccountSignalDispatcher`. The dispatcher loads active exchange accounts, executes the existing Bitget entry executor per account, and uses `TelegramNotifier` to send success or failure messages.

The grammY `TelegramAccountBot` runs as a long-polling adapter in the same process. It uses the existing encrypted account service and allowed Telegram user ID list. Account changes take effect for new signal dispatches immediately; private Bitget exit streams keep the existing restart-required lifecycle documented for accounts added after startup.

`ApplicationServer` owns runtime lifecycle. It starts private exit streams, Redis subscription, then Telegram polling. On shutdown it stops Telegram polling, drains private streams and Redis subscription, then closes HTTP, Redis, and PostgreSQL. Each stop is awaited and all cleanup attempts run even when one fails.

## Components

- `AccountSignalDispatcher`: existing signal handler for account fan-out; constructed with active-account repository, `BitgetOrderExecutor`, and `TelegramNotifier`.
- `TelegramAccountBot`: existing command/conversation bot; constructed with `AccountService` and configured allowed user IDs.
- Runtime adapters: thin start/stop wrappers for grammY polling and dispatch composition, injected into `ApplicationServer` through small lifecycle interfaces.
- `server.ts`: only composition root. It decrypts credentials only where the existing Bitget client/stream factories require them; Telegram credentials are never logged or persisted outside the existing encrypted account table.

## Data and Error Handling

- A webhook is stored and published before this runtime receives it; no webhook behavior changes.
- Per-account order failures remain isolated by the bounded dispatcher and produce a Telegram failure notification.
- Telegram polling startup failure causes normal application startup rollback.
- Polling shutdown is best-effort but awaited; cleanup errors do not skip Redis, stream, HTTP, or database cleanup.

## Scope

Included: actual Redis-to-account order dispatch, Telegram long polling, server lifecycle wiring, config/README updates, tests.

Excluded: dynamic private-stream creation when a Telegram user adds an account, a second process, queues/outbox, price listening, close-signal execution, and changes to Bitget hedge-mode rules.

## Verification

- Unit tests prove a Redis message reaches the dispatcher.
- Lifecycle tests prove Telegram starts/stops in the application lifecycle and failure rolls resources back.
- Existing dispatcher and Telegram command tests remain green.
