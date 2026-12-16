import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Partially mock the kernel so `safeFetch` is a spy while SocialAbstract / the
// BadBody Proxy / setSocialFetchPorts (all needed to construct + throw) stay real.
vi.mock('@postmill-ai/provider-kernel', async (orig) => {
  const actual: any = await orig();
  return { ...actual, safeFetch: vi.fn() };
});

// The adapter imports the polling delay directly from helpers; make it immediate
// in tests so bounded loops do not wait for real 30s sleeps.
vi.mock('@postmill-ai/helpers/utils/timer', () => ({
  timer: async () => undefined,
}));

import { safeFetch, setSocialFetchPorts } from '@postmill-ai/provider-kernel';
import { PinterestProvider } from './social.adapter';

// The `BadBody` kernel Proxy constructs `new _ports.BadBodyError(...args)`, where
// args = (provider, body, raw, reason). Capture `reason` as the Error message so
// the test can assert the guard fired with the right status.
class TestBadBody extends Error {
  constructor(
    public provider: string,
    public body: string,
    public raw: unknown,
    public reason: string,
  ) {
    super(reason);
  }
}

const UPLOAD_URL = 'https://s3.example.com/presigned';
const postDetails = [
  {
    id: 'p1',
    message: 'hi',
    settings: {},
    media: [{ path: 'https://cdn.example.com/video.mp4' }],
  },
] as any;

describe('PinterestProvider.post — presigned upload failure (0.1)', () => {
  let provider: PinterestProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    setSocialFetchPorts({
      getVpnDispatcher: () => undefined,
      ssrfSafeDispatcher: undefined,
      isSafePublicHttpsUrl: async () => true,
      undiciFetch: (async () => new Response()) as any,
      RefreshTokenError: class extends Error {},
      BadBodyError: TestBadBody,
      timer: (async () => undefined) as any,
      sharp: (() => ({ metadata: async () => ({ width: 100, height: 100 }) })) as any,
      readOrFetch: (async () => Buffer.from('x')) as any,
      safeFetch: (async () => new Response()) as any,
    } as any);

    provider = new PinterestProvider();
    // this.fetch → the media-creation call returns the presigned target.
    vi.spyOn(provider as any, 'fetch').mockResolvedValue({
      json: async () => ({
        upload_url: UPLOAD_URL,
        media_id: 'media-1',
        upload_parameters: { key: 'k' },
      }),
    });
  });

  it('throws BadBody on a non-2xx presigned upload instead of entering the poll loop', async () => {
    (safeFetch as any).mockImplementation(async (url: string) => {
      if (url === UPLOAD_URL) {
        // S3 rejects the (expired/oversized) presigned policy. safeFetch returns
        // non-2xx WITHOUT throwing — the guard must catch it and fail fast.
        return { ok: false, status: 403 };
      }
      // the source-media download leg (no stream body → readBoundedBlob falls back)
      return {
        ok: true,
        status: 200,
        body: null,
        headers: { get: () => 'video/mp4' },
        blob: async () => new Blob([new Uint8Array([1, 2, 3])]),
      };
    });

    const err = await provider.post('id', 'token', postDetails).then(
      () => null,
      (e) => e,
    );

    expect(err).toBeInstanceOf(TestBadBody);
    expect((err as TestBadBody).reason).toBe('Media upload failed (status 403)');

    // The media-creation call fired once; the poll loop (a SECOND this.fetch to
    // /v5/media/<id>) was never reached because we failed fast.
    expect((provider as any).fetch).toHaveBeenCalledTimes(1);
  });

  // 2.4: the streaming cap must abort mid-stream — a chunked body crossing the
  // limit is cancelled, not buffered to completion and measured afterwards.
  it('readBoundedBlob aborts a chunked body that crosses the byte cap', async () => {
    const chunks = [new Uint8Array(8), new Uint8Array(8)];
    let reads = 0;
    const cancel = vi.fn().mockResolvedValue(undefined);
    const response = {
      body: {
        getReader: () => ({
          read: async () =>
            reads < chunks.length
              ? { done: false, value: chunks[reads++] }
              : { done: true, value: undefined },
          cancel,
          releaseLock: vi.fn(),
        }),
      },
      headers: { get: () => 'video/mp4' },
    } as unknown as Response;

    const err = await (provider as any)
      .readBoundedBlob(response, 10)
      .then(
        () => null,
        (e: unknown) => e,
      );

    expect(err).toBeInstanceOf(TestBadBody);
    expect((err as TestBadBody).reason).toMatch(/exceeds the .*upload cap/);
    // Aborted at the crossing chunk — the stream was cancelled, not drained.
    expect(cancel).toHaveBeenCalled();
    expect(reads).toBe(2);
  });

  it('readBoundedBlob passes a body under the cap through intact', async () => {
    const payload = new Uint8Array([1, 2, 3, 4]);
    let read = false;
    const response = {
      body: {
        getReader: () => ({
          read: async () =>
            read
              ? { done: true, value: undefined }
              : ((read = true), { done: false, value: payload }),
          cancel: vi.fn(),
          releaseLock: vi.fn(),
        }),
      },
      headers: { get: () => 'video/mp4' },
    } as unknown as Response;

    const blob: Blob = await (provider as any).readBoundedBlob(response, 10);
    expect(blob.size).toBe(4);
    expect(blob.type).toBe('video/mp4');
  });
});

