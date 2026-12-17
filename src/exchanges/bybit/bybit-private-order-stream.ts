import { createHmac } from 'node:crypto';
import WebSocket, { type RawData } from 'ws';
import type { ExchangeCredentials } from '../../accounts/account-service.js';
import type { ExchangeAccount } from '../../accounts/account-repository.js';
import type { CredentialEncryptor } from '../../accounts/credential-encryptor.js';
import type { ActiveAccountSource } from '../../dispatch/account-signal-dispatcher.js';
import { BybitClient } from './bybit-client.js';

export const BYBIT_MAINNET_PRIVATE_WEBSOCKET_URL = 'wss://stream.bybit.com/v5/private';
export const BYBIT_TESTNET_PRIVATE_WEBSOCKET_URL = 'wss://stream-testnet.bybit.com/v5/private';
export const BYBIT_DEMO_PRIVATE_WEBSOCKET_URL = 'wss://stream-demo.bybit.com/v5/private';
const HEARTBEAT_INTERVAL_MILLISECONDS = 20_000;
const INITIAL_RECONNECT_DELAY_MILLISECONDS = 1_000;
const MAX_RECONNECT_DELAY_MILLISECONDS = 30_000;

export interface BybitPrivateSocket {
  onOpen(listener: () => void): void;
  onMessage(listener: (data: unknown) => void): void;
  onClose(listener: () => void): void;
  onError(listener: (error: unknown) => void): void;
  send(data: string): void;
  close(): void;
}

export interface BybitPrivateSocketFactory {
  create(url: string): BybitPrivateSocket;
}

