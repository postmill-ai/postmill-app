import { Agent, Pool, ProxyAgent, buildConnector, Dispatcher } from 'undici';
import dns from 'node:dns';
import net from 'node:net';
import { SocksClient } from 'socks';
import {
  blockedIpError,
  isBlockedIp,
} from '@postmill-ai/nestjs-libraries/dtos/webhooks/webhook.url.validator';
import { VpnProxyAuth, VpnProxyRegion } from './vpn.types';

const CONNECT_TIMEOUT = 10_000;

// SSRF lookup hook (mirrors ssrfSafeDispatcher) — applied to the leg that
// connects to the proxy itself so the hop to the proxy can't be redirected to a
// private IP via DNS.
const ssrfLookup: net.LookupFunction = (hostname, options, callback) => {
  if (net.isIP(hostname)) {
    const family = net.isIP(hostname);
    const blocked = blockedIpError(hostname);
    if (blocked) {
      return callback(blocked, '', 0);
    }
    return (options as any) && (options as any).all
      ? callback(null, [{ address: hostname, family }] as any, family)
      : callback(null, hostname, family);
  }

  dns.lookup(hostname, options as any, (err, address: any, family: any) => {
    if (err) return callback(err, '', 0);
    if (Array.isArray(address)) {
      for (const entry of address) {
        const blocked = blockedIpError(entry.address);
        if (blocked) {
          return callback(blocked, '', 0);
        }
      }
      return callback(null, address as any, 0);
    }
    const blocked = blockedIpError(address);
    if (blocked) {
      return callback(blocked, '', 0);
    }
    callback(null, address, family);
  });
};

// Resolve a proxy hostname to a validated public IP, applying the same SSRF
// checks as ssrfLookup. The `socks` package resolves the proxy host itself, so
// to pin the SOCKS proxy-connect leg we resolve+validate here and hand SocksClient
// a literal IP. Re-resolved per connection → not bypassable via DNS rebinding.
export function resolveSafeProxyHost(host: string): Promise<string> {
  return new Promise((resolve, reject) => {
    ssrfLookup(host, { all: true } as any, (err, address: any) => {
      if (err) return reject(err);
      const first = Array.isArray(address) ? address[0]?.address : address;
      if (!first) {
        return reject(new Error(`VPN proxy host did not resolve: ${host}`));
      }
      resolve(first);
    });
  });
}

// Validate the request destination through the SAME SSRF gate before the proxy
// is asked to connect to it. A proxy resolves the destination itself, so the
// connect-time DNS pin `ssrfSafeDispatcher` gives direct requests does not
// apply here. Resolving + pinning the destination to a validated literal IP
// means a hostname that resolves privately — locally or at the proxy — fails
// closed without reaching the proxy's destination-connect step.
export function resolveSafeVpnDestination(host: string): Promise<string> {
  return new Promise((resolve, reject) => {
    ssrfLookup(host, { all: true } as any, (err, address: any) => {
      if (err) return reject(err);
      const entries = Array.isArray(address) ? address : [{ address }];
      // ssrfLookup already validated every entry. Prefer IPv4 when the host is
      // dual-stack: host DNS order is verbatim, and an IPv4-only VPN proxy
      // cannot CONNECT/SOCKS to an IPv6 literal.
      const chosen =
        entries.find((entry) => net.isIP(entry?.address) === 4) ?? entries[0];
      const first = chosen?.address;
      if (!first) {
        return reject(new Error(`VPN destination did not resolve: ${host}`));
      }
      resolve(first);
    });
  });
}

// Wrap the ProxyAgent tunnel connector so the destination is resolved and
// validated, then pinned to a literal IP. ProxyAgent resolves the destination
// at the proxy, so without this hook the CONNECT leg bypasses the SSRF gate.
function guardHttpConnectFactory(origin: string, options: any) {
  const tunnelConnect = options?.connect;
  if (typeof tunnelConnect !== 'function') {
    return new Pool(origin, options);
  }
  return new Pool(origin, {
    ...options,
    connect(opts: any, callback: any) {
      resolveSafeVpnDestination(opts.hostname)
        .then((safeDestination) => {
          const literal =
            net.isIP(safeDestination) === 6
              ? `[${safeDestination}]`
              : safeDestination;
          // ProxyAgent's tunnel connector appends the default port only when
          // `opts.port` is falsy; preserve that convention when pinning.
          const host = opts.port ? `${literal}:${Number(opts.port)}` : literal;
          tunnelConnect({ ...opts, host }, callback);
        })
        .catch((err: Error) => callback(err, null));
    },
  });
}

// Build an undici Dispatcher that egresses through a VPN region's proxy.
// SOCKS5 has no native undici support — we open the socket via the `socks`
// package and hand the connected socket to undici's own connector so undici
// still owns TLS/ALPN/cert validation. HTTP-CONNECT uses undici's ProxyAgent.
export function buildVpnDispatcher(
  region: VpnProxyRegion,
  auth: VpnProxyAuth,
): Dispatcher {
  // Reject a proxy pointed at a literal private/loopback IP up front. Hostnames
  // are additionally pinned at connect time — resolveSafeProxyHost (SOCKS path)
  // and ProxyAgent's proxyTls.lookup (HTTP path) re-validate the resolved
  // address so neither leg can be redirected to a private IP.
  if (net.isIP(region.host) && isBlockedIp(region.host)) {
    throw new Error(`VPN proxy host is not a public endpoint: ${region.host}`);
  }

  // Auth is optional — an org's own proxy may be open on a trusted network.
  const hasAuth = !!auth.username;

  if (region.protocol === 'http-connect') {
    const token = hasAuth
      ? 'Basic ' + Buffer.from(`${auth.username}:${auth.password}`).toString('base64')
      : undefined;
    return new ProxyAgent({
      uri: `http://${region.host}:${region.port}`,
      ...(token ? { token } : {}),
      // Validate + pin the CONNECT destination (guarded tunnel factory) …
      factory: guardHttpConnectFactory,
      // … and pin the proxy leg itself. Without proxyTls.lookup ProxyAgent's
      // internal client resolves the proxy host directly, bypassing the gate.
      proxyTls: { lookup: ssrfLookup },
      connect: { lookup: ssrfLookup, timeout: CONNECT_TIMEOUT },
    } as any);
  }

  const connector = buildConnector({ timeout: CONNECT_TIMEOUT });
  return new Agent({
    connect(opts: any, callback: any) {
      // DNS-pin the proxy host: resolve+validate to a public IP before SocksClient
      // connects, so the SOCKS proxy-connect leg can't be pointed at an internal
      // address via a hostname that resolves private (or DNS rebinding).
      // Validate + pin the destination too: the proxy resolves it, so the
      // SOCKS leg would otherwise bypass the SSRF gate entirely.
      Promise.all([
        resolveSafeProxyHost(region.host),
        resolveSafeVpnDestination(opts.hostname),
      ])
        .then(([safeHost, safeDestination]) =>
          SocksClient.createConnection({
            proxy: {
              host: safeHost,
              port: region.port,
              type: 5,
              ...(hasAuth ? { userId: auth.username, password: auth.password } : {}),
            },
            command: 'connect',
            destination: {
              host: safeDestination,
              port: Number(opts.port) || 443,
            },
            timeout: CONNECT_TIMEOUT,
          })
        )
        .then(({ socket }) => {
          // Let undici upgrade the raw SOCKS socket to TLS (ALPN/H2, cert check).
          connector({ ...opts, httpSocket: socket }, callback);
        })
        .catch((err: Error) => callback(err, null));
    },
  });
}
