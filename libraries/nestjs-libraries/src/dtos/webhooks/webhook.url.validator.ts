import {
  registerDecorator,
  ValidationArguments,
  ValidationOptions,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';
import { URL } from 'node:url';
import dns from 'node:dns/promises';
import net from 'node:net';

// Opt-in allowlist (1H risk register): admins may permit specific private CIDRs
// so self-hosted provider instances (Mastodon custom, self-hosted WordPress/Lemmy)
// on private networks remain reachable. Off by default — empty env means every
// private/loopback/link-local range stays blocked. HTTPS is still required.
let _allowedCidrCacheKey: string | undefined;
let _allowedCidrList: net.BlockList | null = null;

function getAllowedPrivateCidrs(): net.BlockList | null {
  const raw = process.env.SSRF_ALLOWED_PRIVATE_CIDRS ?? '';
  if (raw === _allowedCidrCacheKey) {
    return _allowedCidrList;
  }

  // Cache only a successfully parsed value. An invalid value must throw on
  // every call instead of leaving the previous key/list (or a null list)
  // cached under the invalid key, which would silently skip validation.
  if (!raw.trim()) {
    _allowedCidrCacheKey = raw;
    _allowedCidrList = null;
    return null;
  }

  const list = new net.BlockList();
  const errors: string[] = [];
  for (const entry of raw.split(',')) {
    const cidr = entry.trim();
    if (!cidr) continue;
    const [addr, prefixStr] = cidr.split('/');
    const version = net.isIP(addr);
    if (!version) {
      errors.push(`"${cidr}" is not a valid IPv4/IPv6 address`);
      continue;
    }
    const family = version === 4 ? 'ipv4' : 'ipv6';
    const maxPrefix = version === 4 ? 32 : 128;
    try {
      if (prefixStr === undefined) {
        list.addAddress(addr, family);
      } else {
        const prefix = Number(prefixStr);
        if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) {
          errors.push(
            `"${cidr}" has an invalid prefix length (must be 0-${maxPrefix} for ${family})`
          );
          continue;
        }
        list.addSubnet(addr, prefix, family);
      }
    } catch (err) {
      errors.push(`"${cidr}" could not be added: ${(err as Error).message}`);
    }
  }

  if (errors.length) {
    throw new Error(
      `Invalid SSRF_ALLOWED_PRIVATE_CIDRS entries: ${errors.join('; ')}`
    );
  }

  _allowedCidrCacheKey = raw;
  _allowedCidrList = list;
  return _allowedCidrList;
}

/**
 * Parse an IPv6 address into its eight 16-bit groups. Handles compressed (`::`),
 * fully expanded, zoned, and dotted-quad tails. Returns null when the input is
 * not a syntactically valid IPv6 address.
 */