export interface BybitStreamScheduler {
  setTimeout(callback: () => void, delayMilliseconds: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(callback: () => void, delayMilliseconds: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface BybitPrivateOrderStreamOptions {
  readonly privateWebSocketUrl?: string;
  readonly socketFactory?: BybitPrivateSocketFactory;
  readonly scheduler?: BybitStreamScheduler;
  readonly now?: () => number;
  readonly reportError?: (error: unknown) => void;
}

interface ExitPlanReconciler {
  reconcile(exchangeAccountId: string, value: unknown): Promise<boolean>;
}

export interface BybitRecoverySource {
  getRecoveryOrders(): Promise<readonly unknown[]>;
}

interface StreamControl {
  start(): void | Promise<void>;
  stop(): Promise<void>;
  /** False once the stream has given up for good (e.g. rejected credentials). */
  isRunning?(): boolean;
}

interface Readiness {
  readonly promise: Promise<void>;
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

export type BybitPrivateOrderStreamFactory = (
  account: ExchangeAccount,
  credentials: ExchangeCredentials
) => StreamControl;

export class BybitPrivateOrderStream implements StreamControl {
  private readonly socketFactory: BybitPrivateSocketFactory;
  private readonly scheduler: BybitStreamScheduler;
  private readonly now: () => number;
  private readonly reportError: (error: unknown) => void;
  private readonly privateWebSocketUrl: string;
  private socket?: BybitPrivateSocket;
  private reconnectTimer?: unknown;
  private heartbeatTimer?: unknown;
  private reconnectAttempt = 0;
  private running = false;
  private acceptingEvents = false;
  private recoveryStarted = false;
  private hasBeenReady = false;
  private readiness?: Readiness;

  public constructor(
    private readonly exchangeAccountId: string,
    private readonly credentials: ExchangeCredentials,
    private readonly recovery: BybitRecoverySource,
    private readonly reconciler: ExitPlanReconciler,
    options: BybitPrivateOrderStreamOptions = {}
  ) {
    this.socketFactory = options.socketFactory ?? new NodeBybitPrivateSocketFactory();
    this.privateWebSocketUrl = options.privateWebSocketUrl ?? BYBIT_MAINNET_PRIVATE_WEBSOCKET_URL;
    this.scheduler = options.scheduler ?? nodeScheduler;
    this.now = options.now ?? Date.now;
    this.reportError = options.reportError ?? ((error) => console.error(error));
  }

  public start(): Promise<void> {
    if (this.running) return this.readiness?.promise ?? Promise.resolve();
    this.running = true;
    this.readiness = createReadiness();
    this.connect();
    return this.readiness.promise;
  }

  public isRunning(): boolean {
    return this.running;
  }

  public async stop(): Promise<void> {
    this.running = false;
    this.acceptingEvents = false;
    this.readiness?.reject(new Error('Bybit private order stream stopped before becoming ready'));
    this.clearReconnectTimer();
    this.clearHeartbeatTimer();
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
  }

  private connect(): void {
    if (!this.running) return;
    const socket = this.socketFactory.create(this.privateWebSocketUrl);
    this.socket = socket;
    this.acceptingEvents = false;
    this.recoveryStarted = false;
    socket.onOpen(() => this.handleOpen(socket));
    socket.onMessage((data) => this.handleMessage(socket, data));
    socket.onClose(() => this.handleDisconnect(socket));
    socket.onError((error) => {
      this.reportError(error);
      this.handleDisconnect(socket, true);
    });
  }

  private handleOpen(socket: BybitPrivateSocket): void {
    if (!this.isCurrent(socket)) return;
    this.heartbeatTimer = this.scheduler.setInterval(() => {
      if (this.isCurrent(socket)) socket.send(JSON.stringify({ op: 'ping' }));
    }, HEARTBEAT_INTERVAL_MILLISECONDS);
    const expires = this.now() + 10_000;
    const signature = createHmac('sha256', this.credentials.apiSecret)
      .update(`GET/realtime${expires}`)
      .digest('hex');
    socket.send(JSON.stringify({
      op: 'auth',
      args: [this.credentials.apiKey, expires, signature]
    }));
  }

  private async handleMessage(socket: BybitPrivateSocket, data: unknown): Promise<void> {
    if (!this.isCurrent(socket)) return;
    const message = parseJsonRecord(socketMessageText(data));
    if (message === undefined) return;

    if (message.op === 'auth') {
      if (message.success !== true) {
        console.error('[Bybit WS] auth failed', {
          accountId: this.exchangeAccountId.slice(0, 8),
          retCode: message.retCode,
          retMsg: message.ret_msg
        });
        this.failConnection(socket, `Bybit private stream auth failed: ${String(message.ret_msg ?? message.retCode ?? 'unknown')}`);
        return;
      }
      if (this.recoveryStarted) return;
      this.recoveryStarted = true;
      console.log('[Bybit WS] auth succeeded; starting REST recovery', {
        accountId: this.exchangeAccountId.slice(0, 8)
      });
      try {
        await this.recoverPendingPlans();
        console.log('[Bybit WS] REST recovery completed; subscribing to orders', {
          accountId: this.exchangeAccountId.slice(0, 8)
        });
        socket.send(JSON.stringify({ op: 'subscribe', args: ['order'] }));
        this.acceptingEvents = true;
        this.reconnectAttempt = 0;
        this.hasBeenReady = true;
        this.readiness?.resolve();
      } catch (error) {
        this.reportError(error);
        if (!this.isCurrent(socket)) return;
        if (this.hasBeenReady) {
          // A REST hiccup during a reconnect must not leave a live account
          // unmonitored: drop this socket and retry with backoff.
          this.handleDisconnect(socket, true);
        } else {
          this.failConnection(socket, 'Bybit private stream recovery failed');
        }
      }
      return;
    }

    if (!this.acceptingEvents || message.topic !== 'order' || !Array.isArray(message.data)) return;
    for (const value of message.data) {
      const event = toReconcilerEvent(value);
      if (event === undefined) continue;
      try {
        await this.reconciler.reconcile(this.exchangeAccountId, event);
      } catch (error) {
        this.reportError(error);
      }
    }
  }

  private async recoverPendingPlans(): Promise<void> {
    const orders = await this.recovery.getRecoveryOrders();
    console.log('[Bybit WS] order recovery result', {
      accountId: this.exchangeAccountId.slice(0, 8),
      count: orders.length
    });
    for (const order of orders) {
      const event = toReconcilerEvent(order);
      if (event !== undefined) await this.reconciler.reconcile(this.exchangeAccountId, event);
    }
  }

  private failConnection(socket: BybitPrivateSocket, message: string): void {
    // Authentication/recovery failures are fatal for this account. Retrying
    // the same credentials would only create a reconnect loop and duplicate
    // REST traffic; the caller can start the account again after fixing them.
    this.running = false;
    this.acceptingEvents = false;
    this.clearReconnectTimer();
    this.clearHeartbeatTimer();
    if (this.socket === socket) this.socket = undefined;
    this.readiness?.reject(new Error(message));
    try { socket.close(); } catch (error) { this.reportError(error); }
  }

  private handleDisconnect(socket: BybitPrivateSocket, closeSocket = false): void {
    if (this.socket !== socket) return;
    this.socket = undefined;
    this.acceptingEvents = false;
    this.clearHeartbeatTimer();
    if (closeSocket) socket.close();
    if (!this.running || this.reconnectTimer !== undefined) return;
    const delay = Math.min(
      INITIAL_RECONNECT_DELAY_MILLISECONDS * 2 ** this.reconnectAttempt,
      MAX_RECONNECT_DELAY_MILLISECONDS
    );
    this.reconnectAttempt += 1;
    this.reconnectTimer = this.scheduler.setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, delay);
  }

  private isCurrent(socket: BybitPrivateSocket): boolean {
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
}

export class BybitPrivateOrderStreamManager {
  private readonly streams = new Map<string, RegisteredStream>();
  private acceptingStarts = true;

  public constructor(
    private readonly accounts: ActiveAccountSource,
    private readonly credentialEncryptor: Pick<CredentialEncryptor, 'decrypt'>,
    private readonly createStream: BybitPrivateOrderStreamFactory
  ) {}

  public async start(): Promise<void> {
    for (const account of await this.accounts.listActive()) {
      if (account.exchange !== 'bybit') continue;
      try {
        await this.startAccount(account);
      } catch (error) {
        console.error(`[Bybit WS] Skipping account "${account.name}" after startup failure:`, error);
      }
    }
  }

  public async startAccount(account: ExchangeAccount): Promise<void> {
    if (account.exchange !== 'bybit') return;
    if (!this.acceptingStarts) throw new Error('Bybit private order stream manager is shutting down');
    if (this.streams.has(account.id)) return;
    const credentials = {
      apiKey: this.credentialEncryptor.decrypt(account.apiKey),
      apiSecret: this.credentialEncryptor.decrypt(account.apiSecret)
    };
    const registered: RegisteredStream = {
      account,
      stream: this.createStream(account, credentials),
      ready: false
    };
    this.streams.set(account.id, registered);
    registered.starting = Promise.resolve(registered.stream.start()).then(() => { registered.ready = true; });
    try {
      await registered.starting;
    } catch (error) {
      this.streams.delete(account.id);
      throw error;
    } finally {
      registered.starting = undefined;
    }
  }

  public async stopAccount(accountId: string): Promise<void> {
    const registered = this.streams.get(accountId);
    if (registered === undefined) return;
    registered.stopping = registered.stream.stop();
    await registered.stopping;
    this.streams.delete(accountId);
  }

  public async listActive(): Promise<readonly ExchangeAccount[]> {
    const active: ExchangeAccount[] = [];
    for (const [accountId, value] of this.streams) {
      if (!value.ready) continue;
      if (value.stream.isRunning?.() === false) {
        // The stream gave up (e.g. revoked API key). Trading without a stream
        // would leave TP/SL unreconciled, so drop it; reconnecting restarts it.
        console.error(`[Bybit WS] Stream for account "${value.account.name}" stopped; excluding it from dispatch`);
        this.streams.delete(accountId);
        continue;
      }
      active.push(value.account);
    }
    return active;
  }

  public async stop(): Promise<void> {
    this.acceptingStarts = false;
    await Promise.all([...this.streams.keys()].map((accountId) => this.stopAccount(accountId)));
  }
}

export function createBybitPrivateOrderStream(
  account: ExchangeAccount,
  credentials: ExchangeCredentials,
  recovery: BybitRecoverySource,
  reconciler: ExitPlanReconciler
): BybitPrivateOrderStream {
  return new BybitPrivateOrderStream(account.id, credentials, recovery, reconciler);
}

function toReconcilerEvent(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const orderId = stringValue(value.orderId);
  const clientOid = stringValue(value.orderLinkId ?? value.clientOid);
  const rawStatus = stringValue(value.orderStatus ?? value.planStatus);
  const status = mapStatus(rawStatus);
  const actualSize = stringValue(value.cumExecQty ?? value.actualSize ?? '0');
  const updatedAt = firstString(value.updatedTime, value.uTime, value.creationTime, value.cTime, orderId);
  if (orderId === undefined || clientOid === undefined || status === undefined || actualSize === undefined || updatedAt === undefined) return undefined;
  // Bybit emits several updates with the same updatedTime when a conditional
  // order fires (Triggered, then Filled). The reconciler drops an event whose id
  // it has already seen, so the id must change whenever status or fill changes.
  const eventId = `${updatedAt}:${rawStatus}:${actualSize}`;
  if (!/^\d+(?:\.\d+)?$/.test(actualSize)) return undefined;
  // Why a cancelled order was cancelled, e.g. CancelByReduceOnly when Bybit
  // trims reduce-only orders after a position shrinks; the reconciler re-places those TPs.
  const cancelType = stringValue(value.cancelType);
  return { orderId, clientOid, status, actualSize, eventId, ...(cancelType === undefined ? {} : { cancelType }) };
}

function mapStatus(value: string | undefined): 'live' | 'executing' | 'executed' | 'fail_execute' | 'cancelled' | undefined {
  switch (value) {
    case 'New': case 'Untriggered': case 'Triggered': case 'live': return 'live';
    case 'PartiallyFilled': case 'executing': return 'executing';
    // PartiallyFilledCanceled is terminal; cumExecQty carries the closed size.
    case 'Filled': case 'PartiallyFilledCanceled': case 'executed': return 'executed';
    case 'Rejected': case 'fail_execute': return 'fail_execute';
    case 'Cancelled': case 'Deactivated': case 'cancelled': return 'cancelled';
    default: return undefined;
  }
}

function firstString(...values: readonly unknown[]): string | undefined {
  for (const value of values) {
    const text = stringValue(value);
    if (text !== undefined) return text;
  }
  return undefined;
}

function stringValue(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonRecord(value: string | undefined): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : undefined;
  } catch { return undefined; }
}

function socketMessageText(data: unknown): string | undefined {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (Array.isArray(data) && data.every((item) => typeof item === 'number')) return Buffer.from(data).toString('utf8');
  return undefined;
}

class NodeBybitPrivateSocketFactory implements BybitPrivateSocketFactory {
  public create(url: string): BybitPrivateSocket { return new NodeBybitPrivateSocket(new WebSocket(url)); }
}

class NodeBybitPrivateSocket implements BybitPrivateSocket {
  public constructor(private readonly socket: WebSocket) {}
  public onOpen(listener: () => void): void { this.socket.on('open', listener); }
  public onMessage(listener: (data: unknown) => void): void { this.socket.on('message', (data: RawData) => listener(data)); }
  public onClose(listener: () => void): void { this.socket.on('close', listener); }
  public onError(listener: (error: unknown) => void): void { this.socket.on('error', listener); }
  public send(data: string): void { this.socket.send(data); }
  public close(): void { this.socket.close(); }
}

const nodeScheduler: BybitStreamScheduler = {
  setTimeout: (callback, delay) => setTimeout(callback, delay),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
  setInterval: (callback, delay) => setInterval(callback, delay),
  clearInterval: (handle) => clearInterval(handle as NodeJS.Timeout)
};

function createReadiness(): Readiness {
  let resolvePromise!: () => void;
  let rejectPromise!: (error: unknown) => void;
  let settled = false;
  const promise = new Promise<void>((resolve, reject) => {
    resolvePromise = () => { if (!settled) { settled = true; resolve(); } };
    rejectPromise = (error) => { if (!settled) { settled = true; reject(error); } };
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}
