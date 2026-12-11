import { sign, verify, SignOptions } from 'jsonwebtoken';
import { hashSync, compareSync } from 'bcrypt';
import crypto from 'crypto';

const GCM_ALGORITHM = 'aes-256-gcm';
const GCM_IV_LENGTH = 12;
const GCM_TAG_LENGTH = 16;
const V2_PREFIX = 'v2:';

/**
 * Every token we mint states what it is for. Verification sites check the
 * purpose they expect, so a password-reset or activation token can never be
 * replayed as a login session even though all tokens share `JWT_SECRET`.
 */
export const JWT_PURPOSE = {
  session: 'session',
  passwordReset: 'password-reset',
  activation: 'activation',
  invite: 'invite',
  webhook: 'webhook',
  extension: 'extension',
  credentials: 'credentials',
  billing: 'billing',
} as const;

export type JwtPurpose = (typeof JWT_PURPOSE)[keyof typeof JWT_PURPOSE];

/**
 * Purpose-specific lifetimes. A reset link lives for 20 minutes and an
 * activation link for a day; only sessions get the 30-day sliding window.
 */
const JWT_EXPIRES_IN: Record<JwtPurpose, SignOptions['expiresIn']> = {
  [JWT_PURPOSE.session]: '30d',
  [JWT_PURPOSE.passwordReset]: '20m',
  [JWT_PURPOSE.activation]: '24h',
  [JWT_PURPOSE.invite]: '1h',
  [JWT_PURPOSE.webhook]: '30d',
  [JWT_PURPOSE.extension]: '30d',
  [JWT_PURPOSE.credentials]: '30d',
  [JWT_PURPOSE.billing]: '30d',
};

function getEncryptionKey(): Buffer {
  if (process.env.ENCRYPTION_KEY) {
    // Accept base64 or hex; auto-detect by length
    const raw = process.env.ENCRYPTION_KEY;
    // If it's 44 chars of base64 (32 bytes encoded), decode as base64
    if (raw.length === 44 && /^[A-Za-z0-9+/=]+$/.test(raw)) {
      const buf = Buffer.from(raw, 'base64');
      if (buf.length === 32) return buf;
    }
    // Try hex (64 hex chars for 32 bytes)
    if (raw.length === 64 && /^[0-9a-fA-F]+$/.test(raw)) {
      const buf = Buffer.from(raw, 'hex');
      if (buf.length === 32) return buf;
    }
    // Fall back to deriving from the raw string
    const buf = Buffer.from(raw, 'utf8');
    if (buf.length >= 32) return buf.subarray(0, 32);
    // Pad if too short
    return crypto.createHash('sha256').update(raw).digest();
  }
  // Fall back to deriving from JWT_SECRET
  return crypto.createHash('sha256').update(process.env.JWT_SECRET || '').digest();
}

function encryptGcm(utf8Plaintext: string): string {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(GCM_IV_LENGTH);
  const cipher = crypto.createCipheriv(GCM_ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(utf8Plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return V2_PREFIX + Buffer.concat([iv, encrypted, tag]).toString('base64');
}

function decryptGcm(stored: string): string {
  const payload = Buffer.from(stored.slice(V2_PREFIX.length), 'base64');
  const iv = payload.subarray(0, GCM_IV_LENGTH);
  const tag = payload.subarray(payload.length - GCM_TAG_LENGTH);
  const encrypted = payload.subarray(GCM_IV_LENGTH, payload.length - GCM_TAG_LENGTH);
  const key = getEncryptionKey();
  const decipher = crypto.createDecipheriv(GCM_ALGORITHM, key, iv);
  decipher.setAuthTag(tag);
  const out = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return out.toString('utf8');
}

export class AuthService {
  static hashPassword(password: string) {
    return hashSync(password, 12);
  }
  static comparePassword(password: string, hash: string) {
    return compareSync(password, hash);
  }
  static signJWT(
    value: object,
    purpose: JwtPurpose,
    expiresIn?: SignOptions['expiresIn']
  ) {
    const ttl = expiresIn ?? JWT_EXPIRES_IN[purpose];
    if (ttl === undefined || ttl === null) {
      // Never mint a token without an expiry: an unknown purpose would
      // otherwise fall through to jsonwebtoken's "no expiry" behaviour.
      throw new Error(`AuthService.signJWT: unknown JWT purpose "${purpose}"`);
    }
    return sign({ ...value, purpose }, process.env.JWT_SECRET!, {
      expiresIn: ttl,
    });
  }
  static verifyJWT(token: string) {
    return verify(token, process.env.JWT_SECRET!, { algorithms: ['HS256'] });
  }

  /**
   * True when a verified payload may authenticate as a session.
   *
   * New tokens carry `purpose: 'session'`. Tokens minted before purposes
   * existed (v1.7.0 and earlier) have no claim, so they are accepted only
   * while they unambiguously look like a session token: a real login payload
   * always carries `activated: true`, while reset tokens carry `expires` and
   * activation codes carry `activated: false`. The sliding-renewal path
   * re-issues a purposeful token, so the legacy window closes on first use.
   */
  static isSessionPayload(payload: unknown): boolean {
    if (!payload || typeof payload !== 'object') {
      return false;
    }
    const claims = payload as Record<string, unknown>;
    if (claims.purpose !== undefined) {
      return claims.purpose === JWT_PURPOSE.session;
    }
    return claims.activated === true && claims.expires === undefined;
  }

  /**
   * Binds a password-reset token to the password hash it was issued against.
   * When the password changes the bcrypt hash changes, so the token stops
   * verifying — the reset link is effectively single-use. HMAC'd rather than
   * embedding the hash so the token never leaks credential material.
   */
  static passwordFingerprint(passwordHash: string) {
    return crypto
      .createHmac('sha256', process.env.JWT_SECRET || '')
      .update(passwordHash)
      .digest('hex');
  }

  static verifyPasswordFingerprint(passwordHash: string, fingerprint: string) {
    const expected = AuthService.passwordFingerprint(passwordHash);
    if (expected.length !== fingerprint.length) {
      return false;
    }
    return crypto.timingSafeEqual(
      Buffer.from(expected),
      Buffer.from(fingerprint)
    );
  }

  static fixedEncryption(value: string) {
    return encryptGcm(value);
  }

  // GCM-only as of v1.0.0 — the legacy AES-CBC read fallback and the
  // deterministic CBC writer are gone. Pre-v1 values are rewritten to `v2:`
  // by the ledger-gated "legacy secret re-encryption" backfill step
  // (libraries/nestjs-libraries/src/database/seeds/backfill.service.ts).
  static fixedDecryption(hash: string) {
    if (!hash) {
      throw new Error(
        'AuthService.fixedDecryption: cannot decrypt an empty value'
      );
    }
    if (!hash.startsWith(V2_PREFIX)) {
      throw new Error(
        'AuthService.fixedDecryption: refusing to decrypt a value that is not ' +
          '`v2:`-encrypted. Legacy CBC/plaintext secrets are no longer readable — ' +
          'the "legacy secret re-encryption" backfill step rewrites them at boot; ' +
          'investigate why it has not run (or could not rewrite) this row.'
      );
    }
    return decryptGcm(hash);
  }
}
