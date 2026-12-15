# Bitget Exit Plan Reconciliation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep per-signal Bitget TP/SL plans synchronized after exchange execution events.

**Architecture:** A private Bitget `orders-algo` WebSocket is scoped to one encrypted exchange account. Its event handler maps `clientOid` to a local exit plan, processes event IDs idempotently, and updates/cancels/replaces native plans through injected repositories and Bitget client calls.

**Tech Stack:** TypeScript, PostgreSQL, Bitget private WebSocket, Vitest.

## Global Constraints

- Map events by `clientOid`; verify/store Bitget `orderId`.
- Do not map by market, price, or side.
- No price listener, close-signal executor, or automatic position-mode change.
- TP fill replaces SL with exact remaining quantity; SL fill cancels all remaining TP plans.
- Partial fills use cumulative executed quantity and events are idempotent.
- Reconnect reconciles locally placed plans from Bitget REST before processing live events.
- Manual DI and named production methods only.

---

### Task 1: Persist fill and idempotency state

**Files:** Create `db/migrations/003-add-exit-plan-reconciliation.sql`, `test/exit-plan-reconciliation-migration.test.ts`; modify `src/orders/account-order-repository.ts`, `src/orders/postgres-account-order-repository.ts`.

- [ ] Write failing tests for exactly one stored latest exchange event ID, cumulative filled quantity, lookup by client OID, and status transitions to filled/cancelled.
- [ ] Run focused migration/repository tests; expect failure because fields and methods are absent.
- [ ] Add `filled_quantity`, `last_event_id`, repository lookup/update methods, and parameterized SQL.
- [ ] Re-run focused tests and typecheck; expect pass.
- [ ] Commit: `feat: persist exit plan reconciliation state`.

### Task 2: Reconcile private Bitget plan events

**Files:** Create `db/migrations/004-allow-replacement-stop-loss.sql`, `src/exchanges/bitget/bitget-exit-plan-reconciler.ts`, `test/bitget-exit-plan-reconciler.test.ts`; modify `src/exchanges/bitget/bitget-client.ts`, `src/orders/account-order-repository.ts`, `src/orders/postgres-account-order-repository.ts`.

- [ ] Write failing tests for clientOid mapping, duplicate event suppression, TP-filled SL replacement, SL-filled TP cancellation, and partial-fill sizing.
- [ ] Run focused test; expect failure because reconciler is absent.
- [ ] Add the minimal order-scoped repository reads/status update needed to find an entry order plus its plans. Replace the legacy one-SL index with a partial uniqueness rule allowing one active SL while retaining cancelled replacement history.
- [ ] Correct initial native protection: the first SL covers the whole filled entry (not merely the quantity unallocated to TP), and permit TP percentages totaling exactly 100. Derive each replacement SL as entry filled quantity minus the cumulative fill across its TP plans; if zero remains, create no replacement.
- [ ] Implement typed event parser and reconciler using injected repository/client. Verify order ID matches when both values exist. On TP status `executed`, cancel prior SL and create replacement with remaining quantity. On SL status `executed`, cancel every active TP. Persist every status and event ID.
- [ ] Re-run focused tests and typecheck; expect pass.
- [ ] Commit: `feat: reconcile Bitget exit plan events`.

### Task 3: Private WebSocket lifecycle and reconnect recovery

**Files:** Create `src/exchanges/bitget/bitget-private-order-stream.ts`, `test/bitget-private-order-stream.test.ts`; modify `src/server.ts`, `README.md`.

- [ ] Write failing tests for account-scoped `orders-algo` subscription, reconnection recovery of locally placed plans, and safe parsing of malformed events.
- [ ] Run focused test; expect failure because stream is absent.
- [ ] Implement account-authenticated private socket lifecycle, reconnect backoff, subscription, REST reconciliation before accepting new live events, and graceful shutdown composition.
- [ ] Re-run `npm test && npm run typecheck`; expect all tests pass.
- [ ] Commit: `feat: reconcile Bitget exits from private WebSocket`.

## Plan Self-Review

- Tasks cover database state, event mapping, TP/SL lifecycle, idempotency, reconnect recovery, and composition.
- Every exit event has an account boundary plus `clientOid` correlation.
- No task adds price watching or a trading strategy.
