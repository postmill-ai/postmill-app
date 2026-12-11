import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@postmill-ai/helpers/utils/timer', () => ({
  timer: vi.fn(async () => {}),
}));
import {
  InstagramProvider,
  INSTAGRAM_MAX_MEDIA_UPLOAD_POLL_ATTEMPTS,
  INSTAGRAM_MAX_CAROUSEL_CONTAINER_POLL_ATTEMPTS,
  INSTAGRAM_MAX_PAGES_PAGINATION_DEPTH,
  instagramOAuthErrorDetail,
} from './instagram-base';
import { setSocialFetchPorts, SocialFetchPorts } from '../social-base';
import { Integration } from '@prisma/client';

function jsonResponse(body: unknown, status = 200): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function setupPorts(
  fetchMock: (url: string, init?: RequestInit) => Promise<Response>
): SocialFetchPorts {
  return {
    getVpnDispatcher: () => undefined,
    ssrfSafeDispatcher: {} as any,
    isSafePublicHttpsUrl: async () => true,
    undiciFetch: fetchMock as any,
    RefreshTokenError: class extends Error {},
    BadBodyError: class extends Error {},
    timer: vi.fn(async () => {}),
    sharp: undefined as any,
    readOrFetch: vi.fn(async () => Buffer.from('')),
    safeFetch: fetchMock as any,
  };
}

