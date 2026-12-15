import { describe, it, expect } from 'vitest';
import { AuthService, AUTH_TOKEN_PURPOSE } from './auth.service';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'helpers-spec-secret';

describe('AuthService purpose-scoped tokens', () => {
  it('embeds the activation purpose and requested lifetime', () => {
    const token = AuthService.signPurposeJWT(
      AUTH_TOKEN_PURPOSE.ACTIVATION,
      { id: 'user-1', activated: false },
      '7d'
    );

    const payload = AuthService.verifyJWT(token) as {
      id: string;
      activated: boolean;
      purpose: string;
      iat: number;
      exp: number;
    };

    expect(payload.id).toBe('user-1');
    expect(payload.activated).toBe(false);
    expect(payload.purpose).toBe(AUTH_TOKEN_PURPOSE.ACTIVATION);
    expect(payload.exp - payload.iat).toBe(7 * 24 * 60 * 60);
  });

  it('embeds the password-reset purpose and a real 20-minute lifetime', () => {
    const token = AuthService.signPurposeJWT(
      AUTH_TOKEN_PURPOSE.PASSWORD_RESET,
      { id: 'user-1', pwd: 'fingerprint' },
      '20m'
    );

    const payload = AuthService.verifyJWT(token) as {
      purpose: string;
      iat: number;
      exp: number;
    };

    expect(payload.purpose).toBe(AUTH_TOKEN_PURPOSE.PASSWORD_RESET);
    expect(payload.exp - payload.iat).toBe(20 * 60);
  });

  it('mints a genuinely expired token when the lifetime has passed', () => {
    const token = AuthService.signPurposeJWT(
      AUTH_TOKEN_PURPOSE.PASSWORD_RESET,
      { id: 'user-1' },
      -1
    );

    expect(() => AuthService.verifyJWT(token)).toThrow(/expired/i);
  });

  it('recognises only purpose-free, current-session payloads as sessions', () => {
    expect(
      AuthService.isSessionPayload({
        id: 'user-1',
        exp: 1,
        email: 'user@example.com',
        activated: true,
      })
    ).toBe(true);
    expect(
      AuthService.isSessionPayload({
        id: 'user-1',
        exp: 1,
        purpose: 'password_reset',
      })
    ).toBe(false);
  });

  it('does not treat the two pre-deploy link shapes as sessions', () => {
    // Reset links minted before the purpose claim: forgot() added a display-only
    // `expires` and signJWT embedded the 30-day exp.
    expect(
      AuthService.isSessionPayload({ id: 'user-1', exp: 1, expires: '2026-12-10 12:00:00' })
    ).toBe(false);
    // Activation links signed from the pending row: activated is false.
    expect(
      AuthService.isSessionPayload({
        id: 'user-1',
        exp: 1,
        email: 'user@example.com',
        activated: false,
      })
    ).toBe(false);
    expect(AuthService.isSessionPayload(null)).toBe(false);
    expect(AuthService.isSessionPayload('token')).toBe(false);
  });
});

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
