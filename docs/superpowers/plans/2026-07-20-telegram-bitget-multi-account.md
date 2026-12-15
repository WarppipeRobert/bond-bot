# Telegram Bitget Multi-Account Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Allow approved Telegram users to store encrypted multiple Bitget accounts, receive each signal, place a hedge-mode entry with native TP/SL plans, and receive a safe Telegram result notification.

**Architecture:** A grammY long-polling adapter feeds an account service and AES-256-GCM credential store. The Redis subscriber calls an account dispatcher, which runs bounded independent account workflows through a Bitget REST executor and Telegram notifier. PostgreSQL holds accounts, per-account entry orders, and TP/SL plans.

**Tech Stack:** TypeScript, grammY, PostgreSQL, Redis, Node crypto/fetch, Vitest.

## Global Constraints

- Only `TELEGRAM_ALLOWED_USER_IDS` may use Telegram commands.
- Delete every Telegram message containing API key, API secret, or passphrase.
- Encrypt credentials with AES-256-GCM and `CREDENTIAL_ENCRYPTION_KEY`; never log or notify credentials.
- One user may own multiple named Bitget accounts.
- Use hedge mode; process open entries only; Bitget provides TP/SL closure; do not listen to prices.
- Verify hedge mode at account connection and immediately before entry; notify and skip non-hedge accounts; never auto-change position mode.
- Use actual filled entry quantity for TP sizes and remaining SL quantity.
- `ACCOUNT_DISPATCH_CONCURRENCY` defaults to `5`.
- A failure for one account must not block another account.
- Manual DI, named production methods only, no retry worker or DI framework.

---

## File Structure

- `db/migrations/002-create-exchange-accounts.sql`: three account/order tables and constraints.
- `src/accounts/*`: account types, repository, service, and AES credential encryptor.
- `src/telegram/*`: authorization, in-memory connect conversation, grammY adapter, notifier.
- `src/exchanges/bitget/*`: signed client and order executor.
- `src/risk/*`: Futures balance lookup and risk-percent quantity sizing.
- `src/dispatch/*`: account dispatcher and concurrency limiter.
- `src/bot/*`, `src/server.ts`, `src/config/config.ts`: compose Telegram and account dispatcher into the existing signal listener.
- `test/*`: fakes-only unit and workflow tests.

### Task 1: Database schema, account types, encryption, and account CRUD

**Files:** Create `db/migrations/002-create-exchange-accounts.sql`, `src/accounts/credential-encryptor.ts`, `src/accounts/account-repository.ts`, `src/accounts/postgres-account-repository.ts`, `src/accounts/account-service.ts`, `test/credential-encryptor.test.ts`, `test/account-service.test.ts`; modify `src/config/config.ts`, `.env.example`.

- [ ] Write failing tests for AES-GCM round trip, authentication failure after ciphertext tampering, owner-scoped list/remove, and duplicate account-name rejection.
- [ ] Run `npm test -- test/credential-encryptor.test.ts test/account-service.test.ts`; expect failure because modules are absent.
- [ ] Implement `CredentialEncryptor.encrypt(plainText): EncryptedValue`, `decrypt(value): string`, `AccountService.connect`, `list`, `disconnect`, and parameterized PostgreSQL CRUD. Migration creates `exchange_accounts`, `account_orders`, and `account_exit_plans` with the constraints in the spec.
- [ ] Re-run focused tests and `npm run typecheck`; expect pass.
- [ ] Commit: `feat: add encrypted exchange accounts`.

### Task 2: Telegram authorization and credential conversation

**Files:** Create `src/telegram/telegram-authorizer.ts`, `src/telegram/connect-conversation-store.ts`, `src/telegram/telegram-account-bot.ts`, `test/telegram-account-bot.test.ts`; modify `package.json`, `src/config/config.ts`, `.env.example`.

- [ ] Write failing tests for rejected Telegram IDs, `/connect name` three-step conversation, deletion of every credential input, `/accounts`, and owner-scoped `/disconnect`.
- [ ] Run `npm test -- test/telegram-account-bot.test.ts`; expect failure because Telegram adapter is absent.
- [ ] Add `grammy`; implement named command/message methods that call `AccountService`, delete credential messages, and never include secret values in replies.
- [ ] Re-run the focused test and typecheck; expect pass.
- [ ] Commit: `feat: add authorized Telegram account bot`.

