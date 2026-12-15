import type { SignalPayload } from '../domain/signal.js';

export class SecretGuard {
  public constructor(private readonly secret: string) {}

  public isAllowed(payload: SignalPayload): boolean {
    return payload.secret === this.secret;
  }
}
