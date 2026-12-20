import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import Postmill, { PostmillApiError } from './index';
import type { CreatePostDto } from './types';

describe('Postmill SDK', () => {
  it('exports a configurable Postmill client', () => {
    const client = new Postmill('test-api-key');
    expect(client).toBeInstanceOf(Postmill);
    expect(typeof client.post).toBe('function');
    expect(typeof client.postList).toBe('function');
    expect(typeof client.upload).toBe('function');
    expect(typeof client.integrations).toBe('function');
    expect(typeof client.deletePost).toBe('function');
    expect(typeof client.uploadFromUrl).toBe('function');
    expect(typeof client.generateVideoAndWait).toBe('function');
  });

  it('allows overriding the API base path', () => {
    const client = new Postmill('test-api-key', 'https://custom.example.com');
    expect(client).toBeInstanceOf(Postmill);
  });

  it('exports PostmillApiError for non-2xx responses', () => {
    const error = new PostmillApiError(
      { status: 500, statusText: 'Internal Server Error', url: 'https://api.example.com' },
      { message: 'boom' }
    );

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('PostmillApiError');
    expect(error.status).toBe(500);
    expect(error.statusText).toBe('Internal Server Error');
    expect(error.body).toEqual({ message: 'boom' });
    expect(error.message).toContain('HTTP 500 Internal Server Error');
    expect(error.message).toContain('boom');
  });
});

