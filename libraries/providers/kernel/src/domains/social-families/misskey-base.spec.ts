import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MisskeyProvider } from './misskey-base';
import { setSocialFetchPorts } from '../social-base';

class TestBadBodyError extends Error {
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

describe('MisskeyProvider.fetchComments', () => {
  const clientInformation = {
    client_id: '',
    client_secret: '',
    instanceUrl: 'https://misskey.example',
  };

  beforeEach(() => {
    setSocialFetchPorts({ BadBodyError: TestBadBodyError } as any);
  });

  afterEach(() => {
    setSocialFetchPorts({} as any);
  });

  const fetchComments = (provider: MisskeyProvider) =>
    provider.fetchComments('account-1', 'token', 'note-1', undefined, {} as any, clientInformation);

  it('throws on a 2xx error envelope instead of reporting an empty comment set', async () => {
    const provider = new MisskeyProvider();
    (provider as any).fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ error: { code: 'AUTHENTICATION_FAILED', message: 'Authentication failed.' } }),
        { status: 200 }
      )
    );

    await expect(fetchComments(provider)).rejects.toThrow('Authentication failed.');
  });

  it('throws on a 2xx null body instead of reporting an empty comment set', async () => {
    const provider = new MisskeyProvider();
    (provider as any).fetch = vi.fn().mockResolvedValue(
      new Response('null', { status: 200 })
    );

    await expect(fetchComments(provider)).rejects.toThrow(/malformed response/i);
  });

  it('throws when the body is not an array', async () => {
    const provider = new MisskeyProvider();
    (provider as any).fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ notes: [] }), { status: 200 })
    );

    await expect(fetchComments(provider)).rejects.toThrow(/malformed response/i);
  });

  it('returns no comments for a successful authoritative empty notes array', async () => {
    const provider = new MisskeyProvider();
    (provider as any).fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify([]), { status: 200 })
    );

    await expect(fetchComments(provider)).resolves.toEqual({
      comments: [],
      nextCursor: undefined,
      complete: true,
    });
  });

  it('returns comments from a successful notes array', async () => {
    const provider = new MisskeyProvider();
    (provider as any).fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            id: 'note-2',
            replyId: 'note-1',
            text: 'Hello',
            createdAt: '2026-12-13T10:00:00.000Z',
            user: { id: 'user-2', name: 'Ada', username: 'ada' },
            repliesCount: 0,
          },
        ]),
        { status: 200 }
      )
    );

    const result = await fetchComments(provider);

    expect(result.comments).toHaveLength(1);
    expect(result.comments[0].platformCommentId).toBe('note-2');
    expect(result.comments[0].content).toBe('Hello');
  });
});


describe('MisskeyProvider.replyToComment outcomes', () => {
  const integration = {} as any;
  const clientInformation = {
    client_id: '',
    client_secret: '',
    instanceUrl: 'https://misskey.example',
  };

  beforeEach(() => {
    setSocialFetchPorts({ BadBodyError: TestBadBodyError } as any);
  });

  afterEach(() => {
    setSocialFetchPorts({} as any);
  });

  const reply = (provider: MisskeyProvider) =>
    provider.replyToComment(
      'account-1',
      'token',
      'note-1',
      'parent-1',
      'Reply',
      integration,
      clientInformation
    );

  it('rejects with check-before-retrying guidance when the reply response is lost', async () => {
    const provider = new MisskeyProvider();
    vi.spyOn(provider, 'fetch').mockRejectedValue(new Error('socket hang up'));

    await expect(reply(provider)).rejects.toMatchObject({
      name: 'BadBodyError',
      message: expect.stringContaining(
        'Check the post on Misskey before trying again'
      ),
    });
  });

  it('rejects with check-before-retrying guidance when Misskey omits the reply id', async () => {
    const provider = new MisskeyProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ createdNote: { id: '' } }), { status: 200 })
    );

    await expect(reply(provider)).rejects.toMatchObject({
      name: 'BadBodyError',
      message: expect.stringContaining(
        'Check the post on Misskey before trying again'
      ),
    });
  });

  it('rejects with check-before-retrying guidance when the reply body is malformed', async () => {
    const provider = new MisskeyProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue(
      new Response('<html>not json</html>', { status: 200 })
    );

    await expect(reply(provider)).rejects.toMatchObject({
      name: 'BadBodyError',
      message: expect.stringContaining(
        'Check the post on Misskey before trying again'
      ),
    });
  });

  it('propagates a definite 4xx rejection unchanged', async () => {
    const provider = new MisskeyProvider();
    const rejection = new TestBadBodyError(
      'misskey',
      '{}',
      '{}',
      'Misskey rejected the request',
      422
    );
    vi.spyOn(provider, 'fetch').mockRejectedValue(rejection);

    await expect(reply(provider)).rejects.toBe(rejection);
  });

  it('treats a 5xx response after the write as ambiguous', async () => {
    const provider = new MisskeyProvider();
    const rejection = new TestBadBodyError(
      'misskey',
      '{}',
      '{}',
      'Unknown Error',
      503
    );
    vi.spyOn(provider, 'fetch').mockRejectedValue(rejection);

    await expect(reply(provider)).rejects.toMatchObject({
      name: 'BadBodyError',
      status: 503,
      message: expect.stringContaining(
        'Check the post on Misskey before trying again'
      ),
    });
  });
});
