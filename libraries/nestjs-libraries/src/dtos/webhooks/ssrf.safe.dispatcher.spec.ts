import { describe, it, expect, vi, beforeEach } from 'vitest';
import dns from 'node:dns';

// Capture the Agent constructor options so the connect hardening is asserted
// without opening a socket. The exported dispatcher is the object this mock returns.
vi.mock('undici', () => ({
  Agent: vi.fn(function (this: unknown, opts: unknown) {
    return { opts };
  }),
}));
vi.mock('node:dns', () => ({ default: { lookup: vi.fn() } }));

import {
  createSsrfSafeLookup,
  getSsrfSafeDispatcher,
  ssrfSafeDispatcher,
  ssrfSafeLookup,
} from './ssrf.safe.dispatcher';

const connect = (ssrfSafeDispatcher as any).opts.connect;

describe('ssrfSafeDispatcher', () => {
  beforeEach(() => {
    vi.mocked(dns.lookup).mockReset();
  });

  it('restores the 10s connect timeout and keeps happy-eyeballs enabled', () => {
    expect(connect.timeout).toBe(10_000);
    expect(connect.autoSelectFamily).toBe(true);
  });

  it.each([4, 6] as const)('caches the IPv%s dispatcher and passes its family to DNS', (family) => {
    const dispatcher = getSsrfSafeDispatcher(family);
    expect(getSsrfSafeDispatcher(family)).toBe(dispatcher);

    vi.mocked(dns.lookup).mockImplementation(((
      _hostname: string,
      _options: unknown,
      callback: (err: null, addresses: Array<{ address: string; family: number }>) => void,
    ) => callback(null, [{ address: family === 4 ? '93.184.215.14' : '2606:2800:220:1:248:1893:25c8:1946', family }])) as any);
    const familyConnect = (dispatcher as any).opts.connect;
    familyConnect.lookup('example.com', { all: true }, () => {});

    expect(dns.lookup).toHaveBeenCalledWith(
      'example.com',
      expect.objectContaining({ all: true, family }),
      expect.any(Function),
    );
  });

  it('reuses the default cached dispatcher', () => {
    expect(getSsrfSafeDispatcher()).toBe(ssrfSafeDispatcher);
    expect(connect.lookup).toBe(ssrfSafeLookup);
  });

  it('exports the same lookup for Node HTTP agents (AWS S3 SDK)', () => {
    let err: Error | null = null;
    ssrfSafeLookup('127.0.0.1', {}, (e) => {
      err = e;
    });
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/Blocked IP/);

    const familyLookup = createSsrfSafeLookup(4);
    vi.mocked(dns.lookup).mockImplementation(((
      _hostname: string,
      _options: unknown,
      callback: (err: null, address: string, family: number) => void,
    ) => callback(null, '93.184.215.14', 4)) as any);
    const args: unknown[] = [];
    familyLookup('example.com', {}, (...a: unknown[]) => args.push(...a));
    expect(dns.lookup).toHaveBeenCalledWith(
      'example.com',
      expect.objectContaining({ family: 4 }),
      expect.any(Function),
    );
    expect(args[0]).toBeNull();
  });

  it('keeps the DNS-pinning lookup: blocked literal IPs are rejected', () => {
    let err: Error | null = null;
    connect.lookup('127.0.0.1', {}, (e: Error) => {
      err = e;
    });
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/Blocked IP/);
  });

  it('rejects a blocked address returned by family-filtered DNS', () => {
    vi.mocked(dns.lookup).mockImplementation(((
      _hostname: string,
      _options: unknown,
      callback: (err: null, addresses: Array<{ address: string; family: number }>) => void,
    ) => callback(null, [{ address: '127.0.0.1', family: 4 }])) as any);
    const ipv4Connect = (getSsrfSafeDispatcher(4) as any).opts.connect;
    let err: Error | null = null;

    ipv4Connect.lookup('example.com', { all: true }, (e: Error) => {
      err = e;
    });

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/Blocked IP/);
  });

  it('hands an invalid SSRF_ALLOWED_PRIVATE_CIDRS to the callback instead of throwing', () => {
    const original = process.env.SSRF_ALLOWED_PRIVATE_CIDRS;
    process.env.SSRF_ALLOWED_PRIVATE_CIDRS = 'not-an-ip';

    try {
      vi.mocked(dns.lookup).mockImplementation(((
        _hostname: string,
        _options: unknown,
        callback: (err: null, addresses: Array<{ address: string; family: number }>) => void,
      ) => callback(null, [{ address: '93.184.215.14', family: 4 }])) as any);

      const hostErrors: Error[] = [];
      expect(() =>
        connect.lookup('example.com', { all: true }, (e: Error) => {
          hostErrors.push(e);
        }),
      ).not.toThrow();

      const literalErrors: Error[] = [];
      expect(() =>
        connect.lookup('93.184.215.14', {}, (e: Error) => {
          literalErrors.push(e);
        }),
      ).not.toThrow();

      expect(hostErrors).toHaveLength(1);
      expect(hostErrors[0].message).toMatch(/Invalid SSRF_ALLOWED_PRIVATE_CIDRS/);
      expect(literalErrors).toHaveLength(1);
      expect(literalErrors[0].message).toMatch(/Invalid SSRF_ALLOWED_PRIVATE_CIDRS/);
    } finally {
      if (original === undefined) {
        delete process.env.SSRF_ALLOWED_PRIVATE_CIDRS;
      } else {
        process.env.SSRF_ALLOWED_PRIVATE_CIDRS = original;
      }
    }
  });

  it('pins public literal IPs straight through', () => {
    const args: unknown[] = [];
    connect.lookup('93.184.215.14', {}, (...a: unknown[]) => args.push(...a));
    expect(args[0]).toBeNull();
    expect(args[1]).toBe('93.184.215.14');
    expect(args[2]).toBe(4);
  });

  it('rejects a hexadecimal IPv4-mapped loopback literal', () => {
    let err: Error | null = null;
    connect.lookup('::ffff:7f00:1', {}, (e: Error) => {
      err = e;
    });
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/Blocked IP/);
  });

  it('rejects a hexadecimal IPv4-mapped private DNS result', () => {
    vi.mocked(dns.lookup).mockImplementation(((
      _hostname: string,
      _options: unknown,
      callback: (err: null, addresses: Array<{ address: string; family: number }>) => void,
    ) => callback(null, [{ address: '::ffff:a00:5', family: 6 }])) as any);
    let err: Error | null = null;

    connect.lookup('example.com', { all: true }, (e: Error) => {
      err = e;
    });

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/Blocked IP/);
  });

  it('rejects a NAT64 DNS result that embeds a private IPv4', () => {
    vi.mocked(dns.lookup).mockImplementation(((
      _hostname: string,
      _options: unknown,
      callback: (err: null, addresses: Array<{ address: string; family: number }>) => void,
    ) => callback(null, [{ address: '64:ff9b::a00:5', family: 6 }])) as any);
    let err: Error | null = null;

    connect.lookup('example.com', { all: true }, (e: Error) => {
      err = e;
    });

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/Blocked IP/);
  });

  it('rejects 6to4 and IPv4-translated literals and DNS results that embed a blocked IPv4', () => {
    const addresses = ['2002:a00:1::1', '::ffff:0:a00:1'];

    for (const address of addresses) {
      let err: Error | null = null;
      connect.lookup(address, {}, (e: Error) => {
        err = e;
      });
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(/Blocked IP/);
    }

    for (const address of addresses) {
      vi.mocked(dns.lookup).mockImplementationOnce(((
        _hostname: string,
        _options: unknown,
        callback: (err: null, addresses: Array<{ address: string; family: number }>) => void,
      ) => callback(null, [{ address, family: 6 }])) as any);
      let err: Error | null = null;

      connect.lookup('example.com', { all: true }, (e: Error) => {
        err = e;
      });

      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(/Blocked IP/);
    }
  });

  it('rejects link-local and deprecated site-local literals and DNS results', () => {
    const addresses = ['fe90::1', 'febf::1', 'fec0::1', 'feff::1'];

    for (const address of addresses) {
      let err: Error | null = null;
      connect.lookup(address, {}, (e: Error) => {
        err = e;
      });
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(/Blocked IP/);
    }

    for (const address of addresses) {
      vi.mocked(dns.lookup).mockImplementationOnce(((
        _hostname: string,
        _options: unknown,
        callback: (err: null, addresses: Array<{ address: string; family: number }>) => void,
      ) => callback(null, [{ address, family: 6 }])) as any);
      let err: Error | null = null;

      connect.lookup('example.com', { all: true }, (e: Error) => {
        err = e;
      });

      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(/Blocked IP/);
    }
  });
});
