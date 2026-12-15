import { randomUUID } from 'node:crypto';
import type { SignalEvent, SignalPayload, WebhookRecord } from '../domain/signal.js';
import type { SignalPublisher } from '../publishers/signal-publisher.js';
import type { WebhookRepository } from '../repositories/webhook-repository.js';
import { SecretGuard } from '../security/secret-guard.js';
import { SourceIpGuard } from '../security/source-ip-guard.js';
import { normalizeStrategyName } from '../strategies/strategy.js';

/** Resolves an alert's `strategy` to a registered strategy. */
export interface StrategyResolver {
  findByName(name: string): Promise<{ readonly id: number } | undefined>;
}

export interface ReceiveInput {
  readonly payload: SignalPayload;
  readonly sourceIp: string;
}

export type ReceiveResult =
  | { readonly kind: 'unauthorized' }
  | { readonly kind: 'rejected'; readonly reason: string }
  | { readonly kind: 'accepted'; readonly id: string };

export class WebhookService {
  private readonly sourceIpGuard: SourceIpGuard;
  private readonly secretGuard: SecretGuard;

  public constructor(
    sourceIpGuard: SourceIpGuard | readonly string[],
    secretGuard: SecretGuard | string,
    private readonly repository: WebhookRepository,
    private readonly publisher: SignalPublisher,
    /** When given, an alert's `strategy` must be a registered strategy. */
    private readonly strategies?: StrategyResolver
  ) {
    this.sourceIpGuard = Array.isArray(sourceIpGuard)
      ? new SourceIpGuard(sourceIpGuard)
      : (sourceIpGuard as SourceIpGuard);

    this.secretGuard = typeof secretGuard === 'string'
      ? new SecretGuard(secretGuard)
      : (secretGuard as SecretGuard);
  }

  public async receive(input: ReceiveInput): Promise<ReceiveResult> {
    if (!this.sourceIpGuard.isAllowed(input.sourceIp) || !this.secretGuard.isAllowed(input.payload)) {
      return { kind: 'unauthorized' };
    }

    let payload = input.payload;
    if (this.strategies !== undefined) {
      const name = normalizeStrategyName(payload.strategy);
      const strategy = name === undefined ? undefined : await this.strategies.findByName(name);
      if (strategy === undefined) {
        const reason = `Unknown strategy "${String(payload.strategy ?? '')}"`;
        console.warn(`[Webhook] Rejected alert: ${reason} (market: ${String(payload.market ?? '-')}). An admin can register it with /add_strategy.`);
        return { kind: 'rejected', reason };
      }
      // The dispatcher routes on this ID, which the alert itself cannot set.
      payload = { ...payload, strategyId: strategy.id };
    }

    const record = this.createRecord({ ...input, payload });
    await this.repository.createReceived(record);

    try {
      await this.publisher.publish(this.createSignalEvent(record));
    } catch (error: unknown) {
      try {
        await this.repository.markFailed(record.id, getErrorMessage(error));
      } catch {
        // Preserve the original publishing error when the failed-status update also fails.
      }
      throw error;
    }

    await this.repository.markPublished(record.id);
    return { kind: 'accepted', id: record.id };
  }

  private createRecord(input: ReceiveInput): WebhookRecord {
    return {
      id: randomUUID(),
      receivedAt: new Date(),
      sourceIp: input.sourceIp,
      payload: withoutSecret(input.payload),
      status: 'received'
    };
  }

  private createSignalEvent(record: WebhookRecord): SignalEvent {
    return {
      id: record.id,
      receivedAt: record.receivedAt.toISOString(),
      sourceIp: record.sourceIp,
      payload: record.payload
    };
  }
}

function withoutSecret(payload: SignalPayload): SignalPayload {
  const sanitizedPayload: SignalPayload = {};
  for (const key of Object.keys(payload)) {
    if (key !== 'secret') {
      sanitizedPayload[key] = payload[key];
    }
  }
  return sanitizedPayload;
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
