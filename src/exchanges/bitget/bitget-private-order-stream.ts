import { createHmac } from 'node:crypto';
import WebSocket, { type RawData } from 'ws';
import type { BitgetCredentials } from '../../accounts/account-service.js';
import type { ExchangeAccount } from '../../accounts/account-repository.js';
import type { CredentialEncryptor } from '../../accounts/credential-encryptor.js';
import type { ActiveAccountSource } from '../../dispatch/account-signal-dispatcher.js';
import type { BitgetPendingExitPlanClient } from './bitget-client.js';
import { parseBitgetExitPlanEvent } from './bitget-exit-plan-reconciler.js';

const PRIVATE_WEBSOCKET_URL = 'wss://ws.bitget.com/v2/ws/private';
const HEARTBEAT_INTERVAL_MILLISECONDS = 30_000;
const INITIAL_RECONNECT_DELAY_MILLISECONDS = 1_000;
const MAX_RECONNECT_DELAY_MILLISECONDS = 30_000;

export interface BitgetPrivateSocket {
  onOpen(listener: () => void): void;
  onMessage(listener: (data: unknown) => void): void;
  onClose(listener: () => void): void;
  onError(listener: (error: unknown) => void): void;
  send(data: string): void;
  close(): void;
}

export interface BitgetPrivateSocketFactory {
  create(url: string): BitgetPrivateSocket;
}

