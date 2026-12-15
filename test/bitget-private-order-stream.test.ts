import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { BitgetCredentials } from '../src/accounts/account-service.js';
import {
  BitgetPrivateOrderStream,
  type BitgetPrivateSocket,
  type BitgetPrivateSocketFactory,
  type BitgetStreamScheduler
} from '../src/exchanges/bitget/bitget-private-order-stream.js';

class FakeSocket implements BitgetPrivateSocket {
  readonly sent: string[] = [];
  closed = false;
  closeError?: Error;
  private openListener: () => void = () => undefined;
  private messageListener: (data: unknown) => void = () => undefined;
  private closeListener: () => void = () => undefined;
  private errorListener: (error: unknown) => void = () => undefined;

  onOpen(listener: () => void): void { this.openListener = listener; }
  onMessage(listener: (data: unknown) => void): void { this.messageListener = listener; }
  onClose(listener: () => void): void { this.closeListener = listener; }
  onError(listener: (error: unknown) => void): void { this.errorListener = listener; }
  send(data: string): void { this.sent.push(data); }
  close(): void {
    this.closed = true;
    if (this.closeError !== undefined) throw this.closeError;
  }

  emitOpen(): void { this.openListener(); }
  emitMessage(data: unknown): void { this.messageListener(data); }
  emitClose(): void { this.closeListener(); }
  emitError(error: unknown = new Error('socket failed')): void { this.errorListener(error); }
}

class FakeSocketFactory implements BitgetPrivateSocketFactory {
  readonly urls: string[] = [];
  readonly sockets: FakeSocket[] = [];

  create(url: string): BitgetPrivateSocket {
    this.urls.push(url);
    const socket = new FakeSocket();
    this.sockets.push(socket);
    return socket;
  }
}

class FakeScheduler implements BitgetStreamScheduler {
  readonly timeoutDelays: number[] = [];
  readonly intervals = new Map<number, () => void>();
  private readonly timeouts = new Map<number, () => void>();
  private nextHandle = 1;

  setTimeout(callback: () => void, delayMilliseconds: number): number {
    const handle = this.nextHandle++;
    this.timeoutDelays.push(delayMilliseconds);
    this.timeouts.set(handle, callback);
    return handle;
  }

  clearTimeout(handle: unknown): void { this.timeouts.delete(handle as number); }

  setInterval(callback: () => void, _delayMilliseconds: number): number {
    const handle = this.nextHandle++;
    this.intervals.set(handle, callback);
    return handle;
  }

  clearInterval(handle: unknown): void { this.intervals.delete(handle as number); }

  runNextTimeout(): void {
    const next = this.timeouts.entries().next().value as [number, () => void] | undefined;
    if (next === undefined) throw new Error('No scheduled timeout');
    this.timeouts.delete(next[0]);
    next[1]();
  }
}

const credentials: BitgetCredentials = {
  apiKey: 'account-api-key',
  apiSecret: 'account-api-secret',
  passphrase: 'account-passphrase'
};

function planEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    clientOid: 'tp-client-1',
    orderId: 'bitget-plan-1',
    actualSize: '1.25',
    status: 'executing',
    uTime: '1700000000999',
    ...overrides
  };
}

function ordersAlgoMessage(data: readonly unknown[]): string {
  return JSON.stringify({
    action: 'update',
    arg: { instType: 'USDT-FUTURES', channel: 'orders-algo', instId: 'default' },
    data
  });
}

function createStream(overrides: {
  pendingPlans?: { getPendingExitPlans(): Promise<readonly unknown[]> };
  reconcile?: (value: unknown) => Promise<boolean>;
  scheduler?: FakeScheduler;
} = {}): {
  stream: BitgetPrivateOrderStream;
  sockets: FakeSocketFactory;
  scheduler: FakeScheduler;
  reconcile: ReturnType<typeof vi.fn>;
} {
  const sockets = new FakeSocketFactory();
  const scheduler = overrides.scheduler ?? new FakeScheduler();
  const reconcile = vi.fn(overrides.reconcile ?? (async () => true));
  const stream = new BitgetPrivateOrderStream(
    'account-1',
    credentials,
    overrides.pendingPlans ?? { getPendingExitPlans: async () => [] },
    { reconcile },
    {
      socketFactory: sockets,
      scheduler,
      now: () => 1_700_000_000_123,
      reportError: () => undefined
    }
  );
  return { stream, sockets, scheduler, reconcile };
}

async function login(socket: FakeSocket): Promise<void> {
  socket.emitOpen();
  socket.emitMessage(JSON.stringify({ event: 'login', code: '0', msg: '' }));
  await vi.waitFor(() => expect(socket.sent).toHaveLength(2));
}

