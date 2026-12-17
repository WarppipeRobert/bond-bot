import { describe, expect, it, vi } from 'vitest';
import type { ExchangeAccount } from '../src/accounts/account-repository.js';
import {
  BybitPrivateOrderStream,
  BybitPrivateOrderStreamManager,
  type BybitPrivateSocket,
  type BybitStreamScheduler
} from '../src/exchanges/bybit/bybit-private-order-stream.js';

class FakeSocket implements BybitPrivateSocket {
  readonly sent: string[] = [];
  closed = false;
  private open?: () => void;
  private message?: (data: unknown) => void;
  private close_?: () => void;
  onOpen(listener: () => void): void { this.open = listener; }
  onMessage(listener: (data: unknown) => void): void { this.message = listener; }
  onClose(listener: () => void): void { this.close_ = listener; }
  onError(): void {}
  send(data: string): void { this.sent.push(data); }
  close(): void { this.closed = true; }
  emitOpen(): void { this.open?.(); }
  async emit(message: unknown): Promise<void> { await this.message?.(JSON.stringify(message)); }
  emitClose(): void { this.close_?.(); }
}

class FakeScheduler implements BybitStreamScheduler {
  readonly timeouts: (() => void)[] = [];
  setTimeout(callback: () => void): unknown { this.timeouts.push(callback); return this.timeouts.length; }
  clearTimeout(): void {}
  setInterval(): unknown { return 0; }
  clearInterval(): void {}
  runNextTimeout(): void { this.timeouts.shift()?.(); }
}

function setup(recoveryOrders: () => Promise<readonly unknown[]>) {
  const sockets: FakeSocket[] = [];
  const scheduler = new FakeScheduler();
  const reconcile = vi.fn(async () => true);
  const stream = new BybitPrivateOrderStream(
    'account-1',
    { apiKey: 'key', apiSecret: 'secret' },
    { getRecoveryOrders: vi.fn(recoveryOrders) },
    { reconcile },
    {
      socketFactory: { create: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; } },
      scheduler,
      now: () => 1_700_000_000_000,
      reportError: () => undefined
    }
  );
  return { stream, sockets, scheduler, reconcile };
}

async function connect(socket: FakeSocket): Promise<void> {
  socket.emitOpen();
  await socket.emit({ op: 'auth', success: true });
}

