# TradingView Webhook Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build an Express service that accepts authenticated TradingView webhooks, records them in PostgreSQL, publishes sanitized signals to Redis, and invokes a no-op bot signal handler.

**Architecture:** Manual DI composes small classes at the application edge. The webhook service authenticates only source IP and secret, persists a sanitized event, then publishes a Redis envelope. A separate Redis subscriber calls an injected no-op handler; it does not place orders.

**Tech Stack:** Node.js, TypeScript, Express, PostgreSQL (`pg`), Redis (`ioredis`), Vitest, Supertest, Docker Compose.

## Global Constraints

- Validate exactly source IP and `secret`; do not validate or transform business fields.
- Never persist or publish `secret`.
- Redis channel is exactly `trading:signal`.
- Use manual dependency injection only; no DI framework or container.
- No nested production functions; use named functions, classes, and methods.
- `TRUST_PROXY_HOPS` defaults to `0`; use `1` only behind one private, trusted proxy.
- No order execution, queue, retry worker, or `orders` table.
- The workspace has no valid Git repository; do not run commit commands.

---

## File Structure

- `package.json`: scripts and dependencies.
- `tsconfig.json`: strict TypeScript compilation.
- `.env.example`: required service configuration.
- `docker-compose.yml`: local PostgreSQL and Redis only.
- `db/migrations/001-create-webhooks.sql`: webhook history table.
- `src/domain/signal.ts`: shared payload, record, and Redis-event types.
- `src/config/config.ts`: environment parsing.
- `src/security/source-ip-guard.ts`, `src/security/secret-guard.ts`: separate authentication checks.
- `src/repositories/*`: repository interface and PostgreSQL implementation.
- `src/publishers/*`: publisher interface and Redis implementation.
- `src/services/webhook-service.ts`: store, publish, and status transition orchestration.
- `src/http/tradingview-controller.ts`: HTTP input/output only.
- `src/bot/*`: Redis subscriber and no-op signal handler.
- `src/app.ts`, `src/server.ts`: composition and process startup.
- `test/*`: behavior tests using fakes, never live services.

### Task 1: Bootstrap the TypeScript service and local infrastructure

**Files:**
- Create: `package.json`, `tsconfig.json`, `.gitignore`, `.env.example`, `docker-compose.yml`, `db/migrations/001-create-webhooks.sql`, `README.md`
- Create: `src/config/config.ts`, `test/config.test.ts`

**Interfaces:**
- Produces `loadConfig(environment: NodeJS.ProcessEnv): AppConfig`.

- [ ] **Step 1: Write the failing configuration test**

```ts
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/config.js';

describe('loadConfig', () => {
  it('uses zero trusted proxy hops by default', () => {
    const config = loadConfig({
      WEBHOOK_SECRET: 'secret',
      REDIS_URL: 'redis://localhost:6379',
      DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/bond_bot',
      TRADINGVIEW_ALLOWED_IPS: '52.89.214.238'
    });
    expect(config.trustProxyHops).toBe(0);
  });
});
```

- [ ] **Step 2: Run the test to verify RED**

Run: `npm test -- test/config.test.ts`

Expected: FAIL because `src/config/config.ts` and project scripts do not exist.

- [ ] **Step 3: Add the minimal project files and implementation**

`package.json` must define `dev: tsx watch src/server.ts`, `start: tsx src/server.ts`, `test: vitest run`, and `typecheck: tsc --noEmit`; install runtime packages `dotenv`, `express`, `ioredis`, `pg` and development packages `@types/express`, `@types/node`, `@types/pg`, `supertest`, `tsx`, `typescript`, `vitest`.

```ts
export interface AppConfig {
  readonly databaseUrl: string;
  readonly port: number;
  readonly redisUrl: string;
  readonly tradingViewAllowedIps: readonly string[];
  readonly trustProxyHops: number;
  readonly webhookSecret: string;
}

export function loadConfig(environment: NodeJS.ProcessEnv): AppConfig {
  return {
    databaseUrl: requireValue(environment, 'DATABASE_URL'),
    port: Number(environment.PORT ?? '3000'),
    redisUrl: requireValue(environment, 'REDIS_URL'),
    tradingViewAllowedIps: requireValue(environment, 'TRADINGVIEW_ALLOWED_IPS').split(','),
    trustProxyHops: Number(environment.TRUST_PROXY_HOPS ?? '0'),
    webhookSecret: requireValue(environment, 'WEBHOOK_SECRET')
  };
}

export function requireValue(environment: NodeJS.ProcessEnv, key: string): string {
  const value = environment[key];
  if (value === undefined || value.length === 0) throw new Error(`Missing ${key}`);
  return value;
}
```

