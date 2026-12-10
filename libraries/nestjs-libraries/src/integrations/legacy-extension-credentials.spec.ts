import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { recoverLegacySkoolCookieJson } from './legacy-extension-credentials';

describe('recoverLegacySkoolCookieJson', () => {
  const previousSecret = process.env.JWT_SECRET;

  beforeEach(() => {
    process.env.JWT_SECRET = 'legacy-skool-cookie-secret';
  });

  afterEach(() => {
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  });

  it('recovers the cookie JSON from the pre-v1.7 signed format', () => {
    const token = AuthService.signJWT({
      client_id: 'client-1',
      auth_token: 'cookie-secret',
    });

    expect(recoverLegacySkoolCookieJson(token)).toBe(
      JSON.stringify({ client_id: 'client-1', auth_token: 'cookie-secret' })
    );
  });

  it('ignores already-encrypted values and payloads without both cookies', () => {
    expect(recoverLegacySkoolCookieJson('v2:encrypted')).toBeNull();
    expect(recoverLegacySkoolCookieJson('')).toBeNull();
    expect(
      recoverLegacySkoolCookieJson(AuthService.signJWT({ client_id: 'client-1' }))
    ).toBeNull();
    expect(
      recoverLegacySkoolCookieJson(
        AuthService.signJWT({ client_id: 'client-1', auth_token: '   ' })
      )
    ).toBeNull();
  });

  it('rejects a value not signed by this deployment', () => {
    const token = AuthService.signJWT({
      client_id: 'client-1',
      auth_token: 'cookie-secret',
    });
    process.env.JWT_SECRET = 'a-different-secret';

    expect(recoverLegacySkoolCookieJson(token)).toBeNull();
  });
});
