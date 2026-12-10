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
