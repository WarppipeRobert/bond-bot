import { describe, expect, it } from 'vitest';
import { SourceIpGuard } from '../src/security/source-ip-guard.js';

describe('SourceIpGuard', () => {
  it('allows an IPv4-mapped IPv6 address for an allowlisted IPv4 address', () => {
    const guard = new SourceIpGuard(['52.89.214.238']);

    expect(guard.isAllowed('::ffff:52.89.214.238')).toBe(true);
  });
});