describe('PinterestProvider.post — video status polling (POLL-05)', () => {
  let provider: PinterestProvider;
  const makeFetch =
    (statusSequence: string[], pinId = 'pin-1') =>
    async (url: string) => {
      if (url === 'https://api.pinterest.com/v5/media') {
        return {
          json: async () => ({
            upload_url: UPLOAD_URL,
            media_id: 'media-1',
            upload_parameters: { key: 'k' },
          }),
        };
      }
      if (url.startsWith('https://api.pinterest.com/v5/media/')) {
        const status = statusSequence.shift() ?? 'processing';
        return { json: async () => ({ status }) };
      }
      if (url === 'https://api.pinterest.com/v5/pins') {
        return { json: async () => ({ id: pinId }) };
      }
      return { json: async () => ({}) };
    };

  beforeEach(() => {
    vi.clearAllMocks();
    setSocialFetchPorts({
      getVpnDispatcher: () => undefined,
      ssrfSafeDispatcher: undefined,
      isSafePublicHttpsUrl: async () => true,
      undiciFetch: (async () => new Response()) as any,
      RefreshTokenError: class extends Error {},
      BadBodyError: TestBadBody,
      timer: (async () => undefined) as any,
      sharp: (() => ({ metadata: async () => ({ width: 100, height: 100 }) })) as any,
      readOrFetch: (async () => Buffer.from('x')) as any,
      safeFetch: (async () =>
        ({
          ok: true,
          status: 200,
          body: null,
          headers: { get: () => 'video/mp4' },
          blob: async () => new Blob([new Uint8Array([1, 2, 3])]),
        }) as any),
    } as any);

    provider = new PinterestProvider();
    // The module-level vi.mock turns the imported safeFetch into a mock fn.
    // Reset it here so each polling test starts with a working download+upload leg.
    (safeFetch as any).mockImplementation(async (url: string) => {
      if (url === UPLOAD_URL) {
        return { ok: true, status: 200 };
      }
      return {
        ok: true,
        status: 200,
        body: null,
        headers: { get: () => 'video/mp4' },
        blob: async () => new Blob([new Uint8Array([1, 2, 3])]),
      };
    });
  });

  it('succeeds when the video reaches succeeded after a few processing polls', async () => {
    vi.spyOn(provider as any, 'fetch').mockImplementation(
      makeFetch(['processing', 'processing', 'succeeded']) as any,
    );

    const result = await provider.post('id', 'token', postDetails);

    expect(result).toEqual([
      {
        id: 'p1',
        postId: 'pin-1',
        releaseURL: 'https://www.pinterest.com/pin/pin-1',
        status: 'success',
      },
    ]);
  });

  it('throws a terminal BadBody when Pinterest reports failed', async () => {
    vi.spyOn(provider as any, 'fetch').mockImplementation(makeFetch(['failed']) as any);

    const err = await provider.post('id', 'token', postDetails).then(
      () => null,
      (e) => e,
    );

    expect(err).toBeInstanceOf(TestBadBody);
    expect((err as TestBadBody).reason).toBe(
      'The file is corrupted and cannot be uploaded',
    );
  });

  it('stops after maxAttempts and rejects with a timeout error', async () => {
    // 21 non-terminal responses — one more than the 20-attempt cap.
    vi.spyOn(provider as any, 'fetch').mockImplementation(
      makeFetch(new Array(21).fill('processing')) as any,
    );

    const err = await provider.post('id', 'token', postDetails).then(
      () => null,
      (e) => e,
    );

    expect(err).toBeInstanceOf(TestBadBody);
    expect((err as TestBadBody).reason).toMatch(
      /Pinterest video processing timed out \(status: processing, attempts: 20\)/,
    );
  });

  it('stops immediately on an unexpected status and rejects', async () => {
    vi.spyOn(provider as any, 'fetch').mockImplementation(
      makeFetch(['weird_status']) as any,
    );

    const err = await provider.post('id', 'token', postDetails).then(
      () => null,
      (e) => e,
    );

    expect(err).toBeInstanceOf(TestBadBody);
    expect((err as TestBadBody).reason).toBe(
      'Unexpected Pinterest media status: weird_status',
    );
  });
});

