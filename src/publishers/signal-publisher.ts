import type { SignalEvent } from '../domain/signal.js';

export interface SignalPublisher {
  publish(event: SignalEvent): Promise<void>;
}
