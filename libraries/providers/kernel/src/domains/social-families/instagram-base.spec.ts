import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import dayjs from 'dayjs';

vi.mock('@postmill-ai/helpers/utils/timer', () => ({
  timer: vi.fn(async () => {}),
}));
import {
  InstagramProvider,
  INSTAGRAM_ANALYTICS_MAX_WINDOW_DAYS,
  INSTAGRAM_MAX_MEDIA_UPLOAD_POLL_ATTEMPTS,
  INSTAGRAM_MAX_CAROUSEL_CONTAINER_POLL_ATTEMPTS,
  INSTAGRAM_MAX_PAGES_PAGINATION_DEPTH,
  instagramOAuthErrorDetail,
} from './instagram-base';
import {
  SocialFetchPorts,
  SocialRateLimitError,
  setSocialFetchPorts,
} from '../social-base';
import { Integration } from '@prisma/client';

class NonRetriableBadBodyError extends Error {
  override name = 'BadBodyError';
}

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
    BadBodyError: NonRetriableBadBodyError,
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

  describe('comment likes', () => {
    it('advertises read and reply but not like', () => {
      expect(provider.commentsCapabilities).toEqual({
        read: true,
        reply: true,
        like: false,
      });
    });

    it('does not expose a likeComment method that would call a non-existent edge', () => {
      expect((provider as any).likeComment).toBeUndefined();
    });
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

  describe('KAN-886 — throttled lookup after media_publish', () => {
    it('returns the published media id when the permalink lookup times out', async () => {
      const undiciFetch = vi.fn(async (url: string) => {
        if (url.includes('/media_publish')) {
          return jsonResponse({ id: 'PUBLISHED_1' });
        }
        if (url.includes('fields=status_code')) {
          return jsonResponse({ status_code: 'FINISHED' });
        }
        if (url.includes('fields=permalink')) {
          throw Object.assign(new Error('The operation was aborted'), {
            name: 'AbortError',
          });
        }
        return jsonResponse({ id: 'MEDIA_1' });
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

      const responses = await provider.post(
        'igId',
        'access___user',
        postDetails,
        {} as Integration
      );

      const publishCalls = undiciFetch.mock.calls.filter(([url]) =>
        String(url).includes('/media_publish')
      );
      expect(publishCalls).toHaveLength(1);
      expect(responses[0]).toMatchObject({
        id: 'post1',
        postId: 'PUBLISHED_1',
        releaseURL: '',
        status: 'success',
      });
    });
  });

  describe('KAN-886 — multiple stories in one post()', () => {
    const storyPostDetails = [
      {
        id: 'post1',
        message: 'hello',
        settings: { post_type: 'story' },
        media: [
          { path: 'https://cdn.example.com/one.jpg' },
          { path: 'https://cdn.example.com/two.jpg' },
        ],
      },
    ] as any;

    function storyFetchMock() {
      let container = 0;
      return vi.fn(async (url: string) => {
        if (url.includes('/media?')) {
          container += 1;
          return jsonResponse({ id: `CONTAINER_${container}` });
        }
        if (url.includes('fields=status_code')) {
          return jsonResponse({ status_code: 'FINISHED' });
        }
        if (url.includes('/media_publish')) {
          const creationId = new URL(url).searchParams.get('creation_id');
          if (creationId === 'CONTAINER_2') {
            return jsonResponse(
              {
                error: {
                  code: 4,
                  message: 'Application request limit reached',
                },
              },
              400
            );
          }
          return jsonResponse({ id: 'PUBLISHED_1' });
        }
        if (url.includes('fields=permalink')) {
          return jsonResponse({ permalink: 'https://instagram.com/p/1' });
        }
        return jsonResponse({});
      });
    }

    it('does not retry a later story when its media_publish is throttled', async () => {
      const undiciFetch = storyFetchMock();
      setSocialFetchPorts(setupPorts(undiciFetch));

      const error = await provider
        .post('igId', 'access___user', storyPostDetails, {} as Integration)
        .catch((err) => err);

      const publishCalls = undiciFetch.mock.calls.filter(([url]) =>
        String(url).includes('/media_publish')
      );
      // Story 1 published once; story 2's four attempts are the only retries.
      expect(
        publishCalls.filter(([url]) => String(url).includes('CONTAINER_1'))
      ).toHaveLength(1);
      expect(
        publishCalls.filter(([url]) => String(url).includes('CONTAINER_2'))
      ).toHaveLength(4);
      expect(error).toBeInstanceOf(NonRetriableBadBodyError);
      expect(error).not.toBeInstanceOf(SocialRateLimitError);
    });

    it('keeps a throttle on the first story retriable', async () => {
      let container = 0;
      const undiciFetch = vi.fn(async (url: string) => {
        if (url.includes('/media?')) {
          container += 1;
          return jsonResponse({ id: `CONTAINER_${container}` });
        }
        if (url.includes('fields=status_code')) {
          return jsonResponse({ status_code: 'FINISHED' });
        }
        if (url.includes('/media_publish')) {
          return jsonResponse(
            {
              error: {
                code: 4,
                message: 'Application request limit reached',
              },
            },
            400
          );
        }
        if (url.includes('fields=permalink')) {
          return jsonResponse({ permalink: 'https://instagram.com/p/1' });
        }
        return jsonResponse({});
      });
      setSocialFetchPorts(setupPorts(undiciFetch));

      const error = await provider
        .post('igId', 'access___user', storyPostDetails, {} as Integration)
        .catch((err) => err);

      expect(error).toBeInstanceOf(SocialRateLimitError);
      const secondPublish = undiciFetch.mock.calls.filter(
        ([url]) =>
          String(url).includes('/media_publish') &&
          String(url).includes('CONTAINER_2')
      );
      expect(secondPublish).toHaveLength(0);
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
      // One follower_count/reach series request plus one total_value request
      // per day in the 30-day window (today inclusive).
      expect(insightCalls.length).toBe(32);
      expect(insightCalls.every(([url]) => (url as string).startsWith('https://'))).toBe(true);
    });

    it('bounds large analytics windows and shifts offset windows backward', async () => {
      const urls: string[] = [];
      const undiciFetch = vi.fn(async (url: string) => {
        urls.push(url);
        return jsonResponse({ data: [] });
      });
      setSocialFetchPorts(setupPorts(undiciFetch));

      await provider.analytics('igId', 'access___user', 400);
      // Series + one request per day in the bounded max window, not 400 days.
      expect(urls).toHaveLength(INSTAGRAM_ANALYTICS_MAX_WINDOW_DAYS + 2);
      const series = urls.find((url) =>
        url.includes('metric=follower_count,reach')
      )!;
      const since = Number(new URL(series).searchParams.get('since'));
      const until = Number(new URL(series).searchParams.get('until'));
      expect(dayjs.unix(until).diff(dayjs.unix(since), 'day')).toBe(
        INSTAGRAM_ANALYTICS_MAX_WINDOW_DAYS
      );

      urls.length = 0;
      await provider.analytics('igId', 'access___user', 30, undefined, {
        offsetDays: 30,
      });
      const offsetSeries = urls.find((url) =>
        url.includes('metric=follower_count,reach')
      )!;
      const offsetSince = Number(new URL(offsetSeries).searchParams.get('since'));
      const offsetUntil = Number(new URL(offsetSeries).searchParams.get('until'));
      expect(dayjs.unix(until).diff(dayjs.unix(offsetUntil), 'day')).toBe(30);
      expect(dayjs.unix(offsetUntil).diff(dayjs.unix(offsetSince), 'day')).toBe(
        INSTAGRAM_ANALYTICS_MAX_WINDOW_DAYS
      );
    });

    it('returns partial analytics results when a day request fails non-auth', async () => {
      const firstDay = dayjs().subtract(3, 'day').startOf('day');
      let dayRequests = 0;
      const undiciFetch = vi.fn(async (url: string) => {
        if (url.includes('metric=follower_count,reach')) {
          return jsonResponse({
            data: [
              {
                name: 'follower_count',
                values: [{ value: 10, end_time: '2026-01-02T00:00:00+0000' }],
              },
            ],
          });
        }
        dayRequests += 1;
        if (dayRequests === 1) {
          return jsonResponse({
            data: [{ name: 'likes', total_value: { value: 5 } }],
          });
        }
        throw new Error('temporary upstream failure');
      });
      setSocialFetchPorts(setupPorts(undiciFetch));

      const result = await provider.analytics('igId', 'access___user', 3);

      expect(result.find((entry) => entry.label === 'Follower Count')).toBeDefined();
      expect(result.find((entry) => entry.label === 'Likes')?.data).toEqual([
        { total: '5', date: firstDay.format('YYYY-MM-DD') },
      ]);
      // Stopped after the failed day instead of hammering the rest of the window.
      expect(dayRequests).toBe(2);
    });

    it('propagates refresh-token errors instead of returning partial results', async () => {
      const ports = setupPorts(
        vi.fn(async (url: string) => {
          if (url.includes('metric=follower_count,reach')) {
            return jsonResponse({ data: [] });
          }
          throw new (ports.RefreshTokenError as any)();
        })
      );
      setSocialFetchPorts(ports);

      await expect(
        provider.analytics('igId', 'access___user', 1)
      ).rejects.toBeInstanceOf(ports.RefreshTokenError);
    });

    it('redacts the access token from analytics timeout warnings', async () => {
      const warn = vi
        .spyOn((provider as any).logger, 'warn')
        .mockImplementation(() => undefined);
      const undiciFetch = vi.fn(async () => {
        const err = new Error('aborted');
        err.name = 'TimeoutError';
        throw err;
      });
      setSocialFetchPorts(setupPorts(undiciFetch));

      const result = await provider.analytics('igId', 'SECRET_TOKEN___user', 1);

      expect(result).toEqual([]);
      expect(warn).toHaveBeenCalledWith(
        'Instagram analytics series request failed',
        expect.objectContaining({ integrationId: 'igId' })
      );
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).not.toContain('SECRET_TOKEN');
      expect(logged).not.toContain('access_token');
      warn.mockRestore();
    });

    it('redacts URL credentials from the analytics series failure warning', async () => {
      const warn = vi
        .spyOn((provider as any).logger, 'warn')
        .mockImplementation(() => undefined);
      const undiciFetch = vi.fn(async (url: string) => {
        throw new Error(`transport failed: ${url}`);
      });
      setSocialFetchPorts(setupPorts(undiciFetch));

      await provider.analytics('igId', 'SECRET_TOKEN___user', 1);

      expect(warn).toHaveBeenCalledTimes(1);
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).not.toContain('SECRET_TOKEN');
      expect(logged).toContain('[REDACTED]');
      warn.mockRestore();
    });

    it('redacts URL credentials from the analytics daily failure warning', async () => {
      const warn = vi
        .spyOn((provider as any).logger, 'warn')
        .mockImplementation(() => undefined);
      const undiciFetch = vi.fn(async (url: string) => {
        if (url.includes('metric=follower_count,reach')) {
          return jsonResponse({
            data: [
              {
                name: 'follower_count',
                values: [{ value: 10, end_time: '2026-01-02T00:00:00+0000' }],
              },
            ],
          });
        }
        throw new Error(`transport failed: ${url}`);
      });
      setSocialFetchPorts(setupPorts(undiciFetch));

      const result = await provider.analytics('igId', 'SECRET_TOKEN___user', 1);

      expect(result.find((entry) => entry.label === 'Follower Count')).toBeDefined();
      expect(warn).toHaveBeenCalledTimes(1);
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).not.toContain('SECRET_TOKEN');
      expect(logged).toContain('[REDACTED]');
      warn.mockRestore();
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

  describe('comment() — thread follow-ups', () => {
    const comment = (lastCommentId?: string) =>
      provider.comment(
        'igId',
        'POST_1',
        lastCommentId,
        'access___user',
        [{ id: 'local-1', message: 'follow-up', settings: {} } as any],
        {} as Integration
      );

    it('starts a comment on the post for the first follow-up', async () => {
      const undiciFetch = vi.fn(async (url: string) => {
        if (url.includes('/comments?')) {
          return jsonResponse({ id: 'COMMENT_1' });
        }
        return jsonResponse({ permalink: 'https://www.instagram.com/p/abc/' });
      });
      setSocialFetchPorts(setupPorts(undiciFetch));

      const [response] = await comment();

      expect(undiciFetch.mock.calls[0][0]).toContain('/POST_1/comments?message=');
      expect(response.postId).toBe('COMMENT_1');
    });

    it('replies to the previous comment when lastCommentId is set', async () => {
      const undiciFetch = vi.fn(async (url: string) => {
        if (url.includes('/replies?')) {
          return jsonResponse({ id: 'COMMENT_2' });
        }
        return jsonResponse({ permalink: 'https://www.instagram.com/p/abc/' });
      });
      setSocialFetchPorts(setupPorts(undiciFetch));

      const [response] = await comment('COMMENT_1');

      expect(undiciFetch.mock.calls[0][0]).toContain(
        '/COMMENT_1/replies?message='
      );
      expect(response.postId).toBe('COMMENT_2');
    });
  });

  describe('KAN-1465 — Instagram comment field selection', () => {
    const integration = {
      internalId: 'int-1',
      name: 'Test User',
      profile: 'testuser',
      picture: 'https://ex.com/pic.jpg',
    } as Integration;

    it('requests the IG Comment field list, not the Facebook Comment fields', async () => {
      const undiciFetch = vi.fn(async () => jsonResponse({ data: [], paging: {} }));
      setSocialFetchPorts(setupPorts(undiciFetch));

      await provider.fetchComments(
        'ig-1',
        'tok',
        'media-1',
        undefined,
        integration
      );

      const [url] = undiciFetch.mock.calls[0] as [string];
      expect(url).toContain(
        'fields=id,text,timestamp,like_count,replies,from{id,username}&limit=50'
      );
      expect(url).not.toContain('message');
      expect(url).not.toContain('created_time');
      expect(url).not.toContain('reply_count');
      expect(url).not.toContain('user_likes');
    });

    it('maps a documented IG Comment response to the comment model', async () => {
      const undiciFetch = vi.fn(async () =>
        jsonResponse({
          data: [
            {
              id: 'ig-comment-1',
              text: 'Nice shot!',
              timestamp: '2024-01-01T00:00:00+0000',
              like_count: 7,
              from: { id: 'ig-user-1', username: 'jane.doe' },
              replies: { data: [{ id: 'reply-1' }, { id: 'reply-2' }] },
            },
          ],
          paging: { cursors: { after: 'next-cursor' } },
        })
      );
      setSocialFetchPorts(setupPorts(undiciFetch));

      const result = await provider.fetchComments(
        'ig-1',
        'tok',
        'media-1',
        undefined,
        integration
      );

      expect(result.comments).toHaveLength(1);
      expect(result.comments[0]).toMatchObject({
        platformCommentId: 'ig-comment-1',
        author: {
          id: 'ig-user-1',
          name: 'jane.doe',
          username: 'jane.doe',
          profileUrl: 'https://www.instagram.com/jane.doe',
        },
        content: 'Nice shot!',
        createdAt: '2024-01-01T00:00:00+0000',
        likeCount: 7,
        replyCount: 2,
      });
      expect(result.nextCursor).toBe('next-cursor');
    });
  });

  describe('KAN-1215 — Facebook-login composite access tokens', () => {
    const integration = {
      internalId: 'int-1',
      name: 'Test User',
      profile: 'testuser',
      picture: 'https://ex.com/pic.jpg',
    } as Integration;

    it('fetchComments sends only the page-token component', async () => {
      const undiciFetch = vi.fn(async () =>
        jsonResponse({ data: [], paging: {} })
      );
      setSocialFetchPorts(setupPorts(undiciFetch));

      await provider.fetchComments(
        'ig-1',
        'page-token___user-token',
        'media-1',
        undefined,
        integration
      );

      const [url] = undiciFetch.mock.calls[0] as [string];
      expect(url).toContain('access_token=page-token');
      expect(url).not.toContain('user-token');
      expect(url).not.toContain('___');
    });

    it('fetchComments leaves a standalone (uncomposited) token unchanged', async () => {
      const undiciFetch = vi.fn(async () =>
        jsonResponse({ data: [], paging: {} })
      );
      setSocialFetchPorts(setupPorts(undiciFetch));

      await provider.fetchComments(
        'ig-1',
        'standalone-token',
        'media-1',
        undefined,
        integration
      );

      const [url] = undiciFetch.mock.calls[0] as [string];
      expect(url).toContain('access_token=standalone-token');
    });

    it('replyToComment sends only the page-token component', async () => {
      const undiciFetch = vi.fn(async () => jsonResponse({ id: 'reply-1' }));
      setSocialFetchPorts(setupPorts(undiciFetch));

      await provider.replyToComment(
        'ig-1',
        'page-token___user-token',
        'media-1',
        'parent-1',
        'Thanks!',
        integration
      );

      const [url] = undiciFetch.mock.calls[0] as [string];
      expect(url).toBe(
        'https://graph.facebook.com/v20.0/parent-1/replies?access_token=page-token'
      );
      expect(url).not.toContain('___');
      expect(url).not.toContain('user-token');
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
    it('maps any Graph code-190 OAuthException body to refresh-token', () => {
      const body = JSON.stringify({
        error: {
          code: 190,
          type: 'OAuthException',
          message: 'Invalid OAuth access token - Cannot parse access token',
        },
      });
      expect(provider.handleErrors(body, 400)).toEqual({
        type: 'refresh-token',
        value:
          'Your Instagram access token is invalid or has expired, please re-authenticate',
      });
    });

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

  describe('KAN-908 — permalink read after a successful story publish', () => {
    it('returns the published story id when the last story permalink times out', async () => {
      let container = 0;
      let publish = 0;
      const undiciFetch = vi.fn(async (url: string) => {
        if (url.includes('/media?')) {
          container += 1;
          return jsonResponse({ id: `CONTAINER_${container}` });
        }
        if (url.includes('fields=status_code')) {
          return jsonResponse({ status_code: 'FINISHED' });
        }
        if (url.includes('/media_publish')) {
          publish += 1;
          return jsonResponse({ id: `PUBLISHED_${publish}` });
        }
        if (url.includes('fields=permalink')) {
          throw Object.assign(new Error('The operation was aborted'), {
            name: 'AbortError',
          });
        }
        return jsonResponse({});
      });
      setSocialFetchPorts(setupPorts(undiciFetch));

      const responses = await provider.post(
        'igId',
        'access___user',
        [
          {
            id: 'post1',
            message: 'hello',
            settings: { post_type: 'story' },
            media: [
              { path: 'https://cdn.example.com/one.jpg' },
              { path: 'https://cdn.example.com/two.jpg' },
            ],
          },
        ] as any,
        {} as Integration
      );

      const publishCalls = undiciFetch.mock.calls.filter(([url]) =>
        String(url).includes('/media_publish')
      );
      expect(publishCalls).toHaveLength(2);
      expect(responses[0]).toMatchObject({
        id: 'post1',
        postId: 'PUBLISHED_2',
        releaseURL: '',
        status: 'success',
      });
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

  describe('fetchComments — authoritative empty only for a real data array', () => {
    const integration = {} as Integration;

    // Captures every constructor argument so the assertions can see the
    // user-facing message the real BadBodyError keeps.
    class CapturingBadBodyError extends Error {
      constructor(
        public identifier: string,
        public json: string,
        public body: unknown,
        message = ''
      ) {
        super(message);
        this.name = 'BadBodyError';
      }
    }

    const setPorts = (
      undiciFetch: (url: string, init?: RequestInit) => Promise<Response>
    ) => {
      const ports = setupPorts(undiciFetch);
      ports.BadBodyError = CapturingBadBodyError as any;
      setSocialFetchPorts(ports);
    };

    const fetchComments = () =>
      provider.fetchComments('ig-1', 'access___user', 'media-1', undefined, integration);

    it('throws on a 2xx error envelope instead of reporting an empty comment set', async () => {
      const undiciFetch = vi.fn(async () =>
        jsonResponse({ error: { message: 'Invalid OAuth access token.', code: 190 } })
      );
      setPorts(undiciFetch);

      const err = await fetchComments().catch((e) => e);

      expect(err).toBeInstanceOf(CapturingBadBodyError);
      expect(err.message).toBe('Invalid OAuth access token.');
      expect(err.json).toContain('"code":190');
    });

    it('throws when a 2xx body carries no data array', async () => {
      const undiciFetch = vi.fn(async () => jsonResponse({ paging: { cursors: {} } }));
      setPorts(undiciFetch);

      const err = await fetchComments().catch((e) => e);

      expect(err).toBeInstanceOf(CapturingBadBodyError);
      expect(err.message).toMatch(/malformed response/i);
    });

    it('throws when data is present but is not an array', async () => {
      const undiciFetch = vi.fn(async () => jsonResponse({ data: { id: 'not-an-array' } }));
      setPorts(undiciFetch);

      const err = await fetchComments().catch((e) => e);

      expect(err).toBeInstanceOf(CapturingBadBodyError);
      expect(err.message).toMatch(/malformed response/i);
    });

    it('returns no comments for a successful authoritative empty data array', async () => {
      const undiciFetch = vi.fn(async () => jsonResponse({ data: [], paging: {} }));
      setPorts(undiciFetch);

      const result = await fetchComments();

      expect(result.comments).toEqual([]);
      expect(result.nextCursor).toBeUndefined();
    });

    it('returns comments and the next cursor from a successful page', async () => {
      const undiciFetch = vi.fn(async () =>
        jsonResponse({
          data: [{ id: 'comment-1', from: { id: 'user-9' } }],
          paging: { cursors: { after: 'cursor-2' } },
        })
      );
      setPorts(undiciFetch);

      const result = await fetchComments();

      expect(result.comments).toHaveLength(1);
      expect(result.comments[0].platformCommentId).toBe('comment-1');
      expect(result.nextCursor).toBe('cursor-2');
    });
  });

  describe('createComment', () => {
    it('posts a root comment on the media object, not the replies endpoint', async () => {
      const fetchMock = vi.fn(async () => jsonResponse({ id: 'comment-1' }));
      (provider as any).fetch = fetchMock;

      const result = await provider.createComment(
        'id',
        'token',
        'media-1',
        'hello',
        { internalId: 'i', name: 'N', profile: 'p' } as Integration,
      );

      const url = fetchMock.mock.calls[0][0] as string;
      expect(url).toContain('/media-1/comments?');
      expect(url).not.toContain('/replies');
      expect(url).toContain('message=hello');
      expect(result.platformCommentId).toBe('comment-1');
    });

    it('sends the page token, not the composite Facebook-login token', async () => {
      const fetchMock = vi.fn(async () => jsonResponse({ id: 'comment-1' }));
      (provider as any).fetch = fetchMock;

      await provider.createComment(
        'id',
        'page-token___user-token',
        'media-1',
        'hello',
        { internalId: 'i', name: 'N', profile: 'p' } as Integration,
      );

      const url = fetchMock.mock.calls[0][0] as string;
      expect(url).toContain('access_token=page-token');
      expect(url).not.toContain('___');
      expect(url).not.toContain('user-token');
    });
  });

  describe('KAN-2430 — comment failure handling and credential redaction', () => {
    const integration = {
      internalId: 'int-1',
      name: 'Test User',
      profile: 'testuser',
      picture: 'https://ex.com/pic.jpg',
    } as Integration;

    class CapturingBadBodyError extends Error {
      constructor(
        public identifier: string,
        public json: string,
        public body: unknown,
        message = '',
        public status?: number
      ) {
        super(message);
        this.name = 'BadBodyError';
      }
    }

    function setPortsWithCapture(
      undiciFetch: (url: string, init?: RequestInit) => Promise<Response>
    ) {
      const ports = setupPorts(undiciFetch);
      ports.BadBodyError = CapturingBadBodyError as any;
      setSocialFetchPorts(ports);
    }

    it('createComment passes a credential-free identifier to fetch so timeout errors cannot leak the token', async () => {
      const undiciFetch = vi.fn(async () => {
        const err = new Error('The operation was aborted');
        err.name = 'TimeoutError';
        throw err;
      });
      setPortsWithCapture(undiciFetch);
      const loggerError = vi.spyOn((provider as any).logger, 'error');

      const err = await provider
        .createComment(
          'id',
          'page-token___user-token',
          'media-1',
          'hello',
          integration
        )
        .catch((e) => e);

      expect(err).toBeInstanceOf(Error);
      expect(err.name).toBe('TimeoutError');
      expect(err.message).toContain('Outbound request to instagram timed out');
      expect(err.message).not.toContain('page-token');
      expect(err.message).not.toContain('user-token');
      expect(loggerError).toHaveBeenCalledTimes(1);
      expect(loggerError.mock.calls[0][0]).not.toContain('page-token');
      expect(loggerError.mock.calls[0][0]).not.toContain('user-token');
    });

    it('createComment redacts credentials in logged errors and rethrows the original error', async () => {
      const original = new Error(
        'request failed: https://graph.facebook.com/v20.0/media-1/comments?access_token=secret-token&message=hello'
      );
      (provider as any).fetch = vi.fn(async () => {
        throw original;
      });
      const loggerError = vi.spyOn((provider as any).logger, 'error');

      const err = await provider
        .createComment('id', 'secret-token', 'media-1', 'hello', integration)
        .catch((e) => e);

      expect(err).toBe(original);
      expect(loggerError).toHaveBeenCalledTimes(1);
      expect(loggerError.mock.calls[0][0]).toContain('access_token=[REDACTED]');
      expect(loggerError.mock.calls[0][0]).not.toContain('secret-token');
    });

    it('createComment preserves the provider rejection instead of returning an empty comment id', async () => {
      const undiciFetch = vi.fn(async () =>
        jsonResponse(
          { error: { message: 'Instagram user is restricted', code: 400, error_subcode: 2207050 } },
          400
        )
      );
      setPortsWithCapture(undiciFetch);
      vi.spyOn((provider as any).logger, 'error').mockImplementation(() => undefined);

      const err = await provider
        .createComment('id', 'page-token___user-token', 'media-1', 'hello', integration)
        .catch((e) => e);

      expect(err).toBeInstanceOf(CapturingBadBodyError);
      expect(err.message).toBe('Instagram user is restricted');
      expect(err.status).toBe(400);
      expect(err.identifier).toBe('instagram');
    });

    it('createComment throws when a 2xx response carries no comment id', async () => {
      (provider as any).fetch = vi.fn(async () => jsonResponse({ success: true }));
      vi.spyOn((provider as any).logger, 'error').mockImplementation(() => undefined);
      setPortsWithCapture(vi.fn());

      const err = await provider
        .createComment('id', 'token', 'media-1', 'hello', integration)
        .catch((e) => e);

      expect(err).toBeInstanceOf(CapturingBadBodyError);
      expect(err.message).toMatch(/returned no comment id/);
    });

    it('replyToComment redacts credentials in logged errors and rethrows the original error', async () => {
      const original = new Error(
        'request failed: https://graph.facebook.com/v20.0/parent-1/replies?access_token=secret-token'
      );
      (provider as any).fetch = vi.fn(async () => {
        throw original;
      });
      const loggerError = vi.spyOn((provider as any).logger, 'error');

      const err = await provider
        .replyToComment('id', 'secret-token', 'media-1', 'parent-1', 'Thanks!', integration)
        .catch((e) => e);

      expect(err).toBe(original);
      expect(loggerError).toHaveBeenCalledTimes(1);
      expect(loggerError.mock.calls[0][0]).toContain('access_token=[REDACTED]');
      expect(loggerError.mock.calls[0][0]).not.toContain('secret-token');
    });

    it('replyToComment passes a credential-free identifier so timeout errors cannot leak the token', async () => {
      const undiciFetch = vi.fn(async () => {
        const err = new Error('The operation was aborted');
        err.name = 'TimeoutError';
        throw err;
      });
      setPortsWithCapture(undiciFetch);
      const loggerError = vi.spyOn((provider as any).logger, 'error');

      const err = await provider
        .replyToComment(
          'id',
          'page-token___user-token',
          'media-1',
          'parent-1',
          'Thanks!',
          integration
        )
        .catch((e) => e);

      expect(err).toBeInstanceOf(Error);
      expect(err.name).toBe('TimeoutError');
      expect(err.message).toContain('Outbound request to instagram timed out');
      expect(err.message).not.toContain('page-token');
      expect(err.message).not.toContain('user-token');
      expect(loggerError).toHaveBeenCalledTimes(1);
      expect(loggerError.mock.calls[0][0]).not.toContain('page-token');
      expect(loggerError.mock.calls[0][0]).not.toContain('user-token');
    });

    it('replyToComment throws when a 2xx response carries no comment id', async () => {
      (provider as any).fetch = vi.fn(async () => jsonResponse({ success: true }));
      vi.spyOn((provider as any).logger, 'error').mockImplementation(() => undefined);
      setPortsWithCapture(vi.fn());

      const err = await provider
        .replyToComment('id', 'token', 'media-1', 'parent-1', 'Thanks!', integration)
        .catch((e) => e);

      expect(err).toBeInstanceOf(CapturingBadBodyError);
      expect(err.message).toMatch(/returned no comment id/);
    });
  });

  describe('KAN-2474 — credentialed Graph fetches use a credential-free identifier', () => {
    const integration = {} as Integration;

    function setTimingOutPorts() {
      const undiciFetch = vi.fn(async () => {
        const err = new Error('The operation was aborted');
        err.name = 'TimeoutError';
        throw err;
      });
      setSocialFetchPorts(setupPorts(undiciFetch));
      return undiciFetch;
    }

    async function expectProviderTimeout(
      run: () => Promise<unknown>,
      secrets: string[]
    ) {
      setTimingOutPorts();
      const err = await run().catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toContain('Outbound request to instagram timed out');
      expect(err.message).not.toContain('graph.facebook.com');
      for (const secret of secrets) {
        expect(err.message).not.toContain(secret);
      }
    }

    it('authenticate() names the provider on token-exchange timeout without leaking OAuth credentials', async () => {
      await expectProviderTimeout(
        () =>
          provider.authenticate(
            { code: 'AUTH_CODE', codeVerifier: '', refresh: '' },
            {
              client_id: 'client-id',
              client_secret: 'CLIENT_SECRET',
            } as any
          ),
        ['CLIENT_SECRET', 'AUTH_CODE', 'access_token']
      );
    });

    it('pages() names the provider on timeout without leaking the access token', async () => {
      await expectProviderTimeout(
        () => provider.pages('PAGE_TOKEN___USER_TOKEN'),
        ['PAGE_TOKEN', 'USER_TOKEN', 'access_token']
      );
    });

    it('fetchPageInformation() names the provider on timeout without leaking the access token', async () => {
      await expectProviderTimeout(
        () =>
          provider.fetchPageInformation('PAGE_TOKEN___USER_TOKEN', {
            pageId: 'page-1',
            id: 'ig-1',
          }),
        ['PAGE_TOKEN', 'USER_TOKEN', 'access_token']
      );
    });

    it('post() names the provider on timeout without leaking the access token', async () => {
      await expectProviderTimeout(
        () =>
          provider.post(
            'ig-1',
            'PAGE_TOKEN___USER_TOKEN',
            [
              {
                id: 'post-1',
                message: 'hello',
                settings: {},
                media: [{ path: 'https://cdn.example.com/image.jpg' }],
              },
            ] as any,
            integration
          ),
        ['PAGE_TOKEN', 'USER_TOKEN', 'access_token']
      );
    });

    it('comment() names the provider on timeout without leaking the access token', async () => {
      await expectProviderTimeout(
        () =>
          provider.comment(
            'ig-1',
            'post-1',
            undefined,
            'PAGE_TOKEN___USER_TOKEN',
            [{ id: 'post-1', message: 'hello', settings: {} }] as any,
            integration
          ),
        ['PAGE_TOKEN', 'USER_TOKEN', 'access_token']
      );
    });

    it('music() names the provider on timeout without leaking the access token', async () => {
      await expectProviderTimeout(
        () => provider.music('PAGE_TOKEN___USER_TOKEN', { q: 'jazz' }),
        ['PAGE_TOKEN', 'USER_TOKEN', 'access_token']
      );
    });

    it('fetchComments() names the provider on timeout without leaking the access token', async () => {
      await expectProviderTimeout(
        () =>
          provider.fetchComments(
            'ig-1',
            'PAGE_TOKEN___USER_TOKEN',
            'post-1',
            undefined,
            integration
          ),
        ['PAGE_TOKEN', 'USER_TOKEN', 'access_token']
      );
    });

    it('postAnalytics() redacts the access token from logged timeout errors', async () => {
      setTimingOutPorts();
      const loggerError = vi
        .spyOn((provider as any).logger, 'error')
        .mockImplementation(() => undefined);

      const result = await provider.postAnalytics(
        'int-1',
        'PAGE_TOKEN___USER_TOKEN',
        'post-1',
        1
      );

      expect(result).toEqual([]);
      expect(loggerError).toHaveBeenCalledTimes(1);
      const logged = loggerError.mock.calls[0][0] as string;
      expect(logged).not.toContain('PAGE_TOKEN');
      expect(logged).not.toContain('USER_TOKEN');
      expect(logged).not.toContain('access_token');
      loggerError.mockRestore();
    });
  });
});