describe('PinterestProvider.post — video source selection (KAN-1225)', () => {
  let provider: PinterestProvider;
  const COVER = 'https://cdn.example.com/cover.jpg';
  const VIDEO = 'https://cdn.example.com/movie.mp4';

  const makeFetch = async (url: string) => {
    if (url === 'https://api.pinterest.com/v5/media') {
      return {
        json: async () => ({
          upload_url: UPLOAD_URL,
          media_id: 'media-1',
          upload_parameters: { key: 'k' },
        }),
      };
    }
    if (url.startsWith('https://api.pinterest.com/v5/media/')) {
      return { json: async () => ({ status: 'succeeded' }) };
    }
    if (url === 'https://api.pinterest.com/v5/pins') {
      return { json: async () => ({ id: 'pin-1' }) };
    }
    return { json: async () => ({}) };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    setSocialFetchPorts({
      getVpnDispatcher: () => undefined,
      ssrfSafeDispatcher: undefined,
      isSafePublicHttpsUrl: async () => true,
      undiciFetch: (async () => new Response()) as any,
      RefreshTokenError: class extends Error {},
      BadBodyError: TestBadBody,
      timer: (async () => undefined) as any,
      sharp: (() => ({ metadata: async () => ({ width: 100, height: 100 }) })) as any,
      readOrFetch: (async () => Buffer.from('x')) as any,
      safeFetch: (async () => new Response()) as any,
    } as any);

    provider = new PinterestProvider();
    vi.spyOn(provider as any, 'fetch').mockImplementation(makeFetch as any);
  });

  it.each([
    ['cover attached first', [{ path: COVER }, { path: VIDEO }]],
    ['video attached first', [{ path: VIDEO }, { path: COVER }]],
  ])(
    'downloads the MP4 and uses the image only as the cover (%s)',
    async (_label, media) => {
      const downloads: string[] = [];
      (safeFetch as any).mockImplementation(async (url: string) => {
        if (url === UPLOAD_URL) {
          return { ok: true, status: 200 };
        }
        downloads.push(url);
        return {
          ok: true,
          status: 200,
          body: null,
          headers: { get: () => 'video/mp4' },
          blob: async () => new Blob([new Uint8Array([1, 2, 3])]),
        };
      });

      await provider.post('id', 'token', [
        { id: 'p1', message: 'hi', settings: {}, media },
      ] as any);

      // The registered video bytes must come from the MP4 attachment, never the cover.
      expect(downloads).toEqual([VIDEO]);

      const pinCall = (provider as any).fetch.mock.calls.find(
        (call: any[]) => call[0] === 'https://api.pinterest.com/v5/pins',
      );
      const pinBody = JSON.parse(pinCall[1].body);
      expect(pinBody.media_source).toEqual({
        source_type: 'video_id',
        media_id: 'media-1',
        cover_image_url: COVER,
      });
    },
  );
});

