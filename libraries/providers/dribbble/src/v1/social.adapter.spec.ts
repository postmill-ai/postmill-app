import { describe, it, expect, vi } from 'vitest';

// Keep the real kernel exports but make `safeFetch` an observable spy.
vi.mock('@postmill-ai/provider-kernel', async (orig) => {
  const actual: any = await orig();
  return { ...actual, safeFetch: vi.fn() };
});

import { safeFetch } from '@postmill-ai/provider-kernel';
import { DribbbleProvider } from './social.adapter';

describe('DribbbleProvider.authenticate (5.2 — secret in body, not query)', () => {
  it('sends client_secret + code in the x-www-form-urlencoded POST body, never the URL query', async () => {
    const provider = new DribbbleProvider();
    const calls: Array<{ url: string; options: any }> = [];

    (provider as any).fetch = vi.fn(async (url: string, options: any = {}) => {
      calls.push({ url, options });
      // First call = token exchange, second = /v2/user
      if (url.includes('/oauth/token')) {
        return { json: async () => ({ access_token: 'tok', scope: 'public,upload' }) } as any;
      }
      return {
        json: async () => ({ id: '1', name: 'n', avatar_url: 'a', login: 'l' }),
      } as any;
    });

    await provider.authenticate(
      { code: 'THE_CODE', codeVerifier: 'v', refresh: '' },
      { client_id: 'CID', client_secret: 'SEKRET' } as any
    );

    const tokenCall = calls.find((c) => c.url.includes('/oauth/token'))!;
    expect(tokenCall).toBeTruthy();

    // The secret + code must not be in the URL (would land in access logs).
    expect(tokenCall.url).toBe('https://dribbble.com/oauth/token');
    expect(tokenCall.url).not.toContain('client_secret');
    expect(tokenCall.url).not.toContain('SEKRET');
    expect(tokenCall.url).not.toContain('THE_CODE');

    // They must ride in the urlencoded POST body instead.
    expect(tokenCall.options.method).toBe('POST');
    expect(tokenCall.options.headers['Content-Type']).toBe(
      'application/x-www-form-urlencoded'
    );
    const body = String(tokenCall.options.body);
    expect(body).toContain('client_secret=SEKRET');
    expect(body).toContain('code=THE_CODE');
    expect(body).toContain('client_id=CID');
  });
});

describe('DribbbleProvider.post', () => {
  it('uploads a query-string image with its real filename and MIME type', async () => {
    vi.mocked(safeFetch).mockResolvedValue(
      new Response(Buffer.from('png-bytes')) as any
    );
    const provider = new DribbbleProvider();
    let form: FormData | undefined;
    (provider as any).fetch = vi.fn(async (_url: string, init: any) => {
      form = init.body;
      return {
        headers: { get: () => 'https://dribbble.com/shots/123' },
      } as any;
    });

    await provider.post('p1', 'token', [
      {
        id: 'p1',
        message: 'description',
        settings: { title: 'title' },
        media: [{ type: 'image', path: 'https://host/pic.png?x=1' }],
      },
    ] as any);

    const image = form?.get('image') as File;
    expect(image.name).toBe('pic.png');
    expect(image.type).toBe('image/png');
  });
});
