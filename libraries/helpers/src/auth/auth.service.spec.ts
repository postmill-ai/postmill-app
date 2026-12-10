import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { sign } from 'jsonwebtoken';
import { AuthService } from './auth.service';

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

describe('AuthService.recoverLegacySignedJWT', () => {
  const previousSecret = process.env.JWT_SECRET;

  beforeEach(() => {
    process.env.JWT_SECRET = 'legacy-recovery-secret';
  });

  afterEach(() => {
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  });

  it('recovers the payload without the registered iat/exp claims', () => {
    const token = AuthService.signJWT({
      client_id: 'client-1',
      auth_token: 'cookie-secret',
    });

    expect(AuthService.recoverLegacySignedJWT(token)).toEqual({
      client_id: 'client-1',
      auth_token: 'cookie-secret',
    });
  });

  it('accepts an expired token (recovery, not authentication)', () => {
    // Sign with an exp in the past so recovery must opt out of expiry checking.
    const token = sign(
      {
        client_id: 'client-1',
        auth_token: 'cookie-secret',
        exp: Math.floor(Date.now() / 1000) - 60,
      },
      process.env.JWT_SECRET!,
      { algorithm: 'HS256' }
    );

    expect(
      AuthService.recoverLegacySignedJWT(token)
    ).toMatchObject({ client_id: 'client-1', auth_token: 'cookie-secret' });
  });

  it('rejects tampered or non-JWT values', () => {
    const token = AuthService.signJWT({ client_id: 'client-1' });
    expect(AuthService.recoverLegacySignedJWT(`${token}x`)).toBeNull();
    expect(AuthService.recoverLegacySignedJWT('not-a-jwt')).toBeNull();
  });
});
