import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setSocialFetchPorts } from '@postmill-ai/provider-kernel';
import type { MediaContent } from '@postmill-ai/provider-kernel';
import { LemmyProvider } from './social.adapter';

vi.mock('@postmill-ai/helpers/auth/auth.service', () => ({
  AuthService: {
    fixedDecryption: (value: string) => value,
  },
}));

const encodeCallback = (payload: Record<string, string>) =>
  Buffer.from(JSON.stringify(payload)).toString('base64');

beforeEach(() => {
  setSocialFetchPorts({
    safeFetch: vi.fn(async () => ({
      ok: true,
      status: 200,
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

describe('LemmyProvider.authenticate (S-11)', () => {
  it('accepts a valid HTTPS service callback', async () => {
    const provider = new LemmyProvider();
    setSocialFetchPorts({
      safeFetch: vi.fn(async (url: string) => {
        if (url.includes('/api/v3/user/login')) {
          return { ok: true, status: 200, json: async () => ({ jwt: 'token' }) } as any;
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            person_view: {
              person: { id: 1, name: 'user', display_name: 'User', avatar: '' },
            },
          }),
        } as any;
      }),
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

    const result = await provider.authenticate({
      code: encodeCallback({
        service: 'https://lemmy.world',
        identifier: 'user',
        password: 'secret',
      }),
      codeVerifier: 'x',
    });

    if (typeof result === 'string') {
      throw new Error(`Expected object, got: ${result}`);
    }
    expect(result.username).toBe('user');
  });

  it('rejects http: services', async () => {
    const provider = new LemmyProvider();
    const result = await provider.authenticate({
      code: encodeCallback({
        service: 'http://lemmy.world',
        identifier: 'user',
        password: 'secret',
      }),
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });

  it('rejects localhost', async () => {
    const provider = new LemmyProvider();
    const result = await provider.authenticate({
      code: encodeCallback({
        service: 'https://localhost',
        identifier: 'user',
        password: 'secret',
      }),
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });

  it('rejects literal IP addresses', async () => {
    const provider = new LemmyProvider();
    const result = await provider.authenticate({
      code: encodeCallback({
        service: 'https://10.0.0.1',
        identifier: 'user',
        password: 'secret',
      }),
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });

  it('rejects malformed base64/JSON', async () => {
    const provider = new LemmyProvider();
    const result = await provider.authenticate({
      code: 'not-base64!!!',
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });

  it('rejects missing required fields', async () => {
    const provider = new LemmyProvider();
    const result = await provider.authenticate({
      code: encodeCallback({ service: 'https://lemmy.world' } as any),
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid credentials');
  });
});

describe('LemmyProvider.checkValidity — cover picture types', () => {
  const check = (paths: string[]) =>
    new LemmyProvider().checkValidity(
      paths.length ? [paths.map((path) => ({ path }))] : []
    );

  it.each([
    'uploads/cover.png',
    'uploads/cover.jpg',
    'uploads/cover.jpeg',
    'uploads/cover.JPEG',
    'uploads/cover.gif',
    'uploads/cover.webp',
    'uploads/cover.avif',
    'https://cdn.example.com/cover.jpg?width=800&v=2',
  ])('accepts %s', async (path) => {
    await expect(check([path])).resolves.toBe(true);
  });

  it('rejects a non-image attachment', async () => {
    await expect(check(['uploads/clip.mp4'])).resolves.toBe(
      'You can set only one picture for a cover'
    );
  });

  it.each(['uploads/cover.bmp', 'uploads/cover.tiff'])(
    'rejects %s, which pict-rs cannot process',
    async (path) => {
      await expect(check([path])).resolves.toBe(
        'You can set only one picture for a cover'
      );
    }
  );

  it('rejects a path without an image extension', async () => {
    await expect(check(['uploads/cover'])).resolves.toBe(
      'You can set only one picture for a cover'
    );
  });

  it('accepts a post without media', async () => {
    await expect(check([])).resolves.toBe(true);
  });
});

describe('LemmyProvider multi-community writes', () => {
  class NonRetriableBadBodyError extends Error {
    override name = 'BadBodyError';
    constructor(
      _identifier: string,
      _json: string,
      _body: unknown,
      message = '',
      public status?: number
    ) {
      super(message);
    }
  }

  const integration = {
    customInstanceDetails: JSON.stringify({
      service: 'https://lemmy.world',
      identifier: 'user',
      password: 'secret',
    }),
  } as any;

  const installPorts = (safeFetch: any) => {
    setSocialFetchPorts({
      safeFetch,
      isSafePublicHttpsUrl: async () => true,
      getVpnDispatcher: () => undefined,
      ssrfSafeDispatcher: {},
      undiciFetch: vi.fn(),
      RefreshTokenError: class extends Error {},
      BadBodyError: NonRetriableBadBodyError,
      timer: vi.fn(async () => {}),
      sharp: vi.fn(),
      readOrFetch: vi.fn(),
    } as any);
  };

  const respond = (body: any, status = 200) => ({
    ok: status < 300,
    status,
    json: async () => body,
  });

  it('does not repost the first community when a later community fails', async () => {
    let posts = 0;
    const safeFetch = vi.fn(async (url: string) => {
      if (url.endsWith('/api/v3/user/login')) {
        return respond({ jwt: 'jwt' });
      }
      posts += 1;
      return posts === 1
        ? respond({ post_view: { post: { id: 11 } } })
        : respond({ error: 'community is down' }, 500);
    });
    installPorts(safeFetch);

    const error = await new LemmyProvider()
      .post(
        'p1',
        '',
        [
          {
            id: 'p1',
            message: 'hello',
            settings: {
              subreddit: [
                { value: { id: '1', title: 'one' } },
                { value: { id: '2', title: 'two' } },
              ],
            },
          } as any,
        ],
        integration
      )
      .catch((err) => err);

    expect(posts).toBe(2);
    expect(error).toBeInstanceOf(NonRetriableBadBodyError);
  });

  it('does not re-comment the first community when a later comment fails', async () => {
    let comments = 0;
    const safeFetch = vi.fn(async (url: string) => {
      if (url.endsWith('/api/v3/user/login')) {
        return respond({ jwt: 'jwt' });
      }
      comments += 1;
      return comments === 1
        ? respond({ comment_view: { comment: { id: 21 } } })
        : respond({ error: 'community is down' }, 500);
    });
    installPorts(safeFetch);

    const error = await new LemmyProvider()
      .comment(
        'c1',
        '11,12',
        undefined,
        '',
        [{ id: 'c1', message: 'reply', settings: {} } as any],
        integration
      )
      .catch((err) => err);

    expect(comments).toBe(2);
    expect(error).toBeInstanceOf(NonRetriableBadBodyError);
  });

  it('keeps a 429 on the first community retriable', async () => {
    const safeFetch = vi.fn(async (url: string) => {
      if (url.endsWith('/api/v3/user/login')) {
        return respond({ jwt: 'jwt' });
      }
      return respond({ error: 'rate limited' }, 429);
    });
    installPorts(safeFetch);

    const error = await new LemmyProvider()
      .post(
        'p1',
        '',
        [
          {
            id: 'p1',
            message: 'hello',
            settings: {
              subreddit: [{ value: { id: '1', title: 'one' } }],
            },
          } as any,
        ],
        integration
      )
      .catch((err) => err);

    expect(error).not.toBeInstanceOf(NonRetriableBadBodyError);
  });

  it('keeps a Lemmy 400 rate_limit_error on the first community retriable', async () => {
    let posts = 0;
    const safeFetch = vi.fn(async (url: string) => {
      if (url.endsWith('/api/v3/user/login')) {
        return respond({ jwt: 'jwt' });
      }
      posts += 1;
      return respond({ error: 'rate_limit_error' }, 400);
    });
    installPorts(safeFetch);

    const error = await new LemmyProvider()
      .post(
        'p1',
        '',
        [
          {
            id: 'p1',
            message: 'hello',
            settings: {
              subreddit: [{ value: { id: '1', title: 'one' } }],
            },
          } as any,
        ],
        integration
      )
      .catch((err) => err);

    expect(posts).toBe(1);
    expect(error.name).toBe('SocialRateLimitError');
  });
});

describe('LemmyProvider custom fields', () => {
  const parseValidation = (validation: string) => {
    const match = validation.match(/^\/(.*)\/([a-z]*)$/);
    if (!match) throw new Error(`Unparseable validation: ${validation}`);
    return new RegExp(match[1], match[2]);
  };

  it('accepts service URLs with top-level domains longer than six characters', async () => {
    const fields = await new LemmyProvider().customFields();
    const service = fields.find((field) => field.key === 'service')!;
    const regex = parseValidation(service.validation);

    expect(regex.test('https://lemmy.world')).toBe(true);
    expect(regex.test('https://lemmy.technology')).toBe(true);
    expect(regex.test('https://social.example.software')).toBe(true);
    expect(regex.test(`https://lemmy.${'a'.repeat(63)}`)).toBe(true);
    expect(regex.test(`https://lemmy.${'a'.repeat(64)}`)).toBe(false);
    expect(regex.test('not a url')).toBe(false);
  });
});

describe('LemmyProvider.post — cover thumbnail', () => {
  const integration = {
    customInstanceDetails: JSON.stringify({
      service: 'https://lemmy.world',
      identifier: 'user',
      password: 'secret',
    }),
  } as any;

  const respond = (body: any, status = 200) => ({
    ok: status < 300,
    status,
    json: async () => body,
  });

  const capturePostBody = () => {
    const bodies: any[] = [];
    setSocialFetchPorts({
      safeFetch: vi.fn(async (url: string, init?: any) => {
        if (url.endsWith('/api/v3/user/login')) {
          return respond({ jwt: 'jwt' });
        }
        bodies.push(JSON.parse(init.body));
        return respond({ post_view: { post: { id: 11 } } });
      }),
      isSafePublicHttpsUrl: async () => true,
      getVpnDispatcher: () => undefined,
      ssrfSafeDispatcher: {},
      undiciFetch: vi.fn(),
      RefreshTokenError: class extends Error {},
      BadBodyError: class extends Error {},
      timer: vi.fn(async () => {}),
      sharp: vi.fn(),
      readOrFetch: vi.fn(),
    } as any);
    return bodies;
  };

  const post = (media: MediaContent[]) =>
    new LemmyProvider().post(
      'p1',
      '',
      [
        {
          id: 'p1',
          message: 'hello',
          settings: {
            subreddit: [{ value: { id: '1', title: 'one' } }],
          },
          media,
        } as any,
      ],
      integration
    );

  it('sends the public URL of a stored upload as the thumbnail', async () => {
    const bodies = capturePostBody();

    await post([
      {
        type: 'image',
        path: '/uploads/abc.png',
        url: 'https://app.example.com/uploads/abc.png',
      },
    ]);

    expect(bodies[0].custom_thumbnail).toBe(
      'https://app.example.com/uploads/abc.png'
    );
    expect(bodies[0].custom_thumbnail).not.toBe('/uploads/abc.png');
  });

  it('sends a remote media URL as the thumbnail', async () => {
    const bodies = capturePostBody();

    await post([
      { type: 'image', path: 'https://cdn.example.com/cover.jpg' },
    ]);

    expect(bodies[0].custom_thumbnail).toBe(
      'https://cdn.example.com/cover.jpg'
    );
  });

  it('omits the thumbnail when only a relative storage path is available', async () => {
    const bodies = capturePostBody();

    await post([{ type: 'image', path: '/uploads/abc.png' }]);

    expect(bodies[0]).not.toHaveProperty('custom_thumbnail');
  });

  it('omits the thumbnail when no media is attached', async () => {
    const bodies = capturePostBody();

    await post([]);

    expect(bodies[0]).not.toHaveProperty('custom_thumbnail');
  });
});
describe('LemmyProvider.comment — thread replies', () => {
  class NonRetriableBadBodyError extends Error {
    override name = 'BadBodyError';
    constructor(
      _identifier: string,
      _json: string,
      _body: unknown,
      message = '',
      public status?: number
    ) {
      super(message);
    }
  }

  const integration = {
    customInstanceDetails: JSON.stringify({
      service: 'https://lemmy.world',
      identifier: 'user',
      password: 'secret',
    }),
  } as any;

  const details = [{ id: 'c1', message: 'reply', settings: {} }] as any;

  const respond = (body: any, status = 200) => ({
    ok: status < 300,
    status,
    json: async () => body,
  });

  const captureBodies = (responses?: any[]) => {
    const bodies: any[] = [];
    const safeFetch = vi.fn(async (url: string, init?: any) => {
      if (url.endsWith('/api/v3/user/login')) {
        return respond({ jwt: 'jwt' });
      }
      bodies.push(JSON.parse(init.body));
      return (
        responses?.[bodies.length - 1] ??
        respond({ comment_view: { comment: { id: bodies.length } } })
      );
    });
    setSocialFetchPorts({
      safeFetch,
      isSafePublicHttpsUrl: async () => true,
      getVpnDispatcher: () => undefined,
      ssrfSafeDispatcher: {},
      undiciFetch: vi.fn(),
      RefreshTokenError: class extends Error {},
      BadBodyError: NonRetriableBadBodyError,
      timer: vi.fn(async () => {}),
      sharp: vi.fn(),
      readOrFetch: vi.fn(),
    } as any);
    return bodies;
  };

  const comment = (postId: string, lastCommentId?: string) =>
    new LemmyProvider().comment(
      'c1',
      postId,
      lastCommentId,
      '',
      details,
      integration
    );

  it('replies to the previous comment', async () => {
    const bodies = captureBodies();

    await comment('11', '21');

    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ post_id: 11, parent_id: 21 });
  });

  it('leaves the first follow-up as a top-level comment', async () => {
    const bodies = captureBodies();

    await comment('11');

    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ post_id: 11 });
    expect(bodies[0]).not.toHaveProperty('parent_id');
  });

  it('pairs each community with its previous comment', async () => {
    const bodies = captureBodies();

    await comment('11,12', '21,22');

    expect(bodies).toEqual([
      { post_id: 11, parent_id: 21, content: 'reply' },
      { post_id: 12, parent_id: 22, content: 'reply' },
    ]);
  });

  it('falls back to top-level comments when the ids do not line up', async () => {
    const bodies = captureBodies();

    await comment('11,12', '21');

    expect(bodies).toEqual([
      { post_id: 11, content: 'reply' },
      { post_id: 12, content: 'reply' },
    ]);
  });

  it('fences a later reply when the first reply lands', async () => {
    const bodies = captureBodies([
      respond({ comment_view: { comment: { id: 21 } } }),
      respond({ error: 'community is down' }, 500),
    ]);

    const error = await comment('11,12', '21,22').catch((err) => err);

    // Both replies were attempted with their paired parent; the second failure
    // is non-retriable so the first reply is never reposted.
    expect(bodies).toEqual([
      { post_id: 11, parent_id: 21, content: 'reply' },
      { post_id: 12, parent_id: 22, content: 'reply' },
    ]);
    expect(error).toBeInstanceOf(NonRetriableBadBodyError);
    expect(error.message).toContain('Lemmy rejected the comment');
  });
});
