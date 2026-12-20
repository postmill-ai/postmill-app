import { sign, verify, SignOptions } from 'jsonwebtoken';
import { hashSync, compareSync } from 'bcrypt';
import crypto from 'crypto';

const GCM_ALGORITHM = 'aes-256-gcm';
const GCM_IV_LENGTH = 12;
const GCM_TAG_LENGTH = 16;
const V2_PREFIX = 'v2:';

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

function decryptGcm(stored: unknown): string {
  if (typeof stored !== 'string') {
    throw new Error(
      'AuthService.fixedDecryption: cannot decrypt a non-string value'
    );
  }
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

export const AUTH_TOKEN_PURPOSE = {
  PASSWORD_RESET: 'password_reset',
  ACTIVATION: 'activation',
  EMAIL_VERIFICATION: 'email_verification',
} as const;

export type AuthTokenPurpose =
  (typeof AUTH_TOKEN_PURPOSE)[keyof typeof AUTH_TOKEN_PURPOSE];

export class AuthService {
  static hashPassword(password: string) {
    return hashSync(password, 12);
  }
  static comparePassword(password: string, hash: string) {
    return compareSync(password, hash);
  }
  static signJWT(
    value: object,
    expiresIn: SignOptions['expiresIn'] = '30d'
  ) {
    return sign(value, process.env.JWT_SECRET!, { expiresIn });
  }
  static verifyJWT(token: string) {
    return verify(token, process.env.JWT_SECRET!, { algorithms: ['HS256'] });
  }

  static verifyEnterpriseProvisioningJWT(token: string) {
    const secret = process.env.ENTERPRISE_PROVISIONING_SECRET;
    if (!secret || secret.length < 32 || secret === process.env.JWT_SECRET) {
      throw new Error('Enterprise provisioning is not configured');
    }

    const payload = verify(token, secret, { algorithms: ['HS256'] });
    if (
      typeof payload === 'string' ||
      payload.purpose !== 'enterprise-provision' ||
      typeof payload.iat !== 'number' ||
      typeof payload.exp !== 'number' ||
      payload.exp <= payload.iat ||
      payload.exp - payload.iat > 5 * 60
    ) {
      throw new Error('Invalid enterprise provisioning token');
    }

    return payload;
  }

  static signPurposeJWT(
    purpose: AuthTokenPurpose,
    value: object,
    expiresIn: SignOptions['expiresIn']
  ) {
    return AuthService.signJWT({ ...value, purpose }, expiresIn);
  }

  /**
   * True when a verified payload may act as a session.
   *
   * Purpose-scoped tokens (reset/activation) must be rejected everywhere a
   * session is accepted. Two shapes minted before the purpose claim existed are
   * also not sessions and must be rejected here:
   *   - reset links: `{ id, expires }` (signed by forgot() with the old 30-day
   *     signJWT; `expires` was a display-only field, so this is the only marker)
   *   - activation links: `{ id, email, activated: false }` (signed from the
   *     pending row). Real sessions are always signed from an activated row, so
   *     `activated: false` never appears in one.
   */
  static isSessionPayload(payload: unknown): boolean {
    if (!payload || typeof payload !== 'object') {
      return false;
    }
    const claims = payload as {
      purpose?: unknown;
      expires?: unknown;
      activated?: unknown;
    };
    return (
      !claims.purpose &&
      claims.expires === undefined &&
      claims.activated !== false
    );
  }

  /**
   * Read-only recovery for credentials that older releases persisted as a
   * signed JWT instead of a `v2:`-encrypted value (the pre-v1.7 Skool
   * extension cookie refresh). This is NOT an authentication path: it accepts
   * expired tokens because the row only has to prove it was minted by this
   * deployment. Callers must only use the payload to migrate the stored value.
   * Returns the payload without registered claims, or null when the signature
   * or shape is invalid.
   */
  static recoverLegacySignedJWT(token: string): Record<string, unknown> | null {
    try {
      const payload = verify(token, process.env.JWT_SECRET!, {
        algorithms: ['HS256'],
        ignoreExpiration: true,
      });
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return null;
      }
      const { iat: _iat, exp: _exp, ...rest } = payload as Record<string, unknown>;
      return rest;
    } catch {
      return null;
    }
  }

  static fixedEncryption(value: string) {
    return encryptGcm(value);
  }

  // GCM-only as of v1.0.0 — the legacy AES-CBC read fallback and the
  // deterministic CBC writer are gone. Pre-v1 values are rewritten to `v2:`
  // by the ledger-gated "legacy secret re-encryption" backfill step
  // (libraries/nestjs-libraries/src/database/seeds/backfill.service.ts).
  static fixedDecryption(hash: unknown) {
    if (typeof hash !== 'string' || !hash) {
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
