import { isIPv4 } from 'node:net';

export class SourceIpGuard {
  public constructor(private readonly allowedIps: readonly string[]) {}

  public isAllowed(sourceIp: string): boolean {
    return this.allowedIps.includes(normalizeSourceIp(sourceIp));
  }
}

function normalizeSourceIp(sourceIp: string): string {
  const mappedIpv4Prefix = '::ffff:';
  if (!sourceIp.startsWith(mappedIpv4Prefix)) {
    return sourceIp;
  }

  const mappedIpv4Address = sourceIp.slice(mappedIpv4Prefix.length);
  return isIPv4(mappedIpv4Address) ? mappedIpv4Address : sourceIp;
}
