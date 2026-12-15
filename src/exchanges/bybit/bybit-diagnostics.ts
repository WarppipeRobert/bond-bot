import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const diagnosticsDirectory = join(process.cwd(), 'logs');
const diagnosticsPath = join(diagnosticsDirectory, 'bybit-debug.log');

export function writeBybitDiagnostic(event: Record<string, unknown>): void {
  try {
    mkdirSync(diagnosticsDirectory, { recursive: true });
    appendFileSync(diagnosticsPath, `${JSON.stringify({
      timestamp: new Date().toISOString(),
      ...event
    })}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Diagnostics must never affect trading or account connection.
  }
}

export function credentialFingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}
