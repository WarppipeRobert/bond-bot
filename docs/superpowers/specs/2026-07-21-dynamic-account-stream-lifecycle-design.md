# Dynamic Account Stream Lifecycle Design

## Goal

Start Bitget private exit-plan monitoring immediately after a Telegram account connects, and prevent that account from receiving entries unless its stream started successfully.

## Architecture

Replace the startup-only private stream manager with a process-local registry keyed by exchange account ID. The registry owns stream creation, one-stream-per-account enforcement, startup loading, individual start/stop, and stop-all shutdown.

`/connect` uses an account lifecycle service: persist the encrypted account, start its private stream, then expose it as active. If stream startup fails, remove the newly created account and report connection failure to Telegram. `/disconnect` stops the account stream before removing the account record. A stream-active account source is injected into signal dispatch, so a newly connected account becomes eligible only after its stream is ready.

## Rules

- One account has at most one private Bitget stream in this process.
- A failed `/connect` stream startup rolls back the database record; it must not receive a Redis signal.
- A failed stream stop prevents account deletion, preserving the credential record for a retry and avoiding a live untracked stream.
- Application startup loads and starts all existing active accounts. Failure rolls back started streams and prevents HTTP/Redis/Telegram startup.
- Application shutdown stops all streams before PostgreSQL closes.
- Stream reconnection after an established successful start remains handled by the existing private stream logic; no additional dynamic stream discovery or distributed coordination is introduced.

## Scope

Included: dynamic start on `/connect`, dynamic stop on `/disconnect`, stream-aware active account selection, lifecycle tests, README update.

Excluded: cross-process registry synchronization, a manual reconnect command, stream health dashboard, auto-disabling an account after reconnect exhaustion, price streams, close-signal behavior, or strategy changes.

## Verification

- `/connect` successful path starts one stream and exposes the account to dispatch.
- `/connect` failure removes the created account and leaves no stream/active account.
- `/disconnect` stops then removes; stop failure preserves the account.
- Duplicate start is idempotent; application shutdown drains all registered streams.
