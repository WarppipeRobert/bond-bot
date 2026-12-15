export type SignalPayload = Record<string, unknown>;

export interface SignalEvent {
  readonly id: string;
  readonly receivedAt: string;
  readonly sourceIp: string;
  readonly payload: SignalPayload;
}

export type WebhookStatus = 'received' | 'published' | 'failed';

export interface WebhookRecord {
  readonly id: string;
  readonly receivedAt: Date;
  readonly sourceIp: string;
  readonly payload: SignalPayload;
  status: WebhookStatus;
  errorMessage?: string;
}
