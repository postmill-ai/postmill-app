import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MisskeyProvider } from './misskey-base';
import { setSocialFetchPorts } from '../social-base';

class TestBadBodyError extends Error {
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