export interface BitgetStreamScheduler {
  setTimeout(callback: () => void, delayMilliseconds: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(callback: () => void, delayMilliseconds: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface BitgetPrivateOrderStreamOptions {
  readonly socketFactory?: BitgetPrivateSocketFactory;
  readonly scheduler?: BitgetStreamScheduler;
  readonly now?: () => number;
  readonly reportError?: (error: unknown) => void;
}

interface ExitPlanReconciler {
  reconcile(exchangeAccountId: string, value: unknown): Promise<boolean>;
}

interface OrdersAlgoEnvelope {
  readonly data: readonly unknown[];
}

interface StreamControl {
  start(): void | Promise<void>;
  stop(): Promise<void>;
}

interface StreamReadiness {
  readonly promise: Promise<void>;
  settled: boolean;
  resolve(): void;
  reject(error: unknown): void;
}

interface RegisteredStream {
  readonly account: ExchangeAccount;
  readonly stream: StreamControl;
  ready: boolean;
  starting?: Promise<void>;
  stopping?: Promise<void>;
}

export type BitgetPrivateOrderStreamFactory = (
  account: ExchangeAccount,
  credentials: BitgetCredentials
) => StreamControl;

export class BitgetPrivateOrderStream {
  private readonly socketFactory: BitgetPrivateSocketFactory;
  private readonly scheduler: BitgetStreamScheduler;
  private readonly now: () => number;
  private readonly reportError: (error: unknown) => void;
  private socket?: BitgetPrivateSocket;
  private reconnectTimer?: unknown;
  private heartbeatTimer?: unknown;
  private reconnectAttempt = 0;
  private readonly inFlight = new Set<Promise<void>>();
  private running = false;
  private acceptingLiveEvents = false;
  private recoveryStarted = false;
  private readiness?: StreamReadiness;

  public constructor(
    private readonly exchangeAccountId: string,
    private readonly credentials: BitgetCredentials,
    private readonly pendingPlans: BitgetPendingExitPlanClient,
    private readonly reconciler: ExitPlanReconciler,
    options: BitgetPrivateOrderStreamOptions = {}
  ) {
    this.socketFactory = options.socketFactory ?? new NodeBitgetPrivateSocketFactory();
    this.scheduler = options.scheduler ?? nodeScheduler;
    this.now = options.now ?? Date.now;
    this.reportError = options.reportError ?? ((error) => { console.error(error); });
  }

  public start(): Promise<void> {
    if (this.running) return this.readiness?.promise ?? Promise.resolve();
    this.running = true;
    this.readiness = createStreamReadiness();
    try {
      this.connect();
    } catch (error) {
      this.rejectReadiness(error);
    }
    return this.readiness.promise;
  }

  public async stop(): Promise<void> {
    this.running = false;
    this.acceptingLiveEvents = false;
    this.rejectReadiness(new Error('Private order stream stopped before becoming ready'));
    this.clearReconnectTimer();
    this.clearHeartbeatTimer();
    const socket = this.socket;
    this.socket = undefined;
    let closeError: unknown;
    try {
      socket?.close();
    } catch (error) {
      closeError = error;
    }
    await Promise.allSettled([...this.inFlight]);
    if (closeError !== undefined) {
      this.reportError(closeError);
      throw closeError;
    }
  }

  private connect(): void {
    if (!this.running) return;
    const socket = this.socketFactory.create(PRIVATE_WEBSOCKET_URL);
    this.socket = socket;
    this.acceptingLiveEvents = false;
    this.recoveryStarted = false;
    socket.onOpen(() => { this.handleOpen(socket); });
    socket.onMessage((data) => {
      if (!this.isCurrent(socket)) return;
      const handling = this.handleMessage(socket, data);
      this.inFlight.add(handling);
      void handling.then(
        () => { this.inFlight.delete(handling); },
        (error) => {
          this.inFlight.delete(handling);
          this.reportError(error);
        }
      );
    });
    socket.onClose(() => { this.handleDisconnect(socket); });
    socket.onError((error) => {
      this.rejectReadiness(error);
      this.reportError(error);
      this.handleDisconnect(socket, true);
    });
  }

  private handleOpen(socket: BitgetPrivateSocket): void {
    if (!this.isCurrent(socket)) return;
    this.heartbeatTimer = this.scheduler.setInterval(() => {
      if (!this.isCurrent(socket)) return;
      try {
        socket.send('ping');
      } catch (error) {
        this.reportError(error);
        this.handleDisconnect(socket, true);
      }
    }, HEARTBEAT_INTERVAL_MILLISECONDS);
    try {
      socket.send(JSON.stringify(this.createLoginRequest()));
    } catch (error) {
      this.rejectReadiness(error);
      this.reportError(error);
      this.handleDisconnect(socket, true);
    }
  }

  private async handleMessage(socket: BitgetPrivateSocket, data: unknown): Promise<void> {
    if (!this.isCurrent(socket)) return;
    const text = socketMessageText(data);
    if (text === undefined || text === 'pong') return;
    const message = parseJsonRecord(text);
    if (message === undefined) return;

    if (message.event === 'login') {
      const codeStr = String(message.code ?? '');
      if (codeStr !== '0' && codeStr !== '00000') {
        const detail = readNonEmptyString(message.msg) ?? readNonEmptyString(message.code) ?? 'unknown';
        this.rejectReadiness(new Error(`Bitget private stream login failed: ${detail}`));
        this.handleDisconnect(socket, true);
        return;
      }
      if (this.recoveryStarted) return;
      this.recoveryStarted = true;
      console.log(`[WS Stream] ✅ Login OK for account ${this.exchangeAccountId.slice(0, 8)}...`);
      try {
        await this.recoverPendingPlans();
        console.log(`[WS Stream] 🔄 Pending plans recovery complete`);
      } catch (error) {
        this.rejectReadiness(error);
        this.reportError(error);
        this.handleDisconnect(socket, true);
        return;
      }
      if (!this.isCurrent(socket)) return;
      try {
        socket.send(JSON.stringify({
          op: 'subscribe',
          args: [{ instType: 'USDT-FUTURES', channel: 'orders-algo', instId: 'default' }]
        }));
        console.log(`[WS Stream] 📡 Subscribed to orders-algo channel`);
      } catch (error) {
        this.rejectReadiness(error);
        this.reportError(error);
        this.handleDisconnect(socket, true);
        return;
      }
      this.acceptingLiveEvents = true;
      this.reconnectAttempt = 0;
      this.readiness?.resolve();
      return;
    }

    if (message.event === 'error') {
      this.handleDisconnect(socket, true);
      return;
    }
    if (!this.acceptingLiveEvents) return;
    const envelope = parseOrdersAlgoEnvelope(message);
    if (envelope === undefined) return;
    console.log(`[WS Stream] 📨 orders-algo event received (${envelope.data.length} items)`);
    for (const event of envelope.data) {
      if (parseBitgetExitPlanEvent(event) === undefined) continue;
      try {
        console.log(`[WS Stream] ⚙️  Reconciling exit plan event...`);
        await this.reconciler.reconcile(this.exchangeAccountId, event);
      } catch (error) {
        this.reportError(error);
      }
    }
  }

  private async recoverPendingPlans(): Promise<void> {
    const pendingPlans = await this.pendingPlans.getPendingExitPlans();
    for (const value of pendingPlans) {
      const event = toRecoveryEvent(value);
      if (event === undefined) continue;
      await this.reconciler.reconcile(this.exchangeAccountId, event);
    }
  }

  private createLoginRequest(): object {
    const timestamp = String(Math.floor(this.now() / 1_000));
    const sign = createHmac('sha256', this.credentials.apiSecret)
      .update(`${timestamp}GET/user/verify`)
      .digest('base64');
    return {
      op: 'login',
      args: [{
        apiKey: this.credentials.apiKey,
        passphrase: this.credentials.passphrase,
        timestamp,
        sign
      }]
    };
  }

  private handleDisconnect(socket: BitgetPrivateSocket, closeSocket = false): void {
    if (this.socket !== socket) return;
    console.log(`[WS Stream] ⚠️  Disconnected for account ${this.exchangeAccountId.slice(0, 8)}...`);
    this.rejectReadiness(new Error('Private order stream disconnected before becoming ready'));
    this.socket = undefined;
    this.acceptingLiveEvents = false;
    this.clearHeartbeatTimer();
    if (closeSocket) socket.close();
    if (!this.running || this.reconnectTimer !== undefined) return;
    const delay = Math.min(
      INITIAL_RECONNECT_DELAY_MILLISECONDS * 2 ** this.reconnectAttempt,
      MAX_RECONNECT_DELAY_MILLISECONDS
    );
    this.reconnectAttempt += 1;
    console.log(`[WS Stream] 🔁 Reconnecting in ${delay}ms (attempt ${this.reconnectAttempt})...`);
    this.reconnectTimer = this.scheduler.setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, delay);
  }

  private isCurrent(socket: BitgetPrivateSocket): boolean {
    return this.running && this.socket === socket;
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer === undefined) return;
    this.scheduler.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }

  private clearHeartbeatTimer(): void {
    if (this.heartbeatTimer === undefined) return;
    this.scheduler.clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
  }

  private rejectReadiness(error: unknown): void {
    this.readiness?.reject(error);
  }
}

export class BitgetPrivateOrderStreamManager {
  private readonly streams = new Map<string, RegisteredStream>();
  private acceptingStarts = true;
  private shutdown?: Promise<void>;

