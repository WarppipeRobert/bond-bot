import type { SignalEvent } from '../domain/signal.js';

export interface SignalHandler {
  handleSignal(signal: SignalEvent): Promise<void>;
}
