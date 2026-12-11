import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import jwt from 'jsonwebtoken';
import { AuthService, JWT_PURPOSE } from './auth.service';

describe('AuthService.fixedDecryption', () => {
  it('throws a distinct error for empty values (not the legacy-CBC message)', () => {
    expect(() => AuthService.fixedDecryption('')).toThrow(
      'AuthService.fixedDecryption: cannot decrypt an empty value'
    );
    expect(() => AuthService.fixedDecryption(undefined as any)).toThrow(
      'AuthService.fixedDecryption: cannot decrypt an empty value'
    );
    expect(() => AuthService.fixedDecryption(null as any)).toThrow(
      'AuthService.fixedDecryption: cannot decrypt an empty value'
    );
  });

  it('refuses non-v2: values', () => {
    expect(() => AuthService.fixedDecryption('legacy-cbc-value')).toThrow(
      'refusing to decrypt a value that is not `v2:`-encrypted'
    );
  });

  it('round-trips fixedEncryption -> fixedDecryption', () => {
    const secret = 'super-secret-token';
    const encrypted = AuthService.fixedEncryption(secret);
    expect(encrypted.startsWith('v2:')).toBe(true);
    expect(AuthService.fixedDecryption(encrypted)).toBe(secret);
  });
});


describe('AuthService JWT purposes (KAN-863)', () => {
  const originalSecret = process.env.JWT_SECRET;

  beforeAll(() => {
    process.env.JWT_SECRET = 'test-purpose-secret';
  });

  afterAll(() => {
    if (originalSecret === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = originalSecret;
    }
  });

  it('embeds the purpose and a purpose-specific expiry', () => {
    const reset = jwt.decode(
      AuthService.signJWT({ id: 'u1' }, JWT_PURPOSE.passwordReset)
    ) as jwt.JwtPayload;
    expect(reset.purpose).toBe('password-reset');
    // 20 minutes, not the 30-day session window.
    expect(reset.exp! - reset.iat!).toBe(20 * 60);

    const session = jwt.decode(
      AuthService.signJWT({ id: 'u1' }, JWT_PURPOSE.session)
    ) as jwt.JwtPayload;
    expect(session.purpose).toBe('session');
    expect(session.exp! - session.iat!).toBe(30 * 24 * 60 * 60);

    const activation = jwt.decode(
      AuthService.signJWT({ id: 'u1' }, JWT_PURPOSE.activation)
    ) as jwt.JwtPayload;
    expect(activation.purpose).toBe('activation');
    expect(activation.exp! - activation.iat!).toBe(24 * 60 * 60);
  });

  it('refuses to mint a token for an unknown purpose (no eternal JWT)', () => {
    expect(() =>
      AuthService.signJWT({ id: 'u1' }, 'not-a-purpose' as any)
    ).toThrow(/unknown JWT purpose/);
  });

  it('lets a caller override the lifetime', () => {
    const token = AuthService.signJWT(
      { id: 'u1' },
      JWT_PURPOSE.invite,
      '5m'
    );
    const decoded = jwt.decode(token) as jwt.JwtPayload;
    expect(decoded.exp! - decoded.iat!).toBe(5 * 60);
  });

  describe('isSessionPayload', () => {
    it('accepts explicit session tokens', () => {
      expect(
        AuthService.isSessionPayload({ id: 'u1', purpose: 'session' })
      ).toBe(true);
    });

    it('rejects every other explicit purpose', () => {
      for (const purpose of [
        JWT_PURPOSE.passwordReset,
        JWT_PURPOSE.activation,
        JWT_PURPOSE.invite,
        JWT_PURPOSE.webhook,
        JWT_PURPOSE.extension,
        JWT_PURPOSE.credentials,
        JWT_PURPOSE.billing,
      ]) {
        expect(AuthService.isSessionPayload({ id: 'u1', purpose })).toBe(false);
      }
    });

    it('accepts a legacy login token during the migration window', () => {
      expect(AuthService.isSessionPayload({ id: 'u1', activated: true })).toBe(
        true
      );
    });

    it('rejects legacy reset and activation tokens', () => {
      expect(
        AuthService.isSessionPayload({
          id: 'u1',
          activated: true,
          expires: '2099-01-01 00:00:00',
        })
      ).toBe(false);
      expect(
        AuthService.isSessionPayload({
          id: 'u1',
          activated: false,
          email: 'u@example.com',
        })
      ).toBe(false);
      expect(AuthService.isSessionPayload({ id: 'u1' })).toBe(false);
    });

    it('rejects non-object payloads', () => {
      expect(AuthService.isSessionPayload(null)).toBe(false);
      expect(AuthService.isSessionPayload('token')).toBe(false);
    });
  });

  describe('passwordFingerprint', () => {
    it('is stable for the same hash and changes with the password', () => {
      const first = AuthService.passwordFingerprint('bcrypt-hash-1');
      expect(AuthService.passwordFingerprint('bcrypt-hash-1')).toBe(first);
      expect(AuthService.passwordFingerprint('bcrypt-hash-2')).not.toBe(first);
    });

    it('never embeds the raw password hash', () => {
      const hash = 'bcrypt-hash-1';
      expect(AuthService.passwordFingerprint(hash)).not.toContain(hash);
    });

    it('verifies only the matching fingerprint', () => {
      const fingerprint = AuthService.passwordFingerprint('bcrypt-hash-1');
      expect(
        AuthService.verifyPasswordFingerprint('bcrypt-hash-1', fingerprint)
      ).toBe(true);
      expect(
        AuthService.verifyPasswordFingerprint('bcrypt-hash-2', fingerprint)
      ).toBe(false);
      expect(
        AuthService.verifyPasswordFingerprint('bcrypt-hash-1', 'short')
      ).toBe(false);
    });
  });
});