  public constructor(
    private readonly accounts: ActiveAccountSource,
    private readonly credentialEncryptor: Pick<CredentialEncryptor, 'decrypt'>,
    private readonly createStream: BitgetPrivateOrderStreamFactory
  ) {}

  public async start(): Promise<void> {
    const accounts = await this.accounts.listActive();
    try {
      for (const account of accounts) {
        await this.startAccount(account);
      }
    } catch (error) {
      try {
        await this.stop();
      } catch (stopError) {
        throw new AggregateError(
          [error, stopError],
          'Private order stream startup and rollback failed'
        );
      }
      throw error;
    }
  }

  public async startAccount(account: ExchangeAccount): Promise<void> {
    if (account.exchange !== 'bitget') return;
    this.assertAcceptingStarts();
    const registered = this.streams.get(account.id);
    if (registered !== undefined) {
      if (registered.stopping !== undefined) {
        await registered.stopping;
        this.assertAcceptingStarts();
        return this.startAccount(account);
      }
      if (registered.ready) return;
      if (registered.starting !== undefined) {
        await registered.starting;
        return;
      }
      await this.startRegistered(registered);
      return;
    }
    const stream = this.createStream(account, this.decryptCredentials(account));
    const created = { account, stream, ready: false };
    this.streams.set(account.id, created);
    await this.startRegistered(created);
  }

  public async stopAccount(accountId: string): Promise<void> {
    const registered = this.streams.get(accountId);
    if (registered === undefined) return;
    if (registered.stopping !== undefined) {
      await registered.stopping;
      return;
    }
    const starting = registered.starting;
    const streamStop = Promise.resolve().then(() => registered.stream.stop());
    const stopping = Promise.allSettled([
      starting ?? Promise.resolve(),
      streamStop
    ]).then((results) => {
      const stopResult = results[1]!;
      if (stopResult.status === 'rejected') throw stopResult.reason;
      registered.ready = false;
      if (this.streams.get(accountId) === registered) {
        this.streams.delete(accountId);
      }
    });
    registered.stopping = stopping;
    try {
      await stopping;
    } finally {
      if (this.streams.get(accountId) === registered && registered.stopping === stopping) {
        registered.stopping = undefined;
      }
    }
  }

  public async listActive(): Promise<readonly ExchangeAccount[]> {
    return [...this.streams.values()]
      .filter(({ ready, starting, stopping }) => ready && starting === undefined && stopping === undefined)
      .map(({ account }) => account);
  }

  public stop(): Promise<void> {
    this.acceptingStarts = false;
    if (this.shutdown !== undefined) return this.shutdown;
    let shutdown: Promise<void>;
    shutdown = this.stopAll().finally(() => {
      if (this.shutdown === shutdown) this.shutdown = undefined;
    });
    this.shutdown = shutdown;
    return shutdown;
  }

  private async stopAll(): Promise<void> {
    const results = await Promise.allSettled(
      [...this.streams.keys()].map(async (accountId) => this.stopAccount(accountId))
    );
    const errors = results
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map((result) => result.reason);
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(errors, 'One or more private order streams failed to stop');
    }
  }