The SQL migration creates `webhooks(id uuid primary key, received_at timestamptz not null, source_ip inet not null, payload jsonb not null, status text not null, error_message text)` and Docker Compose exposes local PostgreSQL and Redis with that migration mounted into PostgreSQL init.

- [ ] **Step 4: Run verification**

Run: `npm test -- test/config.test.ts && npm run typecheck`

Expected: PASS.

### Task 2: Implement isolated security checks and the webhook workflow

**Files:**
- Create: `src/domain/signal.ts`, `src/security/source-ip-guard.ts`, `src/security/secret-guard.ts`, `src/repositories/webhook-repository.ts`, `src/publishers/signal-publisher.ts`, `src/services/webhook-service.ts`
- Create: `test/webhook-service.test.ts`

**Interfaces:**
- Consumes `AppConfig` values from Task 1.
- Produces `WebhookService.receive(input): Promise<ReceiveResult>` and the interfaces used by adapters.

- [ ] **Step 1: Write failing workflow tests**

```ts
it('rejects an unapproved source IP without storing or publishing', async () => {
  const result = await service.receive({ payload: { secret: 'ok', market: 'ETHUSDT.P' }, sourceIp: '1.1.1.1' });
  expect(result).toEqual({ kind: 'unauthorized' });
  expect(repository.records).toEqual([]);
});

it('stores and publishes the payload without its secret', async () => {
  const result = await service.receive({ payload: { secret: 'ok', market: 'ETHUSDT.P' }, sourceIp: '52.89.214.238' });
  expect(result.kind).toBe('accepted');
  expect(repository.records[0].payload).toEqual({ market: 'ETHUSDT.P' });
  expect(publisher.events[0].payload).toEqual({ market: 'ETHUSDT.P' });
});
```

- [ ] **Step 2: Run tests to verify RED**

Run: `npm test -- test/webhook-service.test.ts`

Expected: FAIL because the service and its interfaces do not exist.

- [ ] **Step 3: Implement the smallest classes and interfaces**

Define `SignalPayload = Record<string, unknown>`, `SignalEvent`, `WebhookRecord`, `WebhookRepository`, and `SignalPublisher`. Implement `SourceIpGuard.isAllowed(sourceIp)`, `SecretGuard.isAllowed(payload)`, and `WebhookService.receive`. `receive` must return `{ kind: 'unauthorized' }` for either failed guard; otherwise it removes the `secret` property, creates a `received` record, publishes a signal event, marks it `published`, and marks it `failed` before rethrowing a publisher error.

- [ ] **Step 4: Run verification**

Run: `npm test -- test/webhook-service.test.ts && npm run typecheck`

Expected: PASS.

### Task 3: Add PostgreSQL and Redis adapters

**Files:**
- Create: `src/repositories/postgres-webhook-repository.ts`, `src/publishers/redis-signal-publisher.ts`
- Create: `test/postgres-webhook-repository.test.ts`, `test/redis-signal-publisher.test.ts`

**Interfaces:**
- Consumes Task 2 `WebhookRepository`, `SignalPublisher`, `WebhookRecord`, and `SignalEvent`.
- Produces concrete adapters backed by injected `pg.Pool` and `ioredis.Redis`.

- [ ] **Step 1: Write failing adapter tests with fake clients**

```ts
it('inserts a received webhook with JSON payload', async () => {
  await repository.createReceived({ id: 'id', receivedAt: new Date('2026-07-18T00:00:00.000Z'), sourceIp: '52.89.214.238', payload: { market: 'ETHUSDT.P' } });
  expect(pool.queries[0].text).toContain('INSERT INTO webhooks');
  expect(pool.queries[0].values).toContain('ETHUSDT.P');
});

it('publishes JSON to the trading signal channel', async () => {
  await publisher.publish({ id: 'id', receivedAt: '2026-07-18T00:00:00.000Z', sourceIp: '52.89.214.238', payload: { market: 'ETHUSDT.P' } });
  expect(redis.messages).toEqual([['trading:signal', expect.any(String)]]);
});
```

- [ ] **Step 2: Run tests to verify RED**

Run: `npm test -- test/postgres-webhook-repository.test.ts test/redis-signal-publisher.test.ts`

Expected: FAIL because concrete adapters are absent.

- [ ] **Step 3: Implement adapters without business logic**

`PostgresWebhookRepository` uses parameterized SQL only: one INSERT for `createReceived`, and UPDATE statements for `markPublished` and `markFailed`. `RedisSignalPublisher.publish` calls `redis.publish('trading:signal', JSON.stringify(event))`. Neither class performs authentication, parses HTTP, or validates fields.