describe('BybitPrivateOrderStream', () => {
  it('reconciles REST recovery records with their fill size and update time', async () => {
    const { stream, sockets, reconcile } = setup(async () => [
      { orderId: 'p1', orderLinkId: 'tp-1', orderStatus: 'Filled', cumExecQty: '0.5', updatedTime: '1700000000100' },
      { orderId: 'p2', orderLinkId: 'sl-1', orderStatus: 'Untriggered', cumExecQty: '0', updatedTime: '1700000000050' }
    ]);
    const started = stream.start();
    await connect(sockets[0]!);
    await started;

    expect(reconcile).toHaveBeenCalledWith('account-1', {
      orderId: 'p1', clientOid: 'tp-1', status: 'executed', actualSize: '0.5', eventId: '1700000000100:Filled:0.5'
    });
    expect(reconcile).toHaveBeenCalledWith('account-1', {
      orderId: 'p2', clientOid: 'sl-1', status: 'live', actualSize: '0', eventId: '1700000000050:Untriggered:0'
    });
    expect(sockets[0]!.sent.at(-1)).toBe(JSON.stringify({ op: 'subscribe', args: ['order'] }));
  });

  it('maps PartiallyFilledCanceled stream events to executed with the closed size', async () => {
    const { stream, sockets, reconcile } = setup(async () => []);
    const started = stream.start();
    await connect(sockets[0]!);
    await started;
    await sockets[0]!.emit({
      topic: 'order',
      data: [{ orderId: 'p1', orderLinkId: 'tp-1', orderStatus: 'PartiallyFilledCanceled', cumExecQty: '0.3', updatedTime: '5' }]
    });
    expect(reconcile).toHaveBeenLastCalledWith('account-1', {
      orderId: 'p1', clientOid: 'tp-1', status: 'executed', actualSize: '0.3', eventId: '5:PartiallyFilledCanceled:0.3'
    });
  });

  it('passes on why Bybit cancelled an order', async () => {
    const { stream, sockets, reconcile } = setup(async () => []);
    const started = stream.start();
    await connect(sockets[0]!);
    await started;
    await sockets[0]!.emit({
      topic: 'order',
      data: [{ orderId: 'p1', orderLinkId: 'tp-1', orderStatus: 'Cancelled', cumExecQty: '0', updatedTime: '6', cancelType: 'CancelByReduceOnly' }]
    });
    expect(reconcile).toHaveBeenLastCalledWith('account-1', {
      orderId: 'p1', clientOid: 'tp-1', status: 'cancelled', actualSize: '0', eventId: '6:Cancelled:0', cancelType: 'CancelByReduceOnly'
    });
  });

  it('gives Triggered and Filled updates sharing an updatedTime distinct event ids', async () => {
    const { stream, sockets, reconcile } = setup(async () => []);
    const started = stream.start();
    await connect(sockets[0]!);
    await started;
    await sockets[0]!.emit({
      topic: 'order',
      data: [
        { orderId: 'p1', orderLinkId: 'sl-1', orderStatus: 'Triggered', cumExecQty: '0', updatedTime: '9' },
        { orderId: 'p1', orderLinkId: 'sl-1', orderStatus: 'Filled', cumExecQty: '0.02', updatedTime: '9' }
      ]
    });
    const ids = (reconcile.mock.calls as unknown as [string, { eventId: string }][]).map((call) => call[1].eventId);
    expect(new Set(ids).size).toBe(2);
    expect(reconcile).toHaveBeenLastCalledWith('account-1', expect.objectContaining({ status: 'executed', actualSize: '0.02' }));
  });

  it('fails the first start when recovery fails', async () => {
    const { stream, sockets } = setup(async () => { throw new Error('rest down'); });
    const started = stream.start();
    await connect(sockets[0]!);
    await expect(started).rejects.toThrow('recovery failed');
    expect(stream.isRunning()).toBe(false);
  });

  it('keeps reconnecting when recovery fails after the stream was ready', async () => {
    let failRecovery = false;
    const { stream, sockets, scheduler } = setup(async () => {
      if (failRecovery) throw new Error('rest down');
      return [];
    });
    const started = stream.start();
    await connect(sockets[0]!);
    await started;

    failRecovery = true;
    sockets[0]!.emitClose();
    scheduler.runNextTimeout();
    await connect(sockets[1]!);

    expect(stream.isRunning()).toBe(true);
    expect(sockets[1]!.closed).toBe(true);
    expect(scheduler.timeouts).toHaveLength(1);

    failRecovery = false;
    scheduler.runNextTimeout();
    await connect(sockets[2]!);
    expect(sockets[2]!.sent.at(-1)).toBe(JSON.stringify({ op: 'subscribe', args: ['order'] }));
  });

  it('stops for good when authentication is rejected', async () => {
    const { stream, sockets } = setup(async () => []);
    const started = stream.start();
    sockets[0]!.emitOpen();
    await sockets[0]!.emit({ op: 'auth', success: false, ret_msg: 'invalid key' });
    await expect(started).rejects.toThrow('auth failed');
    expect(stream.isRunning()).toBe(false);
  });
});

describe('BybitPrivateOrderStreamManager', () => {
  it('excludes accounts whose stream has stopped from dispatch', async () => {
    const account = { id: 'a1', name: 'main', exchange: 'bybit' } as ExchangeAccount;
    let running = true;
    const manager = new BybitPrivateOrderStreamManager(
      { listActive: async () => [account] },
      { decrypt: (value) => String(value) },
      () => ({ start: async () => undefined, stop: async () => undefined, isRunning: () => running })
    );
    await manager.start();
    await expect(manager.listActive()).resolves.toEqual([account]);

    running = false;
    await expect(manager.listActive()).resolves.toEqual([]);
  });
});