function parseIPv6(ip: string): number[] | null {
  let value = ip.trim().toLowerCase();
  const zone = value.indexOf('%');
  if (zone !== -1) {
    value = value.slice(0, zone);
  }
  if (!value.includes(':')) return null;

  // Normalize an embedded dotted-quad tail (`::ffff:127.0.0.1`) to hex groups
  // before parsing, so dotted and hexadecimal spellings take the same path.
  if (value.includes('.')) {
    const lastColon = value.lastIndexOf(':');
    if (lastColon === -1) return null;
    const ipv4 = value.slice(lastColon + 1);
    if (net.isIP(ipv4) !== 4) return null;
    const [a, b, c, d] = ipv4.split('.').map(Number);
    const high = ((a << 8) | b).toString(16);
    const low = ((c << 8) | d).toString(16);
    value = `${value.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const halves = value.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  let groups: string[];
  if (halves.length === 2) {
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null;
    groups = [...head, ...new Array<string>(missing).fill('0'), ...tail];
  } else {
    if (head.length !== 8) return null;
    groups = head;
  }
  if (groups.length !== 8) return null;

  const parsed: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    parsed.push(parseInt(group, 16));
  }
  return parsed;
}

/** Render two consecutive IPv6 groups as the IPv4 address they embed. */
function embeddedIpv4(high: number, low: number): string {
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
}

/**
 * The IPv4 address embedded in an IPv4-mapped IPv6 address (`::ffff:0:0/96`),
 * in any spelling. Returns null for every other address.
 */
function extractMappedIpv4(ip: string): string | null {
  const groups = parseIPv6(ip);
  if (!groups) return null;
  if (
    groups[0] !== 0 ||
    groups[1] !== 0 ||
    groups[2] !== 0 ||
    groups[3] !== 0 ||
    groups[4] !== 0 ||
    groups[5] !== 0xffff
  ) {
    return null;
  }
  return embeddedIpv4(groups[6], groups[7]);
}

export function isAllowedPrivateIp(ip: string): boolean {
  const list = getAllowedPrivateCidrs();
  if (!list) return false;

  // Check the address plus, for an IPv4-mapped IPv6 (::ffff:a.b.c.d), the
  // extracted IPv4 — so an allowlisted IPv4 CIDR still matches the mapped form
  // whether it is spelled in dotted or hexadecimal notation.
  const candidates = [ip];
  const mapped = extractMappedIpv4(ip);
  if (mapped) candidates.push(mapped);

  for (const candidate of candidates) {
    const version = net.isIP(candidate);
    if (!version) continue;
    try {
      if (list.check(candidate, version === 4 ? 'ipv4' : 'ipv6')) {
        return true;
      }
    } catch {
      // ignore
    }
  }
  return false;
}

export function isBlockedIPv4(ip: string): boolean {
  const [a, b] = ip.split('.').map(Number);

  if ([a, b].some((n) => Number.isNaN(n))) return true;

  return (
    a === 0 ||                       // 0.0.0.0/8
    a === 10 ||                      // 10.0.0.0/8
    a === 127 ||                     // 127.0.0.0/8
    (a === 169 && b === 254) ||      // 169.254.0.0/16
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12
    (a === 192 && b === 168) ||      // 192.168.0.0/16
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10
    (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15
    a >= 224                         // multicast/reserved
  );
}

export function isBlockedIPv6(ip: string): boolean {
  const groups = parseIPv6(ip);
  if (!groups) return true; // fail closed on an unparseable IPv6 address

  // IPv4-mapped IPv6 (::ffff:0:0/96). WHATWG URL normalization rewrites the
  // dotted spelling to hexadecimal, so this must not rely on dotted notation.
  const mapped = extractMappedIpv4(ip);
  if (mapped) return isBlockedIPv4(mapped);

  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;

  // IPv4-compatible IPv6 (::/96) also carries an embedded IPv4 address. This
  // includes `::` (0.0.0.0) and `::1` (0.0.0.1), which are blocked as reserved.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isBlockedIPv4(embeddedIpv4(g6, g7));
  }

  // IPv4-translated (::ffff:0:0:0/96, RFC 2765). A stateless translator maps
  // these to the embedded IPv4 address, so apply the same policy.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return isBlockedIPv4(embeddedIpv4(g6, g7));
  }

  // 6to4 (2002::/16, RFC 3056) embeds the IPv4 address in bits 16-47.
  if (g0 === 0x2002) {
    return isBlockedIPv4(embeddedIpv4(g1, g2));
  }

  // NAT64 well-known prefix (64:ff9b::/96, RFC 6052). A NAT64 gateway
  // translates these to the embedded IPv4 address, so apply the same policy.
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isBlockedIPv4(embeddedIpv4(g6, g7));
  }

  return (
    (g0 & 0xffc0) === 0xfe80 || // link-local fe80::/10
    (g0 & 0xffc0) === 0xfec0 || // deprecated site-local fec0::/10
    (g0 & 0xfe00) === 0xfc00 || // unique local fc00::/7
    (g0 & 0xff00) === 0xff00    // multicast ff00::/8
  );
}

export function isBlockedIp(ip: string): boolean {
  // Admin opt-in escape hatch for self-hosted instances on private ranges.
  if (isAllowedPrivateIp(ip)) {
    return false;
  }

  const version = net.isIP(ip);
  if (version === 4) {
    return isBlockedIPv4(ip);
  }
  if (version === 6) {
    return isBlockedIPv6(ip);
  }
  return true;
}

/**
 * `isBlockedIp` for a DNS-lookup callback: returns the error to hand to the
 * callback instead of throwing. `isBlockedIp` throws when
 * SSRF_ALLOWED_PRIVATE_CIDRS is invalid, and a throw inside a dns.lookup
 * callback is uncaught and takes the process down. The connection fails closed.
 */
export function blockedIpError(ip: string): Error | null {
  try {
    return isBlockedIp(ip) ? new Error('Blocked IP') : null;
  } catch (err) {
    return err as Error;
  }
}

export async function isSafePublicHttpsUrl(
  value: unknown,
  options: { allowLoopbackHttp?: boolean } = {},
): Promise<boolean> {
  if (typeof value !== 'string' || !value.trim()) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const loopback = ['localhost', '127.0.0.1', '::1', 'host.docker.internal'].includes(hostname);
  const allowedLoopbackHttp = options.allowLoopbackHttp && parsed.protocol === 'http:' && loopback;

  if (parsed.protocol !== 'https:' && !allowedLoopbackHttp) {
    return false;
  }

  if (!parsed.hostname) {
    return false;
  }

  if (hostname === 'localhost' && !allowedLoopbackHttp) {
    return false;
  }

  // If user supplied a literal IP directly, validate it immediately
  const literalIpVersion = net.isIP(hostname);
  if (literalIpVersion) {
    return !isBlockedIp(hostname);
  }

  try {
    const records = await dns.lookup(hostname, { all: true });

    if (!records.length) {
      return false;
    }

    for (const record of records) {
      if (isBlockedIp(record.address)) {
        return false;
      }
    }

    return true;
  } catch {
    return false;
  }
}

@ValidatorConstraint({ name: 'IsSafeWebhookUrl', async: true })
export class IsSafeWebhookUrlConstraint implements ValidatorConstraintInterface {
  async validate(value: unknown, _args: ValidationArguments): Promise<boolean> {
    return isSafePublicHttpsUrl(value);
  }

  defaultMessage(_args: ValidationArguments): string {
    return 'URL must be a public HTTPS URL and must not resolve to localhost, private, loopback, or link-local addresses';
  }
}

export function IsSafeWebhookUrl(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      target: object.constructor,
      propertyName,
      options: validationOptions,
      validator: IsSafeWebhookUrlConstraint,
    });
  };
}