describe('PinterestProvider.checkValidity — media classification (KAN-1455)', () => {
  let provider: PinterestProvider;
  let sharpSpy: any;

  const media = (...paths: string[]) => [paths.map((path) => ({ path }))];

  beforeEach(() => {
    vi.clearAllMocks();
    sharpSpy = vi.fn(() => ({
      metadata: async () => ({ width: 100, height: 100 }),
    }));
    setSocialFetchPorts({
      getVpnDispatcher: () => undefined,
      ssrfSafeDispatcher: undefined,
      isSafePublicHttpsUrl: async () => true,
      undiciFetch: (async () => new Response()) as any,
      RefreshTokenError: class extends Error {},
      BadBodyError: TestBadBody,
      timer: (async () => undefined) as any,
      sharp: sharpSpy as any,
      readOrFetch: (async () => Buffer.from('x')) as any,
      safeFetch: (async () => new Response()) as any,
    } as any);
    provider = new PinterestProvider();
  });

  it.each([
    ['lower-case', 'https://cdn.example.com/movie.mp4'],
    ['upper-case', 'https://cdn.example.com/MOVIE.MP4'],
  ])('accepts a %s MP4 with one cover in either order', async (_label, video) => {
    const cover = 'https://cdn.example.com/cover.jpg';

    await expect(provider.checkValidity(media(video, cover))).resolves.toBe(
      true,
    );
    await expect(provider.checkValidity(media(cover, video))).resolves.toBe(
      true,
    );
    // The video is never handed to sharp for image dimensions.
    expect(sharpSpy).not.toHaveBeenCalled();
  });

  it('classifies by extension, not by "mp4" appearing in the filename', async () => {
    const result = await provider.checkValidity(
      media(
        'https://cdn.example.com/mp4-thumbnail.jpg',
        'https://cdn.example.com/cover.jpg',
      ),
    );

    expect(result).toBe(true);
    expect(sharpSpy).toHaveBeenCalledTimes(2);
  });

  it('rejects two videos', async () => {
    const result = await provider.checkValidity(
      media('https://cdn.example.com/a.mp4', 'https://cdn.example.com/b.mp4'),
    );

    expect(result).toBe(
      'If posting a video you have to also include a cover image as second media',
    );
  });

  it('rejects a video with more than one image', async () => {
    const result = await provider.checkValidity(
      media(
        'https://cdn.example.com/a.mp4',
        'https://cdn.example.com/cover.jpg',
        'https://cdn.example.com/extra.jpg',
      ),
    );

    expect(result).toBe(
      'If posting a video you can only have two media items',
    );
  });

  it('rejects a video without a cover', async () => {
    const result = await provider.checkValidity(
      media('https://cdn.example.com/a.mp4'),
    );

    expect(result).toBe(
      'If posting a video you have to also include a cover image as second media',
    );
  });
});

describe('PinterestProvider — PINTEREST_API_BASE sandbox override', () => {
  let provider: PinterestProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    provider = new PinterestProvider();
    vi.spyOn(provider as any, 'fetch').mockResolvedValue({
      json: async () => ({}),
    });
  });

  // Two tests below stub PINTEREST_API_BASE. Restore it after every test so a
  // later spec in this file does not silently run against the sandbox base URL.
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('defaults data endpoints to the production API', async () => {
    await provider.boards('token');
    expect((provider as any).fetch).toHaveBeenCalledWith(
      'https://api.pinterest.com/v5/boards?page_size=250',
      expect.anything(),
    );
  });

  it('points data endpoints at PINTEREST_API_BASE when set (Trial sandbox)', async () => {
    vi.stubEnv('PINTEREST_API_BASE', 'https://api-sandbox.pinterest.com');
    await provider.boards('token');
    expect((provider as any).fetch).toHaveBeenCalledWith(
      'https://api-sandbox.pinterest.com/v5/boards?page_size=250',
      expect.anything(),
    );
  });

  it('keeps OAuth + identity on production even with the override set', async () => {
    vi.stubEnv('PINTEREST_API_BASE', 'https://api-sandbox.pinterest.com');
    (provider as any).fetch.mockResolvedValue({
      json: async () => ({
        access_token: 'a',
        refresh_token: 'r',
        expires_in: 1,
        scope:
          'boards:read,boards:write,pins:read,pins:write,user_accounts:read',
      }),
    });

    await provider.authenticate(
      { code: 'c', codeVerifier: 'v', refresh: '' },
      { client_id: 'id', client_secret: 'secret' } as any,
    );

    // Sandbox and production tokens are separate planes (neither crosses
    // over) — the token exchange AND the identity lookup must stay on
    // production or connect breaks under the override.
    const urls = (provider as any).fetch.mock.calls.map((c: any[]) => c[0]);
    expect(urls[0]).toBe('https://api.pinterest.com/v5/oauth/token');
    expect(urls[1]).toBe('https://api.pinterest.com/v5/user_account');
  });
});

describe('PinterestProvider — env isolation after sandbox override (KAN-1474)', () => {
  it('does not leak PINTEREST_API_BASE into later specs', async () => {
    const provider = new PinterestProvider();
    vi.spyOn(provider as any, 'fetch').mockResolvedValue({
      json: async () => ({}),
    });

    await provider.boards('token');

    expect((provider as any).fetch).toHaveBeenCalledWith(
      'https://api.pinterest.com/v5/boards?page_size=250',
      expect.anything(),
    );
  });
});

