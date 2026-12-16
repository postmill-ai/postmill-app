import { describe, it, expect, vi, beforeEach } from 'vitest';
import { TelegramProvider } from '@postmill-ai/provider-telegram';
import { FacebookProvider } from '@postmill-ai/provider-facebook';
import { ThreadsProvider } from '@postmill-ai/provider-threads';
import { PinterestProvider } from '@postmill-ai/provider-pinterest';
import { GmbProvider } from '@postmill-ai/provider-gmb';
import { TumblrProvider } from '@postmill-ai/provider-tumblr';
import { RedditProvider } from '@postmill-ai/provider-reddit';
import { DiscordProvider } from '@postmill-ai/provider-discord';
import { SlackProvider } from '@postmill-ai/provider-slack';
import { WordpressProvider } from '@postmill-ai/provider-wordpress';
import { PixelfedProvider } from '@postmill-ai/provider-pixelfed';
import { PeerTubeProvider } from '@postmill-ai/provider-peertube';
import { LemmyProvider } from '@postmill-ai/provider-lemmy';
import { VkProvider } from '@postmill-ai/provider-vk';
import { MastodonProvider, MisskeyProvider, LinkedinProvider } from '../domains/social-families';

const credentials = {
  client_id: 'client',
  client_secret: 'secret',
  token: 'bot-token',
  instanceUrl: 'https://social.example',
};
const integration = { customInstanceDetails: null } as any;
const details = (overrides: Record<string, any> = {}) => ({
  id: 'post-1',
  releaseId: 'release-1',
  settings: { channel: 'C1', type: 'posts' },
  releaseURL: 'https://discord.com/channels/G1/C1/release-1',
  ...overrides,
});

const providers = () => ({
  facebook: new FacebookProvider(),
  threads: new ThreadsProvider(),
  pinterest: new PinterestProvider(),
  gmb: new GmbProvider(),
  tumblr: new TumblrProvider(),
  reddit: new RedditProvider(),
  discord: new DiscordProvider(),
  slack: new SlackProvider(),
  wordpress: new WordpressProvider(),
  pixelfed: new PixelfedProvider(),
  peertube: new PeerTubeProvider(),
  lemmy: new LemmyProvider(),
  vk: new VkProvider(),
  mastodon: new MastodonProvider(),
  misskey: new MisskeyProvider(),
  linkedin: new LinkedinProvider(),
});

const expectedPaths: Record<string, string> = {
  facebook: 'https://graph.facebook.com/v20.0/release-1',
  threads: 'https://graph.threads.net/v1.0/release-1',
  pinterest: 'https://api.pinterest.com/v5/pins/release-1',
  gmb: 'https://mybusiness.googleapis.com/v4/release-1',
  tumblr: 'https://api.tumblr.com/v2/blog/account/post/delete',
  reddit: 'https://oauth.reddit.com/api/del',
  discord: 'https://discord.com/api/channels/C1/messages/release-1',
  slack: 'https://slack.com/api/chat.delete',
  wordpress: 'https://blog.example/wp-json/wp/v2/posts/release-1?force=true',
  pixelfed: 'https://social.example/api/v1/statuses/release-1',
  peertube: 'https://social.example/api/v1/videos/release-1',
  lemmy: 'https://social.example/api/v3/post/delete',
  mastodon: 'https://social.example/api/v1/statuses/release-1',
  misskey: 'https://social.example/api/notes/delete',
};

