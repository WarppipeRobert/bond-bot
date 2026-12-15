# Runtime Bot Composition Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Dispatch Redis TradingView signals into each active Bitget account and run the authorized Telegram account bot in the application lifecycle.

**Architecture:** A small account-aware executor decrypts one account only while constructing the existing Bitget client and order executor. `AccountSignalDispatcher` stays responsible for bounded fan-out and notifications. The composition root constructs dispatcher, grammY bot, and lifecycle adapters; `ApplicationServer` owns their start/stop order.

**Tech Stack:** TypeScript, grammY long polling, ioredis, PostgreSQL, existing Bitget REST executor, Vitest.

## Global Constraints

- Keep manual DI and named production methods; do not add nested production functions.
- Use only active accounts; each account's credentials remain encrypted at rest and never logged.
- Preserve the existing bounded dispatcher concurrency and non-blocking Telegram notification behavior.
- Telegram user allowlist remains mandatory.
- Do not add dynamic private-stream management, price listening, close-signal execution, queues/outbox, or Bitget mode changes.
- Startup failure rolls back all started lifecycles; shutdown awaits all stops before Redis/PostgreSQL closure.

---

### Task 1: Account-aware Bitget signal executor

**Files:** Create `src/exchanges/bitget/bitget-account-signal-executor.ts`, `test/bitget-account-signal-executor.test.ts`; modify `src/dispatch/account-signal-dispatcher.ts`, `test/account-signal-dispatcher.test.ts`.

- [ ] Write failing tests proving the dispatcher passes the complete active account to its executor, and the new executor decrypts only that account then creates a Bitget client/order executor and forwards the signal.
- [ ] Run `npm test -- test/account-signal-dispatcher.test.ts test/bitget-account-signal-executor.test.ts`; expect failure because the account-aware executor and full-account contract are absent.
- [ ] Change `AccountSignalExecutor.execute` to accept `ExchangeAccount`; implement `BitgetAccountSignalExecutor` with injected credential decryptor, order repository, client factory, and executor factory. It decrypts the selected account, makes an account-scoped `BitgetClient`/`BitgetOrderExecutor`, and calls `execute(account, signal)`.
- [ ] Ensure executor creation receives no Telegram data other than the selected account and throws naturally to the existing dispatcher failure notification path.
- [ ] Re-run the focused command and `npm run typecheck`; expect pass.
- [ ] Commit: `feat: execute signals for active Bitget accounts`.

### Task 2: Telegram and dispatch runtime composition

**Files:** Create `src/telegram/telegram-polling-lifecycle.ts`, `test/runtime-bot-composition.test.ts`; modify `src/application-server.ts`, `src/server.ts`, `README.md`.

- [ ] Write failing lifecycle tests that prove `RedisBotSubscriber` receives an `AccountSignalDispatcher`, Telegram polling starts after Redis/private stream startup, all lifecycles stop before Redis/PG closure, and Telegram start failure invokes rollback.
- [ ] Run `npm test -- test/runtime-bot-composition.test.ts test/application-server.test.ts`; expect failure because polling lifecycle and production composition are absent.
- [ ] Implement `TelegramPollingLifecycle` with injected `start`/`stop` bot methods. Make `ApplicationServer` accept this lifecycle, start it after subscriber start, and include it in `Promise.allSettled` shutdown/rollback before closing resources.
- [ ] In `server.ts`, compose `AccountService`, `TelegramAccountBot`, `TelegramNotifier` using `telegramBot.bot.api.sendMessage`, `BitgetAccountSignalExecutor`, and `AccountSignalDispatcher`; replace `NoopSignalHandler` with that dispatcher.
- [ ] Update README to state that accepted Redis signals now place entries for active accounts and report success/failure to their Telegram owner; retain restart-required private-exit-stream note.
- [ ] Re-run `npm test && npm run typecheck && git diff --check`; expect pass.
- [ ] Commit: `feat: run Telegram trading bot runtime`.

## Plan Self-Review

- Task 1 supplies the account-aware executor required by the existing dispatcher without adding credentials to Redis payloads.
- Task 2 wires only existing delivery, execution, notification, and Telegram components into lifecycle ownership.
- Tests cover both signal routing and failure-safe startup/shutdown.
