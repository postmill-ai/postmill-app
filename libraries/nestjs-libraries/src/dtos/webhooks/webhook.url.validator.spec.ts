import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import dns from 'node:dns/promises';
import { isAllowedPrivateIp, isBlockedIp, isSafePublicHttpsUrl } from './webhook.url.validator';

vi.mock('node:dns/promises', () => ({ default: { lookup: vi.fn() } }));

describe('SSRF IP blocking', () => {
  const original = process.env.SSRF_ALLOWED_PRIVATE_CIDRS;

  beforeEach(() => {
    delete process.env.SSRF_ALLOWED_PRIVATE_CIDRS;
    vi.mocked(dns.lookup).mockReset();
  });

  afterEach(() => {
    if (original === undefined) {
      delete process.env.SSRF_ALLOWED_PRIVATE_CIDRS;
    } else {
      process.env.SSRF_ALLOWED_PRIVATE_CIDRS = original;
    }
  });

  it('blocks private/loopback/link-local by default', () => {
    expect(isBlockedIp('10.1.2.3')).toBe(true);
    expect(isBlockedIp('127.0.0.1')).toBe(true);
    expect(isBlockedIp('169.254.169.254')).toBe(true);
    expect(isBlockedIp('192.168.1.50')).toBe(true);
    expect(isBlockedIp('::1')).toBe(true);
  });

  it('allows ordinary public IPs', () => {
    expect(isBlockedIp('1.1.1.1')).toBe(false);
    expect(isBlockedIp('8.8.8.8')).toBe(false);
  });

  it('blocks IPv4-mapped IPv6 addresses in dotted and hexadecimal spellings', () => {
    expect(isBlockedIp('::ffff:127.0.0.1')).toBe(true);
    expect(isBlockedIp('::ffff:7f00:1')).toBe(true);
    expect(isBlockedIp('::ffff:10.1.2.3')).toBe(true);
    expect(isBlockedIp('::ffff:a01:203')).toBe(true);
    expect(isBlockedIp('::ffff:169.254.169.254')).toBe(true);
    expect(isBlockedIp('::ffff:a9fe:a9fe')).toBe(true);
    expect(isBlockedIp('::ffff:192.168.1.1')).toBe(true);
    expect(isBlockedIp('::ffff:c0a8:101')).toBe(true);
    expect(isBlockedIp('0:0:0:0:0:ffff:7f00:1')).toBe(true);
    expect(isBlockedIp('::ffff:8.8.8.8')).toBe(false);
    expect(isBlockedIp('::ffff:808:808')).toBe(false);
  });

  it('blocks non-canonical spellings of blocked IPv6 ranges', () => {
    expect(isBlockedIp('0:0:0:0:0:0:0:1')).toBe(true);
    expect(isBlockedIp('fe80:0:0:0:0:0:0:1')).toBe(true);
    expect(isBlockedIp('fd00:0:0:0:0:0:0:1')).toBe(true);
  });

  it('blocks the full link-local and deprecated site-local ranges', () => {
    expect(isBlockedIp('fe80::1')).toBe(true);
    expect(isBlockedIp('fe90::1')).toBe(true);
    expect(isBlockedIp('febf::1')).toBe(true);
    expect(isBlockedIp('fec0::1')).toBe(true);
    expect(isBlockedIp('feff::1')).toBe(true);
    // Parsed 16-bit groups, not string prefixes: expanded spellings count too.
    expect(isBlockedIp('FE90:0:0:0:0:0:0:1')).toBe(true);
    expect(isBlockedIp('FEC0:0:0:0:0:0:0:1')).toBe(true);
  });

  it('rejects link-local and site-local URL literals', async () => {
    for (const address of ['fe90::1', 'febf::1', 'fec0::1', 'feff::1']) {
      await expect(
        isSafePublicHttpsUrl(`https://[${address}]/secret.mp4`)
      ).resolves.toBe(false);
    }
  });

  it('rejects DNS answers in the link-local and site-local ranges', async () => {
    for (const address of ['fe90::1', 'febf::1', 'fec0::1', 'feff::1']) {
      vi.mocked(dns.lookup).mockResolvedValueOnce([
        { address, family: 6 },
      ] as any);
      await expect(
        isSafePublicHttpsUrl('https://media.example/secret.mp4')
      ).resolves.toBe(false);
    }
  });

  it('rejects URL spellings that normalize to blocked IPv4-mapped IPv6', async () => {
    await expect(
      isSafePublicHttpsUrl('https://[::ffff:127.0.0.1]/secret.mp4')
    ).resolves.toBe(false);
    await expect(
      isSafePublicHttpsUrl('https://[::ffff:7f00:1]/secret.mp4')
    ).resolves.toBe(false);
    await expect(
      isSafePublicHttpsUrl('https://[0:0:0:0:0:ffff:7f00:1]/secret.mp4')
    ).resolves.toBe(false);
    await expect(
      isSafePublicHttpsUrl('https://[::ffff:8.8.8.8]/secret.mp4')
    ).resolves.toBe(true);
  });

  it('rejects DNS results that are blocked IPv4-mapped IPv6 addresses', async () => {
    vi.mocked(dns.lookup).mockResolvedValueOnce([
      { address: '::ffff:7f00:1', family: 6 },
    ] as any);
    await expect(
      isSafePublicHttpsUrl('https://media.example/secret.mp4')
    ).resolves.toBe(false);

    vi.mocked(dns.lookup).mockResolvedValueOnce([
      { address: '::ffff:808:808', family: 6 },
    ] as any);
    await expect(
      isSafePublicHttpsUrl('https://media.example/secret.mp4')
    ).resolves.toBe(true);
  });

  it('blocks NAT64 well-known-prefix addresses that embed a blocked IPv4', async () => {
    expect(isBlockedIp('64:ff9b::7f00:1')).toBe(true);
    expect(isBlockedIp('64:ff9b::10.0.0.1')).toBe(true);
    expect(isBlockedIp('64:FF9B:0:0:0:0:A9FE:A9FE')).toBe(true);
    expect(isBlockedIp('64:ff9b::808:808')).toBe(false);
    await expect(
      isSafePublicHttpsUrl('https://[64:ff9b::127.0.0.1]/secret.mp4')
    ).resolves.toBe(false);
  });

  it('blocks 6to4 and IPv4-translated addresses that embed a blocked IPv4', async () => {
    expect(isBlockedIp('2002:a00:1::1')).toBe(true);
    expect(isBlockedIp('2002:a9fe:a9fe::1')).toBe(true);
    expect(isBlockedIp('::ffff:0:a00:1')).toBe(true);
    // Expanded and upper-case spellings must be decoded the same way.
    expect(isBlockedIp('2002:0A00:0001:0000:0000:0000:0000:0001')).toBe(true);
    expect(isBlockedIp('0:0:0:0:FFFF:0:A00:1')).toBe(true);
    expect(isBlockedIp('::ffff:0:10.0.0.1')).toBe(true);
    // Public embedded IPv4 addresses stay allowed.
    expect(isBlockedIp('2002:808:808::1')).toBe(false);
    expect(isBlockedIp('::ffff:0:8.8.8.8')).toBe(false);
    await expect(
      isSafePublicHttpsUrl('https://[2002:a00:1::1]/secret.mp4')
    ).resolves.toBe(false);
    await expect(
      isSafePublicHttpsUrl('https://[::ffff:0:a00:1]/secret.mp4')
    ).resolves.toBe(false);
    await expect(
      isSafePublicHttpsUrl('https://[2002:808:808::1]/secret.mp4')
    ).resolves.toBe(true);
  });

  it('rejects DNS results that embed a blocked IPv4 via 6to4 or IPv4-translated', async () => {
    for (const address of ['2002:a00:1::1', '::ffff:0:a00:1']) {
      vi.mocked(dns.lookup).mockResolvedValueOnce([
        { address, family: 6 },
      ] as any);
      await expect(
        isSafePublicHttpsUrl('https://media.example/secret.mp4')
      ).resolves.toBe(false);
    }

    vi.mocked(dns.lookup).mockResolvedValueOnce([
      { address: '2002:808:808::1', family: 6 },
    ] as any);
    await expect(
      isSafePublicHttpsUrl('https://media.example/secret.mp4')
    ).resolves.toBe(true);
  });

  it('does not allowlist anything when env is unset', () => {
    expect(isAllowedPrivateIp('10.1.2.3')).toBe(false);
  });

  it('un-blocks only IPs inside an opt-in allowlisted CIDR', () => {
    process.env.SSRF_ALLOWED_PRIVATE_CIDRS = '10.0.0.0/8,192.168.5.0/24';

    // inside the allowlist -> no longer blocked
    expect(isBlockedIp('10.1.2.3')).toBe(false);
    expect(isBlockedIp('192.168.5.10')).toBe(false);
    expect(isAllowedPrivateIp('10.1.2.3')).toBe(true);

    // private but OUTSIDE the allowlist -> still blocked
    expect(isBlockedIp('192.168.6.10')).toBe(true);
    expect(isBlockedIp('172.16.0.1')).toBe(true);
    // cloud metadata is not in the allowlist -> still blocked
    expect(isBlockedIp('169.254.169.254')).toBe(true);
  });

  it('matches an allowlisted IPv4 CIDR via its IPv4-mapped IPv6 form', () => {
    process.env.SSRF_ALLOWED_PRIVATE_CIDRS = '10.0.0.0/8';
    expect(isBlockedIp('::ffff:10.0.0.5')).toBe(false);
    expect(isBlockedIp('::ffff:a00:5')).toBe(false);
    expect(isBlockedIp('::ffff:ac10:1')).toBe(true);
  });

  it('supports IPv6 CIDRs', () => {
    process.env.SSRF_ALLOWED_PRIVATE_CIDRS = 'fd00::/8';
    expect(isBlockedIp('fd00::1234')).toBe(false);
    // outside the range -> still blocked
    expect(isBlockedIp('fe80::1')).toBe(true);
  });

  it('keeps the CIDR allowlist authoritative for 6to4 and IPv4-translated addresses', () => {
    process.env.SSRF_ALLOWED_PRIVATE_CIDRS = '2002::/16';
    expect(isBlockedIp('2002:a00:1::1')).toBe(false);
    // Outside the allowlisted prefix stays blocked.
    expect(isBlockedIp('::ffff:0:a00:1')).toBe(true);

    process.env.SSRF_ALLOWED_PRIVATE_CIDRS = '::ffff:0:0:0/96';
    expect(isBlockedIp('::ffff:0:a00:1')).toBe(false);
    expect(isBlockedIp('2002:a00:1::1')).toBe(true);
  });

  it('allows link-local and site-local ranges only when explicitly allowlisted', () => {
    process.env.SSRF_ALLOWED_PRIVATE_CIDRS = 'fe80::/10';
    expect(isBlockedIp('fe90::1')).toBe(false);
    expect(isBlockedIp('febf::1')).toBe(false);
    expect(isBlockedIp('fec0::1')).toBe(true);

    process.env.SSRF_ALLOWED_PRIVATE_CIDRS = 'fec0::/10';
    expect(isBlockedIp('fec0::1')).toBe(false);
    expect(isBlockedIp('feff::1')).toBe(false);
    expect(isBlockedIp('fe90::1')).toBe(true);
  });

  it('throws on malformed entries at parse time', () => {
    process.env.SSRF_ALLOWED_PRIVATE_CIDRS = 'not-an-ip,10.0.0.0/8,,/24';
    expect(() => isBlockedIp('10.1.2.3')).toThrow(/not a valid IPv4\/IPv6/);
  });

  it('keeps throwing on every call after an invalid config replaces a valid one', () => {
    process.env.SSRF_ALLOWED_PRIVATE_CIDRS = '10.0.0.0/8';
    expect(isBlockedIp('10.1.2.3')).toBe(false);

    process.env.SSRF_ALLOWED_PRIVATE_CIDRS = 'not-an-ip';
    expect(() => isBlockedIp('10.1.2.3')).toThrow(/not a valid IPv4\/IPv6/);
    expect(() => isBlockedIp('10.1.2.3')).toThrow(/not a valid IPv4\/IPv6/);
  });

  it('keeps throwing on every call when the first config is invalid', () => {
    process.env.SSRF_ALLOWED_PRIVATE_CIDRS = 'not-an-ip';
    expect(() => isBlockedIp('10.1.2.3')).toThrow(/not a valid IPv4\/IPv6/);
    expect(() => isBlockedIp('10.1.2.3')).toThrow(/not a valid IPv4\/IPv6/);
  });

  it('throws on out-of-range prefix lengths', () => {
    process.env.SSRF_ALLOWED_PRIVATE_CIDRS = '10.0.0.0/33';
    expect(() => isBlockedIp('10.1.2.3')).toThrow(
      /invalid prefix length \(must be 0-32/
    );
  });

  it('throws on negative prefix lengths', () => {
    process.env.SSRF_ALLOWED_PRIVATE_CIDRS = '10.0.0.0/-1';
    expect(() => isBlockedIp('10.1.2.3')).toThrow(
      /invalid prefix length \(must be 0-32/
    );
  });

  it('throws on IPv6 prefix lengths out of range', () => {
    process.env.SSRF_ALLOWED_PRIVATE_CIDRS = 'fd00::/129';
    expect(() => isBlockedIp('fd00::1')).toThrow(
      /invalid prefix length \(must be 0-128/
    );
  });

  it('allows loopback HTTP only with the explicit store option and a CIDR allowlist', async () => {
    await expect(isSafePublicHttpsUrl('http://127.0.0.1:4200/api')).resolves.toBe(false);
    await expect(isSafePublicHttpsUrl('http://127.0.0.1:4200/api', { allowLoopbackHttp: true })).resolves.toBe(false);
    process.env.SSRF_ALLOWED_PRIVATE_CIDRS = '127.0.0.0/8';
    await expect(isSafePublicHttpsUrl('http://127.0.0.1:4200/api', { allowLoopbackHttp: true })).resolves.toBe(true);
    await expect(isSafePublicHttpsUrl('http://example.com/api', { allowLoopbackHttp: true })).resolves.toBe(false);
  });

  it('accepts a bare address and a /8 CIDR', () => {
    process.env.SSRF_ALLOWED_PRIVATE_CIDRS = '10.0.0.0/8';
    expect(isBlockedIp('10.1.2.3')).toBe(false);
  });
});