### Task 3: Bitget order persistence and hedge-mode executor

**Files:** Create `src/orders/account-order-repository.ts`, `src/orders/postgres-account-order-repository.ts`, `src/exchanges/bitget/bitget-client.ts`, `src/exchanges/bitget/bitget-order-executor.ts`, `test/bitget-order-executor.test.ts`.

- [ ] Write failing tests asserting a non-hedge account is rejected without a Bitget entry request, a sell/open signal creates a hedge-mode short entry, derives TP quantities from actual fill, persists each TP/SL plan, and never processes a close signal.
- [ ] Run `npm test -- test/bitget-order-executor.test.ts`; expect failure because executor is absent.
- [ ] Implement signed Bitget REST calls through injected fetch, explicit hedge-mode inspection, persist `account_orders` before entry, persist each `account_exit_plans` record and returned IDs, and use per-account unique `clientOid` values. Never invoke Bitget's mode-change endpoint.
- [ ] Re-run the focused test and typecheck; expect pass.
- [ ] Commit: `feat: execute Bitget hedge entries with TP SL plans`.

### Task 4: Bounded account dispatch and Telegram notifications

**Files:** Create `src/dispatch/account-signal-dispatcher.ts`, `src/telegram/telegram-notifier.ts`, `test/account-signal-dispatcher.test.ts`, `test/telegram-notifier.test.ts`.

- [ ] Write failing tests for dispatching all active accounts, continuing after one account failure, enforcing concurrency `5`, and safe success/failure notification content.
- [ ] Run focused tests; expect failure because dispatcher/notifier is absent.
- [ ] Implement `AccountSignalDispatcher.handleSignal(signal)` with an injected bounded runner, `TelegramNotifier.notifySuccess` and `notifyFailure`, and no credentials/raw responses in messages.
- [ ] Re-run focused tests and typecheck; expect pass.
- [ ] Commit: `feat: dispatch signals to Telegram accounts`.

### Task 5: Size entries from available Futures balance

**Files:** Create `src/risk/bitget-risk-sizer.ts`, `test/bitget-risk-sizer.test.ts`; modify `src/exchanges/bitget/bitget-client.ts`, `src/exchanges/bitget/bitget-order-executor.ts`, `test/bitget-order-executor.test.ts`.

- [ ] Write failing tests showing `riskPercent` uses a fresh Bitget `available` balance, computes `available * riskPercent / 100 / abs(entryPrice - stopLoss)`, rounds down to the contract multiplier, and rejects a size above Bitget's maximum opening capacity.
- [ ] Run `npm test -- test/bitget-risk-sizer.test.ts`; expect failure because the sizer is absent.
- [ ] Implement injected `BitgetRiskSizer.size(signal, credential)` with no balance cache. Query Futures account balance and openable capacity, calculate with exact decimal arithmetic, and return a contract-quantized positive quantity. Make executor use this result when signal has `riskPercent` and no explicit quantity.
- [ ] Re-run focused tests and `npm run typecheck`; expect pass.
- [ ] Commit: `feat: size Bitget entries from available balance`.

### Task 6: Compose services, document, and verify end-to-end boundaries

**Files:** Modify `src/server.ts`, `src/bot/redis-bot-subscriber.ts`, `README.md`, `docker-compose.yml`; create `test/server-composition.test.ts`.

- [ ] Write a failing composition test that verifies the Redis subscriber receives a signal and invokes `AccountSignalDispatcher`.
- [ ] Run focused test; expect failure before composition change.
- [ ] Create long-polling bot and start it alongside Redis subscription; inject dispatcher instead of the no-op handler; add graceful shutdown for bot, Redis, and PostgreSQL. Document all env vars, Telegram commands, key scope requirements, and migration setup.
- [ ] Run `npm test && npm run typecheck`; expect all tests pass.
- [ ] Commit: `feat: run Telegram Bitget account dispatcher`.

## Plan Self-Review

- Tasks 1–5 cover all security, data, Telegram, Bitget, signal fan-out, concurrency, notification, and configuration requirements.
- `AccountService`, `BitgetOrderExecutor`, and `AccountSignalDispatcher` use signatures defined before their consuming tasks.
- The plan includes no market-price listener, close-signal executor, retry worker, or plaintext credential store.
