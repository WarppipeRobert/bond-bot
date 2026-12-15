# Dynamic Account Stream Lifecycle Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Open a private Bitget stream immediately for a newly connected Telegram account and prevent entry dispatch until that stream is ready.

**Architecture:** Evolve the existing private stream manager into an account-ID registry with `startAccount`, `stopAccount`, and stream-aware active account listing. An account lifecycle service coordinates encrypted persistence and registry actions for Telegram connect/disconnect; dispatcher reads eligible accounts from the registry.

**Tech Stack:** TypeScript, PostgreSQL, grammY, Bitget private WebSocket, Vitest.

## Global Constraints

- One in-process private stream per account ID.
- A connect failure rolls back the just-created account; it cannot receive entries.
- A stream stop failure preserves the database account.
- Existing startup/shutdown stream draining remains intact.
- Manual DI and named production methods; no price listener, close signals, dynamic cross-process coordination, or strategy changes.

---

### Task 1: Stream registry and eligible account source

**Files:** Modify `src/exchanges/bitget/bitget-private-order-stream.ts`; create `test/bitget-private-order-stream-manager.test.ts`; modify `test/bitget-private-order-stream.test.ts`.

- [ ] Write failing tests for idempotent `startAccount`, `stopAccount`, active-stream account listing, failed individual start cleanup, and stop-all draining.
- [ ] Run `npm test -- test/bitget-private-order-stream-manager.test.ts`; expect failure because individual account lifecycle methods are absent.
- [ ] Add `startAccount(account)`, `stopAccount(accountId)`, and `listActive()` to the manager. Retain a map keyed by account ID, create/decrypt exactly once on successful start, remove failed starts, and retain a stream when stop fails.
- [ ] Make startup load active repository accounts through `startAccount`; make shutdown stop every registered stream with all-settled behavior.
- [ ] Re-run focused tests and `npm run typecheck`; expect pass.
- [ ] Commit: `feat: manage private streams per account`.

### Task 2: Atomic Telegram account lifecycle

**Files:** Create `src/accounts/account-stream-lifecycle-service.ts`, `test/account-stream-lifecycle-service.test.ts`; modify `src/telegram/telegram-account-bot.ts`, `test/telegram-account-bot.test.ts`, `src/server.ts`, `README.md`.

- [ ] Write failing tests for connect→persist→start success, start failure→delete rollback, disconnect→stop→delete success, and stop failure→preserve account.
- [ ] Run `npm test -- test/account-stream-lifecycle-service.test.ts test/telegram-account-bot.test.ts`; expect failure because the lifecycle service is absent.
- [ ] Implement the service with injected account service/repository and stream registry. Keep persistence rollback explicit. Update Telegram bot to call this service for `/connect` and `/disconnect`, with user-safe success/failure replies.
- [ ] Compose one shared registry into the lifecycle service and `AccountSignalDispatcher` in `server.ts`, so only stream-ready accounts are dispatch eligible.
- [ ] Update README: connecting an account opens its exit-plan stream before it becomes active; no restart is required.
- [ ] Re-run `npm test && npm run typecheck && git diff --check`; expect pass.
- [ ] Commit: `feat: activate accounts after stream startup`.

## Plan Self-Review

- Task 1 owns stream map, startup, individual lifecycle, and stream-aware eligibility.
- Task 2 owns database rollback and Telegram command behavior, consuming the Task 1 registry.
- No path leaves a newly connected account eligible without a successful stream start.