describe('PinterestProvider — account display name', () => {
  let provider: PinterestProvider;

  beforeEach(() => {
    provider = new PinterestProvider();
  });

  for (const flow of ['authenticate', 'refreshToken'] as const) {
    describe(flow, () => {
      it.each([
        {
          label: 'prefers the business name',
          account: { business_name: '  Solstice Supply Co.  ', username: 'solsticesupply' },
          expected: 'Solstice Supply Co.',
        },
        {
          label: 'falls back to the username when the business name is absent',
          account: { username: 'solsticesupply' },
          expected: 'solsticesupply',
        },
        {
          label: 'falls back to the username when the business name is blank',
          account: { business_name: '   ', username: 'solsticesupply' },
          expected: 'solsticesupply',
        },
        {
          label: 'does not use a generated-looking username when a business name exists',
          account: { business_name: 'Solstice Supply Co.', username: '123456789012345' },
          expected: 'Solstice Supply Co.',
        },
      ])('$label', async ({ account, expected }) => {
        const fetchMock = vi.spyOn(provider as any, 'fetch').mockImplementation(
          async (url: unknown) => ({
            json: async () =>
              url === 'https://api.pinterest.com/v5/oauth/token'
                ? {
                    access_token: 'access',
                    refresh_token: 'refresh',
                    expires_in: 3600,
                    scope: provider.scopes.join(','),
                  }
                : {
                    id: 'pinterest-id',
                    profile_image: 'https://example.com/pinterest.png',
                    ...account,
                  },
          }),
        );

        const result =
          flow === 'authenticate'
            ? await provider.authenticate(
                { code: 'code', codeVerifier: 'verifier', refresh: '' },
                { client_id: 'id', client_secret: 'secret' } as any,
              )
            : await provider.refreshToken(
                'old-refresh',
                { client_id: 'id', client_secret: 'secret' } as any,
              );

        expect(result.name).toBe(expected);
        expect(result.username).toBe(account.username);
        expect(result.picture).toBe('https://example.com/pinterest.png');
        expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
          'https://api.pinterest.com/v5/oauth/token',
          'https://api.pinterest.com/v5/user_account',
        ]);
      });
    });
  }
});

describe('PinterestProvider.boards pagination', () => {
  const jsonResponse = (body: any) =>
    ({
      json: async () => body,
    } as any);

  it('follows bookmark until every board is returned', async () => {
    const provider = new PinterestProvider();
    const fetchSpy = vi
      .spyOn(provider as any, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse({
          items: [{ id: 'b1', name: 'One' }],
          bookmark: 'next-1',
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          items: [{ id: 'b2', name: 'Two' }],
          bookmark: 'next-2',
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          items: [{ id: 'b3', name: 'Three' }],
          bookmark: null,
        })
      );

    const boards = await provider.boards('access-token');

    expect(boards).toEqual([
      { id: 'b1', name: 'One' },
      { id: 'b2', name: 'Two' },
      { id: 'b3', name: 'Three' },
    ]);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(fetchSpy.mock.calls[0][0]).toMatch(
      /\/v5\/boards\?page_size=250$/
    );
    expect(fetchSpy.mock.calls[1][0]).toContain('bookmark=next-1');
    expect(fetchSpy.mock.calls[2][0]).toContain('bookmark=next-2');
  });

  it('stops when Pinterest repeats a bookmark', async () => {
    const provider = new PinterestProvider();
    const fetchSpy = vi.spyOn(provider as any, 'fetch').mockResolvedValue(
      jsonResponse({
        items: [{ id: 'b1', name: 'One' }],
        bookmark: 'same-bookmark',
      })
    );

    const boards = await provider.boards('access-token');

    expect(boards).toEqual([{ id: 'b1', name: 'One' }]);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('caps pagination at 100 pages when the provider keeps issuing fresh bookmarks', async () => {
    let call = 0;
    const provider = new PinterestProvider();
    const fetchSpy = vi
      .spyOn(provider as any, 'fetch')
      .mockImplementation(async () => {
        call += 1;
        return jsonResponse({
          items: [{ id: `b${call}`, name: `Board ${call}` }],
          bookmark: `next-${call}`,
        });
      });

    const boards = await provider.boards('access-token');

    expect(fetchSpy).toHaveBeenCalledTimes(100);
    expect(boards).toHaveLength(100);
  });
});