- [ ] **Step 4: Run verification**

Run: `npm test -- test/postgres-webhook-repository.test.ts test/redis-signal-publisher.test.ts && npm run typecheck`

Expected: PASS.

### Task 4: Expose the Express webhook endpoint and health check

**Files:**
- Create: `src/http/tradingview-controller.ts`, `src/app.ts`
- Create: `test/app.test.ts`

**Interfaces:**
- Consumes `WebhookService` from Task 2 and `AppConfig` from Task 1.
- Produces `createApp(dependencies): Express` with `POST /webhooks/tradingview` and `GET /health`.

- [ ] **Step 1: Write failing HTTP tests**

```ts
it('returns 401 for a request whose forwarded IP is not allowlisted', async () => {
  await request(app).post('/webhooks/tradingview').set('X-Forwarded-For', '1.1.1.1').send({ secret: 'ok' }).expect(401);
});

it('returns an accepted ID after an authenticated request', async () => {
  const response = await request(app).post('/webhooks/tradingview').set('X-Forwarded-For', '52.89.214.238').send({ secret: 'ok', market: 'ETHUSDT.P' }).expect(200);
  expect(response.body).toEqual({ accepted: true, id: expect.any(String) });
});
```

- [ ] **Step 2: Run tests to verify RED**

Run: `npm test -- test/app.test.ts`

Expected: FAIL because the application factory does not exist.

- [ ] **Step 3: Implement named controller methods**

Use `express.json({ limit: '32kb' })`; configure `app.set('trust proxy', config.trustProxyHops)`. `TradingViewController.handle` passes `request.ip` and `request.body` to the service and maps unauthorized to 401, success to `{ accepted: true, id }`, and unexpected failures to 500. Add a named JSON parse-error middleware returning 400. `HealthController.handle` returns `{ status: 'ok' }`.

- [ ] **Step 4: Run verification**

Run: `npm test -- test/app.test.ts && npm run typecheck`

Expected: PASS.

### Task 5: Add the no-op bot subscriber and application startup

**Files:**
- Create: `src/bot/signal-handler.ts`, `src/bot/noop-signal-handler.ts`, `src/bot/redis-bot-subscriber.ts`, `src/server.ts`
- Create: `test/redis-bot-subscriber.test.ts`
- Modify: `README.md`

**Interfaces:**
- Consumes `SignalEvent` and `REDIS_URL`.
- Produces `SignalHandler.handleSignal(signal: SignalEvent): Promise<void>` and `RedisBotSubscriber.start(): Promise<void>`.

- [ ] **Step 1: Write the failing subscriber test**

```ts
it('passes a received trading signal to the handler', async () => {
  await subscriber.onMessage('trading:signal', JSON.stringify({ id: 'id', receivedAt: '2026-07-18T00:00:00.000Z', sourceIp: '52.89.214.238', payload: { market: 'ETHUSDT.P' } }));
  expect(handler.received).toHaveLength(1);
});
```

- [ ] **Step 2: Run test to verify RED**

Run: `npm test -- test/redis-bot-subscriber.test.ts`

Expected: FAIL because subscriber and handler do not exist.

- [ ] **Step 3: Implement the no-op integration point and composition**

`NoopSignalHandler.handleSignal` returns `Promise.resolve()`. `RedisBotSubscriber.start` subscribes to `trading:signal`; its named `onMessage` method ignores other channels and passes parsed events to the handler. `server.ts` loads config, creates a `pg.Pool`, publisher Redis client, subscriber Redis client, repository, service, Express app, and subscriber, then starts both listeners. Add named shutdown methods to close HTTP, Redis, and PostgreSQL resources.

Update README with `cp .env.example .env`, `docker compose up -d`, `npm install`, `npm run dev`, the sample TradingView JSON with `secret`, deployment note for `TRUST_PROXY_HOPS`, and the statement that the included handler does not place orders.

- [ ] **Step 4: Run final verification**

Run: `npm test && npm run typecheck`

Expected: PASS with all tests green.

## Plan Self-Review

- Spec coverage: Tasks 1–4 cover Express, PostgreSQL, Redis, configuration, IP/secret-only authentication, sanitized history, error statuses, and health. Task 5 covers the required no-op bot listener.
- Constraints: Every task keeps business payload unvalidated, does not introduce order logic, and uses manual DI with named production methods.
- Type consistency: `SignalEvent`, `WebhookRepository`, `SignalPublisher`, and `SignalHandler` are defined before their adapters and consumers.
- Placeholder check: all steps contain concrete paths, behavior, and commands.
