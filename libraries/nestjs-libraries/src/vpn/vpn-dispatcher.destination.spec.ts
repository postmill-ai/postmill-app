import { describe, it, expect, vi, afterEach } from 'vitest';
import dns from 'node:dns';
import { VpnProxyRegion } from './vpn.types';

// Capture the dispatcher constructors so the connect hooks can be exercised
// without opening a socket or a real proxy connection.
const mocks = vi.hoisted(() => ({
  createConnection: vi.fn(),
  agent: vi.fn(function (this: unknown, opts: any) {
    return { kind: 'agent', opts };
  }),
  proxyAgent: vi.fn(function (this: unknown, opts: any) {
    return { kind: 'proxy-agent', opts };
  }),
  pool: vi.fn(function (this: unknown, origin: any, opts: any) {
    return { kind: 'pool', origin, opts };
  }),
  buildConnector: vi.fn(() => vi.fn()),
}));

vi.mock('undici', () => ({
  Agent: mocks.agent,
  ProxyAgent: mocks.proxyAgent,
  Pool: mocks.pool,
  buildConnector: mocks.buildConnector,
}));

vi.mock('socks', () => ({
  SocksClient: { createConnection: mocks.createConnection },
}));

import {
  buildVpnDispatcher,
  resolveSafeVpnDestination,
} from './vpn-dispatcher.factory';

const auth = { username: 'user', password: 'pass' };

const socksRegion: VpnProxyRegion = {
  id: 'socks',
  label: 'SOCKS',
  host: '203.0.113.7',
  port: 1080,
  protocol: 'socks5',
};

const httpRegion: VpnProxyRegion = {
  id: 'http',
  label: 'HTTP',
  host: '203.0.113.7',
  port: 8080,
  protocol: 'http-connect',
};

let dnsSpy: ReturnType<typeof vi.spyOn> | undefined;

afterEach(() => {
  dnsSpy?.mockRestore();
  dnsSpy = undefined;
  mocks.createConnection.mockReset();
});

function mockLookup(address: string) {
  mockLookupEntries([{ address, family: 4 }]);
}

function mockLookupEntries(entries: { address: string; family: number }[]) {
  dnsSpy = vi.spyOn(dns, 'lookup').mockImplementation(((
    _host: string,
    _opts: any,
    cb: any
  ) => cb(null, entries, entries[0]?.family ?? 4)) as any);
}

describe('resolveSafeVpnDestination', () => {
  it('rejects a literal private IP without a DNS lookup', async () => {
    dnsSpy = vi.spyOn(dns, 'lookup');
    await expect(resolveSafeVpnDestination('10.0.0.5')).rejects.toThrow(
      /Blocked IP/
    );
    expect(dnsSpy).not.toHaveBeenCalled();
  });

  it('rejects a hostname that resolves to a private IP', async () => {
    mockLookup('192.168.1.10');
    await expect(
      resolveSafeVpnDestination('service.vpn.internal')
    ).rejects.toThrow(/Blocked IP/);
  });

  it('returns the resolved public IP for a legitimate destination', async () => {
    mockLookup('203.0.113.42');
    await expect(resolveSafeVpnDestination('attacker.example')).resolves.toBe(
      '203.0.113.42'
    );
  });

  it('prefers the IPv4 entry when lookup returns AAAA before A', async () => {
    mockLookupEntries([
      { address: '2606:4700:4700::1111', family: 6 },
      { address: '203.0.113.42', family: 4 },
    ]);
    await expect(
      resolveSafeVpnDestination('graph.facebook.com')
    ).resolves.toBe('203.0.113.42');
  });

  it('keeps the IPv6 entry when it is the only resolved address', async () => {
    mockLookupEntries([{ address: '2606:4700:4700::1111', family: 6 }]);
    await expect(resolveSafeVpnDestination('v6.example')).resolves.toBe(
      '2606:4700:4700::1111'
    );
  });

  it('rejects when any entry resolves private even if an IPv4 entry is public', async () => {
    mockLookupEntries([
      { address: '203.0.113.42', family: 4 },
      { address: '10.0.0.9', family: 4 },
    ]);
    await expect(resolveSafeVpnDestination('mixed.example')).rejects.toThrow(
      /Blocked IP/
    );
  });
});

describe('buildVpnDispatcher destination guard', () => {
  it('rejects a private literal SOCKS destination before connecting', async () => {
    const dispatcher = buildVpnDispatcher(socksRegion, auth) as any;
    const callback = vi.fn();

    dispatcher.opts.connect(
      { hostname: '10.1.2.3', port: 443, protocol: 'https:' },
      callback
    );

    await vi.waitFor(() => expect(callback).toHaveBeenCalled());
    expect((callback.mock.calls[0][0] as Error).message).toMatch(/Blocked IP/);
    expect(mocks.createConnection).not.toHaveBeenCalled();
  });

  it('rejects a SOCKS destination hostname that resolves private', async () => {
    mockLookup('10.0.0.9');
    const dispatcher = buildVpnDispatcher(socksRegion, auth) as any;
    const callback = vi.fn();

    dispatcher.opts.connect(
      { hostname: 'service.vpn.internal', port: 443, protocol: 'https:' },
      callback
    );

    await vi.waitFor(() => expect(callback).toHaveBeenCalled());
    expect((callback.mock.calls[0][0] as Error).message).toMatch(/Blocked IP/);
    expect(mocks.createConnection).not.toHaveBeenCalled();
  });

  it('pins a validated public SOCKS destination to the resolved IP', async () => {
    mockLookup('203.0.113.42');
    mocks.createConnection.mockResolvedValue({ socket: {} });
    const dispatcher = buildVpnDispatcher(socksRegion, auth) as any;

    dispatcher.opts.connect(
      { hostname: 'attacker.example', port: 443, protocol: 'https:' },
      vi.fn()
    );

    await vi.waitFor(() =>
      expect(mocks.createConnection).toHaveBeenCalledTimes(1)
    );
    expect(mocks.createConnection.mock.calls[0][0].destination).toMatchObject({
      host: '203.0.113.42',
      port: 443,
    });
  });

  it('rejects a private HTTP-CONNECT destination before the tunnel', async () => {
    const dispatcher = buildVpnDispatcher(httpRegion, auth) as any;
    const tunnel = vi.fn();
    const pool = dispatcher.opts.factory('https://attacker.example', {
      connect: tunnel,
    });
    const callback = vi.fn();

    pool.opts.connect(
      { hostname: '127.0.0.1', port: '', protocol: 'https:' },
      callback
    );

    await vi.waitFor(() => expect(callback).toHaveBeenCalled());
    expect((callback.mock.calls[0][0] as Error).message).toMatch(/Blocked IP/);
    expect(tunnel).not.toHaveBeenCalled();
  });

  it('pins a validated public HTTP-CONNECT destination to the resolved IP', async () => {
    mockLookup('203.0.113.42');
    const dispatcher = buildVpnDispatcher(httpRegion, auth) as any;
    const tunnel = vi.fn();
    const pool = dispatcher.opts.factory('https://attacker.example', {
      connect: tunnel,
    });

    pool.opts.connect(
      { hostname: 'attacker.example', port: '8443', protocol: 'https:' },
      vi.fn()
    );

    await vi.waitFor(() => expect(tunnel).toHaveBeenCalledTimes(1));
    expect(tunnel.mock.calls[0][0]).toMatchObject({
      host: '203.0.113.42:8443',
    });
  });
});
