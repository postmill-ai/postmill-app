import { createHash } from 'crypto';

export function accountFingerprint(...parts: (string | undefined | null)[]): string {
  const input = parts.filter(p => p != null).join('|');
  return createHash('sha256').update(input).digest('hex');
}

/**
 * Fingerprint for a short-link account config.
 *
 * The custom domain is part of the identity (the same credentials pointed at a
 * different domain are a different config), so it is hashed alongside the
 * provider id and the canonical, sorted credentials.
 */
export function shortLinkAccountFingerprint(
  identifier: string,
  credentials?: Record<string, string> | null,
  customDomain?: string | null,
): string | undefined {
  if (!credentials || Object.keys(credentials).length === 0) {
    return undefined;
  }
  const canonical = Object.keys(credentials)
    .sort()
    .map((key) => `${key}=${credentials[key]}`)
    .join('&');
  return accountFingerprint(identifier, customDomain ?? '', canonical);
}
