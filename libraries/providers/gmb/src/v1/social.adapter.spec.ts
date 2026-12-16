import { describe, it, expect, vi } from 'vitest';
import { Readable } from 'node:stream';

const h = vi.hoisted(() => ({
  oauthOptions: [] as any[],
}));

vi.mock('googleapis', () => ({
  google: {
    auth: {
      OAuth2: vi.fn(function OAuth2Mock(options: any) {
        h.oauthOptions.push(options);
        return {
          options,
          setCredentials: vi.fn(),
          getToken: vi.fn().mockResolvedValue({
            tokens: {
              access_token: 'access-token',
              expiry_date: Date.now() + 3600000,
            },
          }),
          getTokenInfo: vi.fn().mockResolvedValue({
            scopes: [
              'https://www.googleapis.com/auth/userinfo.profile',
              'https://www.googleapis.com/auth/userinfo.email',
              'https://www.googleapis.com/auth/business.manage',
            ],
          }),
        };
      }),
    },
    oauth2: vi.fn().mockImplementation(() => ({
      userinfo: {
        get: vi.fn().mockResolvedValue({
          data: { id: 'u1', name: 'User', picture: '' },
        }),
      },
    })),
  },
}));

import { google } from 'googleapis';
import { GmbProvider } from './social.adapter';

describe('GmbProvider Google SDK transport', () => {
  it('translates OAuth and identity requests to the raw channel transport', async () => {
    const provider = new GmbProvider();
    const raw = vi.spyOn(provider as any, 'fetchRaw');
    const result = await provider.authenticate(
      { code: 'oauth-code', codeVerifier: 'verifier' },
      {
        client_id: 'client-id',
        client_secret: 'client-secret',
        instanceUrl: '',
      }
    );

    expect(result.accessToken).toBe('access-token');
    const fetchImpl = h.oauthOptions[0].transporterOptions.fetchImplementation;
    expect(fetchImpl).toBe((provider as any).googleFetch);
    expect((google.oauth2 as any).mock.calls[0][0].auth.options).toBe(
      h.oauthOptions[0]
    );

    const body = Readable.from(['post-body']);
    const headers = { 'Content-Type': 'application/json' };
    const { signal } = new AbortController();
    const response = new Response('{"error":"invalid_grant"}', {
      status: 400,
    });
    raw.mockResolvedValue(response);

    await expect(
      fetchImpl(new URL('https://oauth2.googleapis.com/token'), {
        method: 'POST',
        headers,
        body,
        signal,
        agent: { mustNotLeak: true },
      })
    ).resolves.toBe(response);
    expect(raw).toHaveBeenCalledWith(
      'https://oauth2.googleapis.com/token',
      { method: 'POST', headers, body, signal, duplex: 'half' },
      'gmb'
    );

    await expect(
      fetchImpl('https://mybusinessaccountmanagement.googleapis.com/v1/accounts', {
        method: 'GET',
        headers: { Accept: 'application/json' },
        timeout: 120_000,
      })
    ).resolves.toBe(response);
    expect(raw).toHaveBeenCalledWith(
      'https://mybusinessaccountmanagement.googleapis.com/v1/accounts',
      {
        method: 'GET',
        headers: { Accept: 'application/json' },
        body: undefined,
        signal: undefined,
        timeoutMs: 120_000,
      },
      'gmb'
    );
  });
});