describe('Postmill SDK HTTP calls', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function mockResponse(
    body: unknown,
    init: { status?: number; statusText?: string } = {}
  ): Response {
    const status = init.status ?? 200;
    const text =
      body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);

    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: init.statusText ?? '',
      json: vi.fn().mockResolvedValue(body),
      text: vi.fn().mockResolvedValue(text),
    } as unknown as Response;
  }

  function mockJsonResponse(body: unknown) {
    fetchMock.mockResolvedValueOnce(mockResponse(body));
  }

  it('posts with the correct URL, method, headers and body', async () => {
    mockJsonResponse({ success: true });

    const client = new Postmill('pm_live_123');
    await client.post({
      type: 'schedule',
      date: '2026-01-01T12:00:00.000Z',
      shortLink: false,
      tags: [],
      posts: [],
    });

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.postmill.ai/public/v1/posts');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toMatchObject({
      Authorization: 'pm_live_123',
      'Content-Type': 'application/json',
    });
    expect(JSON.parse(init?.body as string)).toMatchObject({ type: 'schedule' });
  });

  it('posts an undated draft', async () => {
    mockJsonResponse({ success: true });

    const client = new Postmill('pm_live_123');
    await client.post({
      type: 'draft',
      shortLink: false,
      tags: [],
      posts: [{ value: [{ content: 'Draft without a date', image: [] }] }],
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.postmill.ai/public/v1/posts');
    expect(JSON.parse(init?.body as string)).toEqual({
      type: 'draft',
      shortLink: false,
      tags: [],
      posts: [{ value: [{ content: 'Draft without a date', image: [] }] }],
    });
  });

  it('requires a date for every non-draft request type', () => {
    // @ts-expect-error schedule requests require a date
    const schedule: CreatePostDto = {
      type: 'schedule',
      shortLink: false,
      tags: [],
      posts: [],
    };
    // @ts-expect-error immediate posts require a date
    const now: CreatePostDto = {
      type: 'now',
      shortLink: false,
      tags: [],
      posts: [],
    };
    // @ts-expect-error updates require a date
    const update: CreatePostDto = {
      type: 'update',
      shortLink: false,
      tags: [],
      posts: [],
    };

    expect([schedule.type, now.type, update.type]).toEqual([
      'schedule',
      'now',
      'update',
    ]);
  });

  it('lists posts with query string, always paged as { posts, cursor, nextCursor }', async () => {
    mockJsonResponse({ posts: [], cursor: null, nextCursor: null });

    const client = new Postmill('pm_live_123');
    const result = await client.postList({
      startDate: '2026-01-01T00:00:00.000Z',
      endDate: '2026-01-31T23:59:59.000Z',
    });

    const [url] = fetchMock.mock.calls[0];
    expect(url).toMatch(/\/public\/v1\/posts\?/);
    expect(url).toContain('startDate=');
    expect(url).toContain('endDate=');
    expect(result.posts).toEqual([]);
    expect(result.cursor).toBeNull();
    expect(result.nextCursor).toBeNull();
  });

  it('sends both the legacy numeric cursor and the additive nextCursor', async () => {
    mockJsonResponse({ posts: [], cursor: 200, nextCursor: null });

    const client = new Postmill('pm_live_123');
    const result = await client.postList({
      startDate: '2026-01-01T00:00:00.000Z',
      endDate: '2026-01-31T23:59:59.000Z',
      cursor: 100,
      nextCursor: 'opaque-token',
    });

    const [url] = fetchMock.mock.calls[0];
    expect(url).toContain('cursor=100');
    expect(url).toContain('nextCursor=opaque-token');
    expect(result.cursor).toBe(200);
    expect(result.nextCursor).toBeNull();
  });

  it('resolves undefined for a 2xx response with an empty body', async () => {
    fetchMock.mockResolvedValueOnce(mockResponse(undefined, { status: 204 }));

    const client = new Postmill('pm_live_123');

    await expect(client.deleteChannel('int-1')).resolves.toBeUndefined();
  });

  it('uploads a file as multipart form data', async () => {
    mockJsonResponse({ path: 'https://cdn.example.com/file.png' });

    const client = new Postmill('pm_live_123');
    const result = await client.upload(new Uint8Array([1, 2, 3]), 'png');

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.postmill.ai/public/v1/upload');
    expect(init?.method).toBe('POST');
    expect(init?.body).toBeInstanceOf(FormData);
    expect(init?.headers).toEqual({ Authorization: 'pm_live_123' });
    expect(result).toEqual({ path: 'https://cdn.example.com/file.png' });
  });

  it('uploads from a URL', async () => {
    mockJsonResponse({ path: 'https://cdn.example.com/file.png' });

    const client = new Postmill('pm_live_123');
    await client.uploadFromUrl('https://example.com/image.png');

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.postmill.ai/public/v1/upload-from-url');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(init?.body as string)).toEqual({
      url: 'https://example.com/image.png',
    });
  });

  it('lists integrations without any query params', async () => {
    mockJsonResponse([]);

    const client = new Postmill('pm_live_123');
    await client.integrations();

    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.postmill.ai/public/v1/integrations');
  });

  it('reports the server connection state from isConnected', async () => {
    mockJsonResponse({ connected: false });

    const client = new Postmill('pm_live_123');
    const result = await client.isConnected();

    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.postmill.ai/public/v1/is-connected');
    expect(result).toEqual({ connected: false });
  });

  it('connects a channel with refresh and version query params', async () => {
    mockJsonResponse({ url: 'https://provider.example.com/oauth' });

    const client = new Postmill('pm_live_123');
    await client.connectChannel('provider-x', { refresh: 'old-id', version: 'v2' });

    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe(
      'https://api.postmill.ai/public/v1/social/provider-x?refresh=old-id&version=v2'
    );
  });

  it('connects a channel addressed by a version-qualified id', async () => {
    mockJsonResponse({ url: 'https://provider.example.com/oauth' });

    const client = new Postmill('pm_live_123');
    await client.connectChannel('provider-x@v2');

    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.postmill.ai/public/v1/social/provider-x@v2');
  });

  it('refuses an unversioned connectChannel before hitting the network', async () => {
    const client = new Postmill('pm_live_123');
    await expect(client.connectChannel('provider-x')).rejects.toThrow(
      /explicit provider version/
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('starts a video generation job', async () => {
    mockJsonResponse({
      id: 'job-1',
      status: 'pending',
      artifactUrl: null,
      provider: null,
      error: null,
    });

    const client = new Postmill('pm_live_123');
    const result = await client.generateVideo({
      type: 'text-to-video',
      output: 'vertical',
    });

    expect(result.id).toBe('job-1');
    expect(result.status).toBe('pending');
    expect(result.artifactUrl).toBeNull();
  });

  it('polls generateVideoAndWait until completed', async () => {
    mockJsonResponse({
      id: 'job-1',
      status: 'pending',
      artifactUrl: null,
      provider: null,
      error: null,
    });
    mockJsonResponse({
      id: 'job-1',
      status: 'completed',
      artifactUrl: 'https://cdn.example.com/video.mp4',
      provider: 'mock-provider',
      error: null,
    });

    const client = new Postmill('pm_live_123');
    const result = await client.generateVideoAndWait(
      { type: 'text-to-video', output: 'vertical' },
      { pollIntervalMs: 10, timeoutMs: 1000 }
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [pollUrl] = fetchMock.mock.calls[1];
    expect(pollUrl).toBe('https://api.postmill.ai/public/v1/generate-video/job-1');
    expect(result.status).toBe('completed');
    expect(result.artifactUrl).toBe('https://cdn.example.com/video.mp4');
  });

  it('keeps polling generateVideoAndWait through non-terminal states', async () => {
    mockJsonResponse({
      id: 'job-1',
      status: 'pending',
      artifactUrl: null,
      provider: null,
      error: null,
    });
    mockJsonResponse({
      id: 'job-1',
      status: 'pending',
      artifactUrl: null,
      provider: 'mock-provider',
      error: null,
    });
    mockJsonResponse({
      id: 'job-1',
      status: 'completed',
      artifactUrl: 'https://cdn.example.com/video.mp4',
      provider: 'mock-provider',
      error: null,
    });

    const client = new Postmill('pm_live_123');
    const result = await client.generateVideoAndWait(
      { type: 'text-to-video', output: 'vertical' },
      { pollIntervalMs: 10, timeoutMs: 1000 }
    );

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(result.status).toBe('completed');
  });

  it('stops polling generateVideoAndWait on failure', async () => {
    mockJsonResponse({
      id: 'job-1',
      status: 'pending',
      artifactUrl: null,
      provider: null,
      error: null,
    });
    mockJsonResponse({
      id: 'job-1',
      status: 'failed',
      artifactUrl: null,
      provider: 'mock-provider',
      error: 'provider error',
    });

    const client = new Postmill('pm_live_123');
    const result = await client.generateVideoAndWait(
      { type: 'text-to-video', output: 'vertical' },
      { pollIntervalMs: 10, timeoutMs: 1000 }
    );

    expect(result.status).toBe('failed');
    expect(result.error).toBe('provider error');
  });

  it('returns immediately from generateVideoAndWait on a synchronous completion (id: null)', async () => {
    mockJsonResponse({
      id: null,
      status: 'completed',
      artifactUrl: 'https://cdn.example.com/video.mp4',
      provider: null,
      error: null,
    });

    const client = new Postmill('pm_live_123');
    const result = await client.generateVideoAndWait(
      { type: 'text-to-video', output: 'vertical' },
      { pollIntervalMs: 10, timeoutMs: 1000 }
    );

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(result.status).toBe('completed');
    expect(result.artifactUrl).toBe('https://cdn.example.com/video.mp4');
  });

  it('deletes a post by ID', async () => {
    fetchMock.mockResolvedValueOnce({ ok: true } as unknown as Response);

    const client = new Postmill('pm_live_123');
    await client.deletePost('post-1');

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.postmill.ai/public/v1/posts/post-1');
    expect(init?.method).toBe('DELETE');
  });
});

describe('Postmill SDK non-2xx responses', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function mockErrorResponse(status: number, body: unknown, statusText = '') {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status,
      statusText,
      json: vi.fn().mockResolvedValue(body),
      text: vi.fn().mockResolvedValue(text),
    } as unknown as Response);
  }

  it('rejects a failed create with the HTTP status and API error body', async () => {
    mockErrorResponse(401, { msg: 'Invalid API key' }, 'Unauthorized');

    const client = new Postmill('bad-key');
    const promise = client.post({
      type: 'schedule',
      date: '2026-01-01T12:00:00.000Z',
      shortLink: false,
      tags: [],
      posts: [],
    });

    await expect(promise).rejects.toBeInstanceOf(PostmillApiError);
    await expect(promise).rejects.toMatchObject({
      name: 'PostmillApiError',
      status: 401,
      statusText: 'Unauthorized',
      body: { msg: 'Invalid API key' },
    });
    await expect(promise).rejects.toThrow('HTTP 401 Unauthorized');
    await expect(promise).rejects.toThrow('Invalid API key');
  });

  it('rejects a failed list instead of resolving an error envelope', async () => {
    mockErrorResponse(401, { msg: 'Invalid API key' }, 'Unauthorized');

    const client = new Postmill('bad-key');
    const promise = client.postList({
      startDate: '2026-01-01T00:00:00.000Z',
      endDate: '2026-01-31T23:59:59.000Z',
    });

    await expect(promise).rejects.toMatchObject({
      status: 401,
      body: { msg: 'Invalid API key' },
    });
  });

  it('rejects a failed multipart upload', async () => {
    mockErrorResponse(413, { message: 'File too large' }, 'Payload Too Large');

    const client = new Postmill('pm_live_123');
    const promise = client.upload(new Uint8Array([1, 2, 3]), 'png');

    await expect(promise).rejects.toMatchObject({
      status: 413,
      body: { message: 'File too large' },
    });
  });

  it('rejects generateVideoAndWait without returning an error envelope as a job', async () => {
    mockErrorResponse(401, { msg: 'Invalid API key' }, 'Unauthorized');

    const client = new Postmill('bad-key');
    const promise = client.generateVideoAndWait(
      { type: 'text-to-video', output: 'vertical' },
      { pollIntervalMs: 10, timeoutMs: 1000 }
    );

    await expect(promise).rejects.toMatchObject({
      status: 401,
      body: { msg: 'Invalid API key' },
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('rejects generateVideoAndWait when a poll returns a non-2xx response', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: vi.fn().mockResolvedValue({
        id: 'job-1',
        status: 'pending',
        artifactUrl: null,
        provider: null,
        error: null,
      }),
      text: vi.fn().mockResolvedValue(
        JSON.stringify({
          id: 'job-1',
          status: 'pending',
          artifactUrl: null,
          provider: null,
          error: null,
        })
      ),
    } as unknown as Response);
    mockErrorResponse(404, { message: 'Job not found' }, 'Not Found');

    const client = new Postmill('pm_live_123');
    const promise = client.generateVideoAndWait(
      { type: 'text-to-video', output: 'vertical' },
      { pollIntervalMs: 10, timeoutMs: 1000 }
    );

    await expect(promise).rejects.toMatchObject({
      status: 404,
      body: { message: 'Job not found' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('includes non-JSON error bodies in the message', async () => {
    mockErrorResponse(502, 'Bad Gateway', 'Bad Gateway');

    const client = new Postmill('pm_live_123');
    const promise = client.integrations();

    await expect(promise).rejects.toMatchObject({
      status: 502,
      body: 'Bad Gateway',
    });
    await expect(promise).rejects.toThrow('HTTP 502 Bad Gateway');
    await expect(promise).rejects.toThrow('Bad Gateway');
  });
});
