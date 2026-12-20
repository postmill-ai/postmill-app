import { Agent } from 'undici';
import dns from 'node:dns';
import type { LookupFunction } from 'node:net';
import net from 'node:net';
import { blockedIpError } from './webhook.url.validator';

export type SafeFetchIpFamily = 4 | 6;

/**
 * DNS-pinned lookup shared by `ssrfSafeDispatcher` and non-undici clients (the
 * AWS S3 SDK's Node https.Agent). Every literal/resolved IP is checked with
 * `blockedIpError` and the socket connects to that same set, so a hostname cannot
 * rebind between validation and connection.
 */
export function createSsrfSafeLookup(
  ipFamily?: SafeFetchIpFamily,
): LookupFunction {
  return (hostname, options, callback) => {
    if (net.isIP(hostname)) {
      const family = net.isIP(hostname);
      const blocked = blockedIpError(hostname);
      if (blocked) {
        return callback(blocked, '', 0);
      }
      return options && (options as any).all
        ? callback(null, [{ address: hostname, family }] as any, family)
        : callback(null, hostname, family);
    }

    dns.lookup(
      hostname,
      { ...options, ...(ipFamily ? { family: ipFamily } : {}) },
      (err, address: any, family: any) => {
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
      },
    );
  };
}

/** Default (unpinned-family) lookup used by the shared dispatcher. */
export const ssrfSafeLookup: LookupFunction = createSsrfSafeLookup();

function createSsrfSafeDispatcher(ipFamily?: SafeFetchIpFamily): Agent {
  // Pins DNS resolution: every resolved IP is checked with `blockedIpError` and
  // the caller (undici) connects to that same set. Closes the TOCTOU window
  // `isSafePublicHttpsUrl` alone leaves open (see GHSA-f7jj-p389-4w45).
  // `autoSelectFamily` enables happy-eyeballs so a blackholed IPv6 route falls
  // back to IPv4; a per-request family handles endpoints with broken IPv6 TLS.
  return new Agent({
    connect: {
      timeout: 10_000,
      autoSelectFamily: true,
      lookup:
        ipFamily === undefined
          ? ssrfSafeLookup
          : createSsrfSafeLookup(ipFamily),
    },
  });
}

const dispatchers = new Map<SafeFetchIpFamily | undefined, Agent>();

export function getSsrfSafeDispatcher(ipFamily?: SafeFetchIpFamily): Agent {
  let dispatcher = dispatchers.get(ipFamily);
  if (!dispatcher) {
    dispatcher = createSsrfSafeDispatcher(ipFamily);
    dispatchers.set(ipFamily, dispatcher);
  }
  return dispatcher;
}

export const ssrfSafeDispatcher = getSsrfSafeDispatcher();
