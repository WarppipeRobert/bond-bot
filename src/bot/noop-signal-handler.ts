import type { SignalEvent } from '../domain/signal.js';
import type { SignalHandler } from './signal-handler.js';

export class NoopSignalHandler implements SignalHandler {
  public async handleSignal(_signal: SignalEvent): Promise<void> {}
}
