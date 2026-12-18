import { describe, it, expect, vi } from 'vitest';

// uploadMedia reads the source and runs sharp directly (not through the
// SocialAbstract ports), so stub both to keep this an offline contract test.
vi.mock('@postmill-ai/helpers/utils/read.or.fetch', () => ({
  readOrFetch: vi.fn(async () => Buffer.from('image')),
}));
vi.mock('sharp', () => ({
  default: () => ({
    resize: () => ({ gif: () => ({ toBuffer: async () => Buffer.from('gif') }) }),
  }),
}));

import { setSocialFetchPorts } from '@postmill-ai/provider-kernel';
import {
  getVpnDispatcher,
  runWithVpnDispatcher,
} from '@postmill-ai/nestjs-libraries/vpn/vpn.context';
import { XProvider } from './social.adapter';

// Adapter-level VPN egress contract for the X (Twitter) provider.
//
// twitter-api-v2 owns its HTTP transport, so the adapter installs a pre-request
// plugin that hands every signed request to SocialAbstract.fetch(). These tests
// drive the real TwitterApi client with a recording undiciFetch port and assert
// that every request (media upload + publish, analytics timeline, comment
// search) carries the active per-channel VPN dispatcher.

interface Rec {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
  dispatcher: any;
}

function recorder(handler: (url: string) => any): Rec[] {
  const recs: Rec[] = [];
  const undiciFetch = (async (input: any, init: any = {}) => {
    recs.push({
      url: String(input),
      method: init.method || 'GET',
      headers: init.headers || {},
      body: init.body,
      dispatcher: init.dispatcher,
    });
    return handler(String(input));
  }) as any;
  setSocialFetchPorts({
    getVpnDispatcher,
    ssrfSafeDispatcher: undefined,
    isSafePublicHttpsUrl: async () => true,
    undiciFetch,
    RefreshTokenError: class extends Error {},
    BadBodyError: class extends Error {},
    timer: (async () => undefined) as any,
    sharp: (() => ({
      resize: () => ({ gif: () => ({ toBuffer: async () => Buffer.from('gif') }) }),
      metadata: async () => ({ width: 1, height: 1 }),
    })) as any,
    readOrFetch: (async () => Buffer.from('image')) as any,
    safeFetch: undiciFetch,
  } as any);
  return recs;
}

function res(body: any, status = 200) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    headers: new Headers({ 'content-type': 'application/json' }),
  } as any;
}

describe('x provider VPN transport', () => {
  it('sends media upload and the tweet through the channel dispatcher', async () => {
    const dispatcher = { name: 'channel-vpn' };
    const recs = recorder((url) => {
      if (url.includes('/2/media/upload/initialize')) {
        return res({ data: { id: 'media-1' } });
      }
      if (url.includes('/2/media/upload/media-1/append')) {
        return res({ data: {} });
      }
      if (url.includes('/2/media/upload/media-1/finalize')) {
        return res({ data: { id: 'media-1' } });
      }
      if (url.endsWith('/2/tweets')) {
        return res({ data: { id: 'tweet-1' } });
      }
      throw new Error(`unexpected request: ${url}`);
    });
    const provider = new XProvider();

    const out = await runWithVpnDispatcher(dispatcher as any, () =>
      provider.post(
        'me',
        'access-token:access-secret',
        [
          {
            id: 'p1',
            message: 'media post over the VPN',
            media: [{ path: 'https://cdn.example.com/image.png' }],
            settings: {},
          } as any,
        ],
        { profile: 'myhandle' } as any,
        { client_id: 'app-key', client_secret: 'app-secret' } as any
      )
    );

    expect(out[0].postId).toBe('tweet-1');
    expect(recs.length).toBeGreaterThanOrEqual(4);
    for (const rec of recs) {
      expect(rec.dispatcher).toBe(dispatcher);
    }
    const tweet = recs.find((rec) => rec.url.endsWith('/2/tweets'))!;
    expect(JSON.parse(tweet.body).media.media_ids).toEqual(['media-1']);
  });

  it('sends the user timeline and tweet metrics through the channel dispatcher', async () => {
    const dispatcher = { name: 'channel-vpn' };
    const recs = recorder((url) => {
      if (url.includes('/2/users/user-1/tweets')) {
        return res({ data: [{ id: 't1' }], meta: { result_count: 1 } });
      }
      if (url.includes('/2/tweets?')) {
        return res({
          data: [
            {
              id: 't1',
              public_metrics: {
                impression_count: 10,
                bookmark_count: 1,
                like_count: 2,
                quote_count: 0,
                reply_count: 3,
                retweet_count: 4,
              },
            },
          ],
        });
      }
      throw new Error(`unexpected request: ${url}`);
    });
    const provider = new XProvider();

    const metrics = await runWithVpnDispatcher(dispatcher as any, () =>
      provider.analytics('user-1', 'access-token:access-secret', 7, {
        client_id: 'app-key',
        client_secret: 'app-secret',
      } as any)
    );

    expect(metrics.length).toBeGreaterThan(0);
    expect(recs.map((rec) => new URL(rec.url).pathname)).toEqual([
      '/2/users/user-1/tweets',
      '/2/tweets',
    ]);
    for (const rec of recs) {
      expect(rec.dispatcher).toBe(dispatcher);
    }
  });

  it('sends the comment search through the channel dispatcher', async () => {
    const dispatcher = { name: 'channel-vpn' };
    const recs = recorder((url) => {
      if (url.includes('/2/tweets/search/recent')) {
        return res({
          data: [
            {
              id: 'tweet-1',
              author_id: 'author-1',
              text: 'Nice post!',
              created_at: '2024-01-01T00:00:00.000Z',
              public_metrics: { like_count: 5, reply_count: 1 },
            },
          ],
          includes: {
            users: [
              {
                id: 'author-1',
                name: 'John',
                username: 'john',
                profile_image_url: 'https://example.com/pic.jpg',
              },
            ],
          },
          meta: { next_token: 'cursor-2' },
        });
      }
      throw new Error(`unexpected request: ${url}`);
    });
    const provider = new XProvider();

    const result = await runWithVpnDispatcher(dispatcher as any, () =>
      provider.fetchComments(
        'me',
        'access-token:access-secret',
        'post-1',
        undefined,
        {} as any,
        { client_id: 'app-key', client_secret: 'app-secret' } as any
      )
    );

    expect(result.comments[0].platformCommentId).toBe('tweet-1');
    expect(result.nextCursor).toBe('cursor-2');
    expect(recs).toHaveLength(1);
    expect(recs[0].url).toContain('/2/tweets/search/recent');
    expect(recs[0].dispatcher).toBe(dispatcher);
  });
});