  private startRegistered(registered: RegisteredStream): Promise<void> {
    let starting: Promise<void>;
    starting = Promise.resolve()
      .then(() => registered.stream.start())
      .then(() => {
        this.assertAcceptingStarts();
        if (
          this.streams.get(registered.account.id) !== registered
          || registered.stopping !== undefined
        ) {
          throw new Error('Private order stream stopped before becoming ready');
        }
        registered.ready = true;
      })
      .catch(async (error: unknown) => {
        registered.ready = false;
        if (
          this.streams.get(registered.account.id) === registered
          && registered.stopping === undefined
        ) {
          if (this.streams.get(registered.account.id) === registered) {
            this.streams.delete(registered.account.id);
          }
        }
        throw error;
      })
      .finally(() => {
        if (registered.starting === starting) registered.starting = undefined;
      });
    registered.starting = starting;
    return starting;
  }

  private assertAcceptingStarts(): void {
    if (!this.acceptingStarts) {
      throw new Error('Private order stream manager is shutting down');
    }
  }

  private decryptCredentials(account: ExchangeAccount): BitgetCredentials {
    return {
      apiKey: this.credentialEncryptor.decrypt(account.apiKey),
      apiSecret: this.credentialEncryptor.decrypt(account.apiSecret),
      passphrase: this.credentialEncryptor.decrypt(account.passphrase)
    };
  }
}

class NodeBitgetPrivateSocketFactory implements BitgetPrivateSocketFactory {
  public create(url: string): BitgetPrivateSocket {
    return new NodeBitgetPrivateSocket(new WebSocket(url));
  }
}

class NodeBitgetPrivateSocket implements BitgetPrivateSocket {
  public constructor(private readonly socket: WebSocket) {}

  public onOpen(listener: () => void): void { this.socket.on('open', listener); }
  public onMessage(listener: (data: unknown) => void): void {
    this.socket.on('message', (data: RawData) => { listener(data); });
  }
  public onClose(listener: () => void): void { this.socket.on('close', listener); }
  public onError(listener: (error: unknown) => void): void { this.socket.on('error', listener); }
  public send(data: string): void { this.socket.send(data); }
  public close(): void { this.socket.close(); }
}

const nodeScheduler: BitgetStreamScheduler = {
  setTimeout(callback, delayMilliseconds): NodeJS.Timeout {
    return setTimeout(callback, delayMilliseconds);
  },
  clearTimeout(handle): void { clearTimeout(handle as NodeJS.Timeout); },
  setInterval(callback, delayMilliseconds): NodeJS.Timeout {
    return setInterval(callback, delayMilliseconds);
  },
  clearInterval(handle): void { clearInterval(handle as NodeJS.Timeout); }
};

function parseOrdersAlgoEnvelope(value: Record<string, unknown>): OrdersAlgoEnvelope | undefined {
  if (!isRecord(value.arg)) return undefined;
  if (
    value.arg.instType !== 'USDT-FUTURES'
    || value.arg.channel !== 'orders-algo'
    || value.arg.instId !== 'default'
    || !Array.isArray(value.data)
  ) return undefined;
  return { data: value.data };
}

function toRecoveryEvent(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const orderId = readNonEmptyString(value.orderId);
  const clientOid = readNonEmptyString(value.clientOid);
  const size = readQuantity(value.size);
  const planStatus = readNonEmptyString(value.planStatus);
  const updatedAt = readNonEmptyString(value.uTime) ?? readNonEmptyString(value.cTime);
  if (
    orderId === undefined || clientOid === undefined || size === undefined
    || (planStatus !== 'live' && planStatus !== 'not_trigger') || updatedAt === undefined
  ) return undefined;
  const event = { orderId, clientOid, actualSize: '0', status: 'live', uTime: updatedAt };
  return parseBitgetExitPlanEvent(event) === undefined ? undefined : event;
}

function parseJsonRecord(value: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function socketMessageText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  if (value instanceof ArrayBuffer) return Buffer.from(value).toString('utf8');
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('utf8');
  }
  if (Array.isArray(value) && value.every(Buffer.isBuffer)) {
    return Buffer.concat(value).toString('utf8');
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const result = String(value).trim();
  return result.length === 0 ? undefined : result;
}

function readQuantity(value: unknown): string | undefined {
  const result = readNonEmptyString(value);
  return result !== undefined && /^\d+(?:\.\d+)?$/.test(result) ? result : undefined;
}

function createStreamReadiness(): StreamReadiness {
  let resolvePromise: () => void = () => undefined;
  let rejectPromise: (error: unknown) => void = () => undefined;
  const readiness: StreamReadiness = {
    promise: new Promise<void>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    }),
    settled: false,
    resolve(): void {
      if (readiness.settled) return;
      readiness.settled = true;
      resolvePromise();
    },
    reject(error: unknown): void {
      if (readiness.settled) return;
      readiness.settled = true;
      rejectPromise(error);
    }
  };
  return readiness;
}
