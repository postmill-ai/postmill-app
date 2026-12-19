import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setSocialFetchPorts } from '@postmill-ai/provider-kernel';
import { DevToProvider } from './social.adapter';

const encodeCallback = (payload: Record<string, unknown>) =>
  Buffer.from(JSON.stringify(payload)).toString('base64');

beforeEach(() => {
  setSocialFetchPorts({
    safeFetch: vi.fn(async () => ({
      ok: true,
      json: async () => ({}),
    })) as any,
    isSafePublicHttpsUrl: async () => true,
    getVpnDispatcher: () => undefined,
    ssrfSafeDispatcher: {},
    undiciFetch: vi.fn(),
    RefreshTokenError: Error,
    BadBodyError: Error,
    timer: (ms: number) => new Promise((r) => setTimeout(r, ms)),
    sharp: vi.fn(),
    readOrFetch: vi.fn(),
  } as any);
});

describe('DevToProvider.fetchComments', () => {
  it('flattens nested children and links replies to their parent id_code', async () => {
    const provider = new DevToProvider();
    (provider as any).fetch = vi.fn(async () => ({
      json: async () => [
        {
          id_code: 'root',
          body_html: '<p>Root</p>',
          created_at: '2026-12-10T12:00:00Z',
          user: { user_id: 1, name: 'Root Author', username: 'root' },
          children: [
            {
              id_code: 'child',
              body_html: '<p>Child</p>',
              created_at: '2026-12-10T12:01:00Z',
              user: { user_id: 2, name: 'Child Author', username: 'child' },
              children: [
                {
                  id_code: 'grandchild',
                  body_html: '<p>Grandchild</p>',
                  created_at: '2026-12-10T12:02:00Z',
                  user: { user_id: 3, name: 'Grandchild Author', username: 'grandchild' },
                  children: [],
                },
              ],
            },
          ],
        },
        {
          id_code: 'second-root',
          body_html: '<p>Second root</p>',
          created_at: '2026-12-10T12:03:00Z',
          user: { user_id: 4, name: 'Second Author', username: 'second' },
        },
      ],
    }));

    const result = await provider.fetchComments(
      'internal-id',
      'api-key',
      'article-1',
      undefined,
      {} as any,
    );

    expect(result.comments.map((c) => ({
      id: c.platformCommentId,
      parent: c.parentPlatformCommentId,
      content: c.content,
    }))).toEqual([
      { id: 'root', parent: undefined, content: 'Root' },
      { id: 'child', parent: 'root', content: 'Child' },
      { id: 'grandchild', parent: 'child', content: 'Grandchild' },
      { id: 'second-root', parent: undefined, content: 'Second root' },
    ]);
    expect((provider as any).fetch).toHaveBeenCalledWith(
      'https://dev.to/api/comments?a_id=article-1',
      { headers: { 'api-key': 'api-key' } },
    );
  });
});

describe('DevToProvider comments capabilities', () => {
  it('advertises likes and replies as unsupported because Forem has no public write route', () => {
    const provider = new DevToProvider();
    expect(provider.commentsCapabilities).toEqual({ read: true, reply: false, like: false });
    expect(provider.replyToComment).toBeUndefined();
  });
});

describe('DevToProvider.authenticate (S-19)', () => {
  it('accepts a valid apiKey callback', async () => {
    const provider = new DevToProvider();
    (provider as any).fetch = vi.fn(async () => ({
      json: async () => ({
        name: 'Dev User',
        id: 1,
        profile_image: 'https://dev.to/avatar.png',
        username: 'devuser',
      }),
    })) as any;

    const result = await provider.authenticate({
      code: encodeCallback({ apiKey: 'my-api-key' }),
      codeVerifier: 'x',
    });

    if (typeof result === 'string') {
      throw new Error(`Expected object, got: ${result}`);
    }
    expect(result.username).toBe('devuser');
    expect(result.accessToken).toBe('my-api-key');
  });

  it('rejects malformed base64/JSON', async () => {
    const provider = new DevToProvider();
    const result = await provider.authenticate({
      code: 'not-base64!!!',
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });

  it('rejects missing apiKey', async () => {
    const provider = new DevToProvider();
    const result = await provider.authenticate({
      code: encodeCallback({ foo: 'bar' }),
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });

  it('rejects non-string apiKey', async () => {
    const provider = new DevToProvider();
    const result = await provider.authenticate({
      code: encodeCallback({ apiKey: 123 }),
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });
});

describe('DevToProvider.fetchComments', () => {
  it('converts HTML comment bodies to readable plain text', async () => {
    const provider = new DevToProvider();
    (provider as any).fetch = vi.fn(async () => ({
      json: async () => [
        {
          id_code: 'comment-1',
          user: { user_id: 1, name: 'Ada', username: 'ada' },
          body_html:
            '<p>Hello <strong>world</strong></p><p>Second &amp; last</p>',
          created_at: '2026-01-01T00:00:00Z',
          reactions: { sum: 3 },
        },
      ],
    })) as any;

    const result = await provider.fetchComments(
      'id',
      'token',
      'post-id',
      undefined,
      {} as any
    );

    expect(result.comments[0].content).toBe('Hello world\nSecond & last');
    expect(result.comments[0].content).not.toContain('<');
  });

  it('falls back to body_text when body_html is absent', async () => {
    const provider = new DevToProvider();
    (provider as any).fetch = vi.fn(async () => ({
      json: async () => [
        {
          id_code: 'comment-1',
          user: { user_id: 1, name: 'Ada', username: 'ada' },
          body_text: 'Plain body',
          created_at: '2026-01-01T00:00:00Z',
        },
      ],
    })) as any;

    const result = await provider.fetchComments(
      'id',
      'token',
      'post-id',
      undefined,
      {} as any
    );

    expect(result.comments[0].content).toBe('Plain body');
  });
});