describe('InstagramProvider', () => {
  let provider: InstagramProvider;

  beforeEach(() => {
    provider = new InstagramProvider();
  });

  afterEach(() => {
    // Reset ports between tests so later specs get a clean mock.
    setSocialFetchPorts({} as SocialFetchPorts);
  });

  describe('POLL-02 — single-media upload IN_PROGRESS polling cap', () => {
    it('stops polling after the max attempt cap and rejects with a terminal error', async () => {
      const undiciFetch = vi.fn(async (url: string) => {
        if (url.includes('/media?') && !url.includes('/media_publish')) {
          return jsonResponse({ id: 'MEDIA_1' });
        }
        // status poll — always IN_PROGRESS
        return jsonResponse({ status_code: 'IN_PROGRESS' });
      });
      setSocialFetchPorts(setupPorts(undiciFetch));

      const postDetails = [
        {
          id: 'post1',
          message: 'hello',
          settings: {},
          media: [{ path: 'https://cdn.example.com/image.jpg' }],
        },
      ] as any;

      await expect(
        provider.post('igId', 'access___user', postDetails, {} as Integration)
      ).rejects.toThrow(/exceeded/);

      const statusPolls = undiciFetch.mock.calls.filter(([url]) =>
        (url as string).includes('fields=status_code')
      );
      expect(statusPolls.length).toBe(INSTAGRAM_MAX_MEDIA_UPLOAD_POLL_ATTEMPTS);
    });
  });

  describe('POLL-03 — carousel IN_PROGRESS polling cap', () => {
    it('stops polling the carousel container after the max attempt cap', async () => {
      let mediaIndex = 0;
      const undiciFetch = vi.fn(async (url: string, init?: RequestInit) => {
        const method = (init as any)?.method ?? 'GET';

        // media creation POSTs
        if (url.includes('/media?') && method === 'POST') {
          if (url.includes('media_type=CAROUSEL')) {
            return jsonResponse({ id: 'CAROUSEL_CONTAINER_1' });
          }
          return jsonResponse({ id: `MEDIA_${++mediaIndex}` });
        }

        // media_publish POSTs
        if (url.includes('/media_publish') && method === 'POST') {
          return jsonResponse({ id: 'PUBLISHED_1' });
        }

        // status polls for individual media items — finish immediately
        if (url.includes('fields=status_code') && !url.includes('CAROUSEL_CONTAINER')) {
          return jsonResponse({ status_code: 'FINISHED' });
        }

        // carousel container status poll — never finishes
        return jsonResponse({ status_code: 'IN_PROGRESS' });
      });
      setSocialFetchPorts(setupPorts(undiciFetch));

      const postDetails = [
        {
          id: 'post2',
          message: 'carousel',
          settings: {},
          media: [
            { path: 'https://cdn.example.com/a.jpg' },
            { path: 'https://cdn.example.com/b.jpg' },
          ],
        },
      ] as any;

      await expect(
        provider.post('igId', 'access___user', postDetails, {} as Integration)
      ).rejects.toThrow(/exceeded/);

      const carouselStatusPolls = undiciFetch.mock.calls.filter(([url]) => {
        const u = url as string;
        return u.includes('fields=status_code') && u.includes('CAROUSEL_CONTAINER');
      });
      expect(carouselStatusPolls.length).toBe(
        INSTAGRAM_MAX_CAROUSEL_CONTAINER_POLL_ATTEMPTS
      );
    });
  });

  describe('POLL-10 — pages() pagination cap', () => {
    it('stops the page-discovery loop after the configured page cap', async () => {
      const undiciFetch = vi.fn(async (url: string) => {
        const u = url as string;

        if (u.includes('/me/accounts')) {
          return jsonResponse({
            data: [
              {
                id: 'PAGE_1',
                instagram_business_account: { id: 'IG_1' },
                username: 'page1',
                name: 'Page 1',
                picture: { data: { url: 'https://example.com/p1.jpg' } },
              },
            ],
            paging: {
              next: 'https://graph.facebook.com/v20.0/me/accounts?next=1',
            },
          });
        }

        if (u.includes('/me/businesses')) {
          return jsonResponse({ data: [], paging: {} });
        }

        if (u.includes('/IG_1?fields=name,profile_picture_url')) {
          return jsonResponse({
            name: 'IG Page',
            profile_picture_url: 'https://example.com/ig.jpg',
          });
        }

        return jsonResponse({});
      });
      setSocialFetchPorts(setupPorts(undiciFetch));

      const result = await provider.pages('access___user');
      expect(result.length).toBeGreaterThan(0);

      const accountCalls = undiciFetch.mock.calls.filter(([url]) =>
        (url as string).includes('/me/accounts')
      );
      expect(accountCalls.length).toBe(INSTAGRAM_MAX_PAGES_PAGINATION_DEPTH);
    });
  });

  describe('FETCH-03 — page/analytics calls route through this.fetch()', () => {
    it('routes analytics() calls through this.fetch()', async () => {
      const undiciFetch = vi.fn(async () => jsonResponse({ data: [] }));
      setSocialFetchPorts(setupPorts(undiciFetch));

      await provider.analytics('igId', 'access___user', 30);

      const insightCalls = undiciFetch.mock.calls.filter(([url]) =>
        (url as string).includes('/insights')
      );
      expect(insightCalls.length).toBe(2);
      expect(insightCalls.every(([url]) => (url as string).startsWith('https://'))).toBe(true);
    });

    it('routes pages() calls through this.fetch()', async () => {
      const undiciFetch = vi.fn(async (url: string) => {
        const u = url as string;
        if (u.includes('/me/accounts')) {
          return jsonResponse({
            data: [
              {
                id: 'PAGE_1',
                instagram_business_account: { id: 'IG_1' },
                username: 'page1',
                name: 'Page 1',
                picture: { data: { url: 'https://example.com/p1.jpg' } },
              },
            ],
            paging: {},
          });
        }
        if (u.includes('/me/businesses')) {
          return jsonResponse({ data: [], paging: {} });
        }
        if (u.includes('/IG_1?fields=name,profile_picture_url')) {
          return jsonResponse({
            name: 'IG Page',
            profile_picture_url: 'https://example.com/ig.jpg',
          });
        }
        return jsonResponse({});
      });
      setSocialFetchPorts(setupPorts(undiciFetch));

      await provider.pages('access___user');

      const accountCalls = undiciFetch.mock.calls.filter(([url]) =>
        (url as string).includes('/me/accounts')
      );
      expect(accountCalls.length).toBeGreaterThan(0);
    });
  });

  describe('KAN-1012 — Graph media container query encoding', () => {
    function postFetchMock() {
      return vi.fn(async (url: string) => {
        if (url.includes('/media?') && !url.includes('/media_publish')) {
          return jsonResponse({ id: 'MEDIA_1' });
        }
        if (url.includes('fields=status_code')) {
          return jsonResponse({ status_code: 'FINISHED' });
        }
        if (url.includes('/media_publish')) {
          return jsonResponse({ id: 'PUBLISHED_1' });
        }
        return jsonResponse({ permalink: 'https://instagram.com/p/abc' });
      });
    }

    function mediaCreateUrl(
      undiciFetch: ReturnType<typeof postFetchMock>
    ): URL {
      const call = undiciFetch.mock.calls.find(
        ([url]) =>
          (url as string).includes('/media?') &&
          !(url as string).includes('/media_publish')
      );
      expect(call).toBeDefined();
      return new URL(call![0] as string);
    }

    it('keeps every parameter of a multi-parameter media URL inside image_url', async () => {
      const undiciFetch = postFetchMock();
      setSocialFetchPorts(setupPorts(undiciFetch));
      const mediaPath = 'https://host/a.png?w=1&h=2';

      await provider.post(
        'igId',
        'access___user',
        [
          {
            id: 'post1',
            message: 'hello',
            settings: {},
            media: [{ path: mediaPath }],
          },
        ] as any,
        {} as Integration
      );

      const mediaUrl = mediaCreateUrl(undiciFetch);
      expect(mediaUrl.searchParams.get('image_url')).toBe(mediaPath);
      expect(mediaUrl.searchParams.get('h')).toBeNull();
      expect(mediaUrl.searchParams.get('access_token')).toBe('access');
      expect(mediaUrl.toString()).toContain(
        `image_url=${encodeURIComponent(mediaPath)}`
      );
    });

    it('keeps access_token and caption when the media path contains a fragment', async () => {
      const undiciFetch = postFetchMock();
      setSocialFetchPorts(setupPorts(undiciFetch));
      const mediaPath = 'https://host/a.png?w=1#fragment';

      await provider.post(
        'igId',
        'access___user',
        [
          {
            id: 'post1',
            message: 'hello #fragment & more',
            settings: {},
            media: [{ path: mediaPath }],
          },
        ] as any,
        {} as Integration
      );

      const mediaUrl = mediaCreateUrl(undiciFetch);
      expect(mediaUrl.searchParams.get('image_url')).toBe(mediaPath);
      expect(mediaUrl.searchParams.get('access_token')).toBe('access');
      expect(mediaUrl.searchParams.get('caption')).toBe(
        'hello #fragment & more'
      );
      expect(mediaUrl.toString()).toContain(
        `image_url=${encodeURIComponent(mediaPath)}`
      );
    });

    it('encodes collaborator labels as one JSON query value', async () => {
      const undiciFetch = postFetchMock();
      setSocialFetchPorts(setupPorts(undiciFetch));
      const collaborators = [{ label: 'a&b' }, { label: 'c#d' }];
      const serialized = JSON.stringify(['a&b', 'c#d']);

      await provider.post(
        'igId',
        'access___user',
        [
          {
            id: 'post1',
            message: 'hello',
            settings: { collaborators },
            media: [{ path: 'https://host/a.png' }],
          },
        ] as any,
        {} as Integration
      );

      const mediaUrl = mediaCreateUrl(undiciFetch);
      expect(mediaUrl.searchParams.get('collaborators')).toBe(serialized);
      expect(mediaUrl.toString()).toContain(
        `collaborators=${encodeURIComponent(serialized)}`
      );
    });
  });

  describe('generateAuthUrl — FBfB config_id', () => {
    const FRONTEND = 'https://app.example.com';

    beforeEach(() => {
      process.env.FRONTEND_URL = FRONTEND;
    });

    const baseClientInfo = {
      client_id: 'app-123',
      client_secret: 'secret',
      instanceUrl: '',
    };

    it('builds the classic scope= dialog URL byte-identically when no configId is present', async () => {
      const { url, state } = await provider.generateAuthUrl(baseClientInfo);

      expect(url).toBe(
        'https://www.facebook.com/v20.0/dialog/oauth' +
          `?client_id=app-123` +
          `&redirect_uri=${encodeURIComponent(
            `${FRONTEND}/integrations/social/instagram`
          )}` +
          `&state=${state}` +
          `&scope=${encodeURIComponent(provider.scopes.join(','))}`
      );
      expect(url).not.toContain('config_id');
    });

    it('uses config_id and omits scope when clientInformation carries a configId', async () => {
      const { url, state } = await provider.generateAuthUrl({
        ...baseClientInfo,
        configId: 'cfg-456',
      });

      expect(url).toBe(
        'https://www.facebook.com/v20.0/dialog/oauth' +
          `?client_id=app-123` +
          `&redirect_uri=${encodeURIComponent(
            `${FRONTEND}/integrations/social/instagram`
          )}` +
          `&state=${state}` +
          `&config_id=cfg-456`
      );
      expect(url).not.toContain('scope=');
    });
  });

  describe('handleErrors — OAuth token-exchange errors', () => {
    it('maps an invalid/used authorization code to a retry-promptly message', () => {
      const body = JSON.stringify({
        error_type: 'OAuthException',
        code: 400,
        error_message: 'Invalid authorization code',
      });
      expect(provider.handleErrors(body, 400)).toEqual({
        type: 'bad-body',
        value:
          'The Instagram authorization code expired or was already used — please restart the connection and complete it without going back in the browser',
      });
    });

    it('maps a redirect_uri mismatch to a configuration message', () => {
      const body = JSON.stringify({
        error_type: 'OAuthException',
        code: 400,
        error_message:
          'Error validating verification code. Please make sure your redirect_uri is identical to the one you used in the OAuth dialog request',
      });
      expect(provider.handleErrors(body, 400)?.value).toContain(
        'redirect URI mismatch'
      );
    });

    it('maps invalid app credentials to a credentials message', () => {
      const body = JSON.stringify({
        error_type: 'OAuthException',
        code: 400,
        error_message: 'Invalid platform app',
      });
      expect(provider.handleErrors(body, 400)?.value).toContain(
        'App ID is invalid'
      );
    });

    it.each([401, 500])(
      'leaves structured Meta messages unmapped at HTTP %i for default auth/retry handling',
      (status) => {
        const body = JSON.stringify({
          error: {
            message: 'An unexpected error has occurred. Please retry your request later.',
            code: 2,
          },
        });
        expect(provider.handleErrors(body, status)).toBeUndefined();
      }
    );

    it('returns undefined for unmapped bodies', () => {
      expect(provider.handleErrors('{"some":"other error"}', 400)).toBeUndefined();
    });
  });

  describe('instagramOAuthErrorDetail', () => {
    it('surfaces structured Meta error details instead of Unknown Error', () => {
      const body = JSON.stringify({
        error: {
          type: 'OAuthException',
          message: 'Error validating client secret. Check the Instagram app settings.',
        },
      });
      expect(instagramOAuthErrorDetail(body)).toBe(
        'Error validating client secret. Check the Instagram app settings.'
      );
    });

    it('redacts credential values from structured error details', () => {
      const body = JSON.stringify({
        error_message: 'OAuth failed for access_token=secret-token and client_secret=secret-value',
      });
      expect(instagramOAuthErrorDetail(body)).toBe(
        'OAuth failed for access_token=[redacted] and client_secret=[redacted]'
      );
    });
  });
});
