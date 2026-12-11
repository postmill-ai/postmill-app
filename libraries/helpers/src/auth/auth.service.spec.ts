import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { AuthService, AUTH_TOKEN_PURPOSE } from './auth.service';

describe('AuthService.signPurposeJWT', () => {
  const originalSecret = process.env.JWT_SECRET;

  beforeAll(() => {
    process.env.JWT_SECRET = 'purpose-test-secret';
  });

  afterAll(() => {
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;
  });

  it('attaches the purpose and the requested expiry', () => {
    const token = AuthService.signPurposeJWT(
      AUTH_TOKEN_PURPOSE.ACTIVATION,
      { id: 'user-1' },
      '7d'
    );
    const payload = AuthService.verifyJWT(token) as {
      id: string;
      purpose: string;
      exp: number;
      iat: number;
    };

    expect(payload.id).toBe('user-1');
    expect(payload.purpose).toBe('activation');
    // 7 days, not signJWT's 30-day default.
    expect(payload.exp - payload.iat).toBe(7 * 24 * 60 * 60);
  });

  it('keeps the default session lifetime when no expiry is requested', () => {
    const token = AuthService.signJWT({ id: 'user-1' });
    const payload = AuthService.verifyJWT(token) as { exp: number; iat: number };

    expect(payload.exp - payload.iat).toBe(30 * 24 * 60 * 60);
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