describe('social deletePost REST adapters', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(Object.keys(expectedPaths))('%s deletes through its provider endpoint', async (name) => {
    const provider = providers()[name as keyof ReturnType<typeof providers>] as any;
    if (name === 'pixelfed' || name === 'peertube') {
      provider.creds = vi.fn(() => ({
        base: 'https://social.example',
        token: 'token',
        username: 'user',
        password: 'password',
      }));
    }
    if (name === 'peertube') provider.login = vi.fn().mockResolvedValue('token');
    if (name === 'lemmy') {
      provider.getJwtAndService = vi.fn().mockResolvedValue({
        jwt: 'jwt',
        service: 'https://social.example',
      });
    }
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(name === 'slack' ? '{"ok":true}' : '{"response":1}', { status: 200 })
    );
    provider.fetch = fetchMock;
    const accessToken = name === 'wordpress'
      ? Buffer.from(JSON.stringify({
          domain: 'https://blog.example',
          username: 'user',
          password: 'password',
        })).toString('base64')
      : 'token';

    const result = await provider.deletePost(
      'account',
      accessToken,
      details(),
      integration,
      credentials
    );

    expect(result).toEqual({ status: 'deleted' });
    expect(String(fetchMock.mock.calls[0][0])).toContain(expectedPaths[name]);
  });

  it.each([
    ['reddit', 'https://oauth.reddit.com/api/del', 't1_release-1'],
    ['discord', 'https://discord.com/api/channels/C1/messages/release-1', ''],
    ['wordpress', 'https://blog.example/wp-json/wp/v2/comments/release-1?force=true', ''],
    ['peertube', 'https://social.example/api/v1/videos/root-release/comments/release-1', ''],
    ['lemmy', 'https://social.example/api/v3/comment/delete', ''],
    ['vk', 'https://api.vk.com/method/wall.deleteComment', 'comment_id=release-1'],
    ['linkedin', 'https://api.linkedin.com/rest/socialActions/root-release/comments/release-1', ''],
  ])('%s deletes a reply through its reply endpoint', async (name, expected, bodyText) => {
    const provider = providers()[name as keyof ReturnType<typeof providers>] as any;
    if (name === 'peertube') {
      provider.creds = vi.fn(() => ({
        base: 'https://social.example',
        username: 'user',
        password: 'password',
      }));
      provider.login = vi.fn().mockResolvedValue('token');
    }
    if (name === 'lemmy') {
      provider.getJwtAndService = vi.fn().mockResolvedValue({
        jwt: 'jwt',
        service: 'https://social.example',
      });
    }
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"response":1}', { status: 200 }));
    provider.fetch = fetchMock;
    const accessToken = name === 'wordpress'
      ? Buffer.from(JSON.stringify({
          domain: 'https://blog.example',
          username: 'user',
          password: 'password',
        })).toString('base64')
      : 'token';

    await provider.deletePost(
      'account',
      accessToken,
      details({ parentReleaseId: 'root-release' }),
      integration,
      credentials
    );

    expect(String(fetchMock.mock.calls[0][0])).toContain(expected);
    if (bodyText) {
      const requestText = `${fetchMock.mock.calls[0][0]} ${String(fetchMock.mock.calls[0][1].body)}`;
      expect(requestText).toContain(bodyText);
    }
  });

  it('deletes LinkedIn root posts with an encoded URN', async () => {
    const provider = new LinkedinProvider() as any;
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    provider.fetch = fetchMock;

    await provider.deletePost(
      'account',
      'token',
      details({ releaseId: 'urn:li:share:1' }),
      integration,
      credentials
    );

    expect(String(fetchMock.mock.calls[0][0])).toBe(
      'https://api.linkedin.com/rest/posts/urn%3Ali%3Ashare%3A1'
    );
  });

  it.each([
    'facebook', 'threads', 'pinterest', 'gmb', 'tumblr', 'reddit',
    'wordpress', 'pixelfed', 'peertube', 'lemmy', 'vk', 'mastodon', 'misskey', 'linkedin',
  ])('%s treats not found as already deleted', async (name) => {
    const provider = providers()[name as keyof ReturnType<typeof providers>] as any;
    if (name === 'pixelfed' || name === 'peertube') {
      provider.creds = vi.fn(() => ({
        base: 'https://social.example',
        token: 'token',
        username: 'user',
        password: 'password',
      }));
    }
    if (name === 'peertube') provider.login = vi.fn().mockResolvedValue('token');
    if (name === 'lemmy') {
      provider.getJwtAndService = vi.fn().mockResolvedValue({
        jwt: 'jwt',
        service: 'https://social.example',
      });
    }
    provider.fetch = vi.fn().mockRejectedValue(Object.assign(new Error('missing'), { status: 404 }));
    const accessToken = name === 'wordpress'
      ? Buffer.from(JSON.stringify({
          domain: 'https://blog.example',
          username: 'user',
          password: 'password',
        })).toString('base64')
      : 'token';

    const result = await provider.deletePost(
      'account',
      accessToken,
      details(),
      integration,
      credentials
    );

    expect(result).toEqual({ status: 'already_deleted' });
  });

  it.each([15, 100, 200, 211, 212])(
    'preserves VK post deletion error %s',
    async (errorCode) => {
      const provider = new VkProvider() as any;
      provider.fetch = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: { error_code: errorCode } }), {
          status: 200,
        })
      );

      await expect(
        provider.deletePost('account', 'token', details(), integration, credentials)
      ).rejects.toThrow('VK deletion failed');
    }
  );

  it('preserves VK comment deletion access errors', async () => {
    const provider = new VkProvider() as any;
    provider.fetch = vi.fn().mockResolvedValue(
      new Response('{"error":{"error_code":211}}', { status: 200 })
    );

    await expect(
      provider.deletePost(
        'account',
        'token',
        details({ parentReleaseId: 'root-release' }),
        integration,
        credentials
      )
    ).rejects.toThrow('VK deletion failed');
  });

  it('maps Slack message_not_found to already_deleted', async () => {
    const provider = new SlackProvider() as any;
    provider.fetch = vi.fn().mockResolvedValue(
      new Response('{"ok":false,"error":"message_not_found"}', { status: 200 })
    );

    const result = await provider.deletePost('account', 'token', details(), integration, credentials);

    expect(result).toEqual({ status: 'already_deleted' });
  });

  it('maps Discord Unknown Message (code 10008) to already_deleted', async () => {
    const provider = new DiscordProvider() as any;
    provider.fetch = vi.fn().mockRejectedValue(
      Object.assign(new Error('Unknown Message'), {
        status: 404,
        json: '{"message": "Unknown Message", "code": 10008}',
      })
    );

    const result = await provider.deletePost(
      'account',
      'token',
      details({ releaseURL: 'https://discord.com/channels/G1/C1/release-1' }),
      integration,
      credentials
    );

    expect(result).toEqual({ status: 'already_deleted' });
  });

  it('does not treat a bare Discord 404 as already_deleted', async () => {
    const provider = new DiscordProvider() as any;
    provider.fetch = vi.fn().mockRejectedValue(
      Object.assign(new Error('Not Found'), {
        status: 404,
        json: '{"message": "Not Found", "code": 0}',
      })
    );

    await expect(
      provider.deletePost(
        'account',
        'token',
        details({ releaseURL: 'https://discord.com/channels/G1/C1/release-1' }),
        integration,
        credentials
      )
    ).rejects.toThrow('Not Found');
  });

  it('maps Telegram message to delete not found to already_deleted', async () => {
    const provider = new TelegramProvider() as any;
    (provider as any).createBot = vi.fn(() => ({
      deleteMessage: vi.fn(async () => {
        throw Object.assign(new Error('ETELEGRAM: 400 Bad Request: message to delete not found'), {
          code: 'EFATAL',
        });
      }),
    }));

    const result = await provider.deletePost(
      'account',
      '-1001',
      details(),
      integration,
      { client_id: 'bot-token' } as any
    );

    expect(result).toEqual({ status: 'already_deleted' });
  });

  it('deletes every Reddit id in a compound release', async () => {
    const provider = new RedditProvider() as any;
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    provider.fetch = fetchMock;

    const result = await provider.deletePost(
      'account',
      'token',
      details({ releaseId: 'abc,def' }),
      integration,
      credentials
    );

    expect(result).toEqual({ status: 'deleted' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0][1].body)).toContain('t3_abc');
    expect(String(fetchMock.mock.calls[1][1].body)).toContain('t3_def');
  });
});