describe('BitgetPrivateOrderStream', () => {
  it('reports ready only after login recovery completes and the subscription is sent', async () => {
    let resolveRecovery: (plans: readonly unknown[]) => void = () => undefined;
    const pendingPlans = {
      getPendingExitPlans: vi.fn(() => new Promise<readonly unknown[]>((resolve) => {
        resolveRecovery = resolve;
      }))
    };
    const { stream, sockets } = createStream({ pendingPlans });

    const starting = Promise.resolve(stream.start());
    let settled = false;
    void starting.then(() => { settled = true; });
    const socket = sockets.sockets[0]!;
    socket.emitOpen();
    socket.emitMessage(JSON.stringify({ event: 'login', code: '0', msg: '' }));
    await Promise.resolve();

    expect(settled).toBe(false);
    resolveRecovery([]);
    await expect(starting).resolves.toBeUndefined();
    expect(JSON.parse(socket.sent[1]!)).toEqual({
      op: 'subscribe',
      args: [{ instType: 'USDT-FUTURES', channel: 'orders-algo', instId: 'default' }]
    });
  });

  it('rejects readiness when login fails', async () => {
    const { stream, sockets } = createStream();

    const starting = Promise.resolve(stream.start());
    const socket = sockets.sockets[0]!;
    socket.emitOpen();
    socket.emitMessage(JSON.stringify({ event: 'login', code: '30005', msg: 'login failed' }));

    await expect(starting).rejects.toThrow('login failed');
    await stream.stop();
  });

  it('logs in with account credentials, recovers, and subscribes to all USDT futures plans', async () => {
    const { stream, sockets } = createStream();

    stream.start();
    expect(sockets.urls).toEqual(['wss://ws.bitget.com/v2/ws/private']);
    const socket = sockets.sockets[0]!;
    socket.emitOpen();

    const timestamp = '1700000000';
    const sign = createHmac('sha256', credentials.apiSecret)
      .update(`${timestamp}GET/user/verify`)
      .digest('base64');
    expect(JSON.parse(socket.sent[0]!)).toEqual({
      op: 'login',
      args: [{
        apiKey: credentials.apiKey,
        passphrase: credentials.passphrase,
        timestamp,
        sign
      }]
    });

    socket.emitMessage(JSON.stringify({ event: 'login', code: '0', msg: '' }));
    await vi.waitFor(() => expect(socket.sent).toHaveLength(2));
    expect(JSON.parse(socket.sent[1]!)).toEqual({
      op: 'subscribe',
      args: [{ instType: 'USDT-FUTURES', channel: 'orders-algo', instId: 'default' }]
    });
  });

  it('finishes REST recovery before subscribing or accepting live events', async () => {
    let resolveRecovery: (plans: readonly unknown[]) => void = () => undefined;
    const pendingPlans = {
      getPendingExitPlans: vi.fn(() => new Promise<readonly unknown[]>((resolve) => {
        resolveRecovery = resolve;
      }))
    };
    const { stream, sockets, reconcile } = createStream({ pendingPlans });

    stream.start();
    const socket = sockets.sockets[0]!;
    socket.emitOpen();
    socket.emitMessage(JSON.stringify({ event: 'login', code: '0', msg: '' }));
    socket.emitMessage(ordersAlgoMessage([planEvent({ uTime: 'live-too-early' })]));
    await Promise.resolve();

    expect(pendingPlans.getPendingExitPlans).toHaveBeenCalledTimes(1);
    expect(reconcile).not.toHaveBeenCalled();
    expect(socket.sent).toHaveLength(1);

    resolveRecovery([{
      orderId: 'bitget-plan-1',
      clientOid: 'tp-client-1',
      size: '2',
      planStatus: 'live',
      cTime: '1699999999000',
      uTime: '1700000000000'
    }]);
    await vi.waitFor(() => expect(socket.sent).toHaveLength(2));

    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(reconcile).toHaveBeenNthCalledWith(1, 'account-1', {
      orderId: 'bitget-plan-1',
      clientOid: 'tp-client-1',
      actualSize: '0',
      status: 'live',
      uTime: '1700000000000'
    });

    const live = planEvent({ uTime: 'live-after-recovery' });
    socket.emitMessage(ordersAlgoMessage([live]));
    await vi.waitFor(() => expect(reconcile).toHaveBeenCalledTimes(2));
    expect(reconcile).toHaveBeenNthCalledWith(2, 'account-1', live);
  });

  it('passes its authenticated account ID into reconciliation', async () => {
    const { stream, sockets, reconcile } = createStream();
    stream.start();
    const socket = sockets.sockets[0]!;
    await login(socket);

    const live = planEvent();
    socket.emitMessage(ordersAlgoMessage([live]));

    await vi.waitFor(() => expect(reconcile).toHaveBeenCalledTimes(1));
    expect(reconcile).toHaveBeenCalledWith('account-1', live);
  });

  it('waits for an in-flight reconciliation to settle when stopped', async () => {
    let resolveReconcile: () => void = () => undefined;
    const reconcile = vi.fn(() => new Promise<boolean>((resolve) => {
      resolveReconcile = () => { resolve(true); };
    }));
    const { stream, sockets } = createStream({ reconcile });
    stream.start();
    const socket = sockets.sockets[0]!;
    await login(socket);
    socket.emitMessage(ordersAlgoMessage([planEvent()]));
    await vi.waitFor(() => expect(reconcile).toHaveBeenCalledTimes(1));

    const stopped = Promise.resolve(stream.stop());
    let stopSettled = false;
    void stopped.then(() => { stopSettled = true; });
    await Promise.resolve();
    expect(stopSettled).toBe(false);

    resolveReconcile();
    await expect(stopped).resolves.toBeUndefined();
  });

  it('drains in-flight reconciliation before reporting a synchronous socket close error', async () => {
    let resolveReconcile: () => void = () => undefined;
    const reconcile = vi.fn(() => new Promise<boolean>((resolve) => {
      resolveReconcile = () => { resolve(true); };
    }));
    const { stream, sockets } = createStream({ reconcile });
    stream.start();
    const socket = sockets.sockets[0]!;
    await login(socket);
    socket.emitMessage(ordersAlgoMessage([planEvent()]));
    await vi.waitFor(() => expect(reconcile).toHaveBeenCalledTimes(1));
    socket.closeError = new Error('close failed');

    const stopped = stream.stop();
    let settled = false;
    void stopped.then(() => { settled = true; }, () => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);

    resolveReconcile();
    await expect(stopped).rejects.toThrow('close failed');
  });

  it('runs reconnect recovery before accepting messages from the replacement socket', async () => {
    let recoveryCall = 0;
    let resolveReconnectRecovery: (plans: readonly unknown[]) => void = () => undefined;
    const pendingPlans = {
      getPendingExitPlans: vi.fn((): Promise<readonly unknown[]> => {
        recoveryCall += 1;
        if (recoveryCall === 1) return Promise.resolve([]);
        return new Promise((resolve) => { resolveReconnectRecovery = resolve; });
      })
    };
    const { stream, sockets, scheduler, reconcile } = createStream({ pendingPlans });
    stream.start();
    await login(sockets.sockets[0]!);
    sockets.sockets[0]!.emitClose();
    scheduler.runNextTimeout();
    const replacement = sockets.sockets[1]!;
    replacement.emitOpen();
    replacement.emitMessage(JSON.stringify({ event: 'login', code: '0', msg: '' }));
    replacement.emitMessage(ordersAlgoMessage([planEvent({ uTime: 'too-early' })]));
    await Promise.resolve();

    expect(reconcile).not.toHaveBeenCalled();
    expect(replacement.sent).toHaveLength(1);

    resolveReconnectRecovery([]);
    await vi.waitFor(() => expect(replacement.sent).toHaveLength(2));
    const accepted = planEvent({ uTime: 'after-reconnect-recovery' });
    replacement.emitMessage(ordersAlgoMessage([accepted]));
    await vi.waitFor(() => expect(reconcile).toHaveBeenCalledTimes(1));
  });

  it('ignores malformed, unrelated, and invalid plan messages without interrupting valid events', async () => {
    const { stream, sockets, reconcile } = createStream();
    stream.start();
    const socket = sockets.sockets[0]!;
    await login(socket);

    socket.emitMessage('{');
    socket.emitMessage(JSON.stringify({
      arg: { instType: 'USDT-FUTURES', channel: 'orders', instId: 'default' },
      data: [planEvent()]
    }));
    socket.emitMessage(ordersAlgoMessage([null, { clientOid: 'missing-fields' }, planEvent()]));

    await vi.waitFor(() => expect(reconcile).toHaveBeenCalledTimes(1));
    expect(reconcile).toHaveBeenCalledWith('account-1', planEvent());
  });

  it('reconnects on close and error with bounded backoff, while stop prevents reconnect', async () => {
    const scheduler = new FakeScheduler();
    const { stream, sockets } = createStream({ scheduler });

    const starting = stream.start();
    sockets.sockets[0]!.emitClose();
    await expect(starting).rejects.toThrow('disconnected before becoming ready');
    expect(scheduler.timeoutDelays).toEqual([1_000]);

    scheduler.runNextTimeout();
    expect(sockets.sockets).toHaveLength(2);
    sockets.sockets[1]!.emitError();
    expect(scheduler.timeoutDelays).toEqual([1_000, 2_000]);

    await stream.stop();
    expect(sockets.sockets[1]!.closed).toBe(true);
    expect(() => scheduler.runNextTimeout()).toThrow('No scheduled timeout');
    sockets.sockets[1]!.emitClose();
    expect(scheduler.timeoutDelays).toEqual([1_000, 2_000]);
  });

  it('caps repeated reconnect delays at thirty seconds', async () => {
    const scheduler = new FakeScheduler();
    const { stream, sockets } = createStream({ scheduler });
    const starting = stream.start();

    for (let socketIndex = 0; socketIndex < 7; socketIndex += 1) {
      sockets.sockets[socketIndex]!.emitClose();
      if (socketIndex < 6) scheduler.runNextTimeout();
    }

    await expect(starting).rejects.toThrow('disconnected before becoming ready');

    expect(scheduler.timeoutDelays).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000
    ]);
    await stream.stop();
  });
});
