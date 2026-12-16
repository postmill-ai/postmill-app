import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('sharp', () => ({ default: vi.fn() }));
vi.mock('@postmill-ai/helpers/utils/timer', () => ({ timer: vi.fn() }));
vi.mock('@postmill-ai/helpers/utils/read.or.fetch', () => ({ readOrFetch: vi.fn().mockResolvedValue(Buffer.from('data')) }));
vi.mock('@prisma/client', () => ({ PrismaClient: vi.fn(), ProviderConfiguration: class {}, Integration: class {} }));
vi.mock('@postmill-ai/helpers/auth/auth.service', () => ({ AuthService: { fixedEncryption: vi.fn((s: string) => s), fixedDecryption: vi.fn((s: string) => s) } }));
vi.mock('@postmill-ai/nestjs-libraries/database/prisma/prisma.service', () => ({
  PrismaRepository: vi.fn(() => ({ model: {} })),
  PrismaService: class {},
}));
vi.mock('@postmill-ai/nestjs-libraries/integrations/credentials', () => ({
  getOrgCredential: () => 'mock-value',
  setCredentials: vi.fn(),
  getCredential: vi.fn(function() { return undefined; }),
  clearCredentials: vi.fn(),
  replaceCredentialsMap: vi.fn(),
}));
vi.mock('form-data', () => ({ default: class FormData { append = vi.fn(); } }));

import { ThreadsProvider } from './threads.provider';

function resp(data: any) {
  return {
    status: 200, ok: true,
    json: vi.fn().mockResolvedValue(data),
    text: vi.fn().mockResolvedValue(JSON.stringify(data)),
    headers: new Map(),
  };
}

const mockIntegration = {
  internalId: 'int-1',
  name: 'Test User',
  profile: 'testuser',
  picture: 'https://ex.com/pic.jpg',
} as any;

describe('Threads - comment capabilities', () => {
  let provider: ThreadsProvider;

  beforeEach(() => {
    provider = new ThreadsProvider();
    globalThis.fetch = vi.fn();
  });

  describe('commentsCapabilities', () => {
    it('returns read and reply as true, like as false', () => {
      expect(provider.commentsCapabilities).toEqual({ read: true, reply: true, like: false });
    });
  });

  describe('fetchComments', () => {
    it('returns comments when API responds successfully', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(resp({
        data: [
          {
            id: 'reply-1',
            text: 'Great post!',
            username: 'follower',
            permalink: 'https://threads.net/@follower/post/1',
            timestamp: '2024-01-01T00:00:00.000Z',
            like_count: 3,
            replies: { data: [{ id: 'subreply-1' }] },
          },
        ],
        paging: { cursors: { after: 'next-cursor' } },
      }));
      const result = await provider.fetchComments('user-1', 'tok', 'thread-1', undefined, mockIntegration);
      expect(result.comments).toHaveLength(1);
      expect(result.comments[0].platformCommentId).toBe('reply-1');
      expect(result.comments[0].author.name).toBe('follower');
      expect(result.comments[0].content).toBe('Great post!');
      expect(result.comments[0].likeCount).toBe(3);
      expect(result.comments[0].replyCount).toBe(1);
      expect(result.nextCursor).toBe('next-cursor');
    });

    it('never uses the reply id as the author id', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(resp({
        data: [{ id: 'reply-1', text: 'Great post!', username: 'follower' }],
      }));
      const result = await provider.fetchComments('user-1', 'tok', 'thread-1', undefined, mockIntegration);
      expect(result.comments[0].author.id).toBe('');
    });

    it('includes cursor in URL when provided', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(resp({ data: [], paging: {} }));
      await provider.fetchComments('user-1', 'tok', 'thread-1', 'cursor-123', mockIntegration);
      expect(globalThis.fetch).toHaveBeenCalledWith(
        expect.stringContaining('after=cursor-123'),
        expect.any(Object)
      );
    });

    it('returns empty comments when API returns empty data', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(resp({ data: [] }));
      const result = await provider.fetchComments('user-1', 'tok', 'thread-1', undefined, mockIntegration);
      expect(result.comments).toEqual([]);
    });

    it('returns an empty createdAt when a reply has no timestamp', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(resp({
        data: [{ id: 'reply-1', text: 'Hi', username: 'follower' }],
      }));
      const result = await provider.fetchComments('user-1', 'tok', 'thread-1', undefined, mockIntegration);
      // Sync keeps the stored time for '' instead of re-stamping it with "now".
      expect(result.comments[0].createdAt).toBe('');
    });

    it('propagates API errors instead of returning an authoritative empty result', async () => {
      globalThis.fetch = vi.fn().mockRejectedValue(new Error('API error'));
      await expect(
        provider.fetchComments('user-1', 'tok', 'thread-1', undefined, mockIntegration),
      ).rejects.toThrow('API error');
    });

    it('throws on a 2xx error envelope instead of reporting an empty comment set', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(resp({
        error: { message: 'Invalid OAuth access token.', type: 'OAuthException', code: 190 },
      }));
      await expect(
        provider.fetchComments('user-1', 'tok', 'thread-1', undefined, mockIntegration),
      ).rejects.toThrow('Invalid OAuth access token.');
    });

    it('throws on a 2xx body without a data array instead of reporting an empty set', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(resp({ paging: { cursors: {} } }));
      await expect(
        provider.fetchComments('user-1', 'tok', 'thread-1', undefined, mockIntegration),
      ).rejects.toThrow(/malformed response/i);
    });

    it('throws when data is present but is not an array', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(resp({ data: { id: 'not-an-array' } }));
      await expect(
        provider.fetchComments('user-1', 'tok', 'thread-1', undefined, mockIntegration),
      ).rejects.toThrow(/malformed response/i);
    });
  });

  describe('replyToComment', () => {
    const replyFetch = (publishedId: string) =>
      vi.fn(async (url: string, _init?: unknown) => {
        if (url.includes('fields=status,error_message')) {
          return resp({ status: 'FINISHED' });
        }
        if (url.includes('/threads_publish?')) {
          return resp({ id: publishedId });
        }
        return resp({ id: 'container-1' });
      });

    it('returns a SocialCommentDTO with correct fields', async () => {
      globalThis.fetch = replyFetch('reply-123');
      const result = await provider.replyToComment('user-1', 'tok', 'thread-1', 'parent-1', 'Thanks!', mockIntegration);
      expect(result.platformCommentId).toBe('reply-123');
      expect(result.parentPlatformCommentId).toBe('parent-1');
      expect(result.content).toBe('Thanks!');
    });

    it('throws on API error', async () => {
      globalThis.fetch = vi.fn().mockRejectedValue(new Error('API error'));
      await expect(provider.replyToComment('user-1', 'tok', 'thread-1', 'parent-1', 'Thanks!', mockIntegration)).rejects.toThrow('API error');
    });

    it('creates a TEXT container with reply_to_id and publishes it', async () => {
      const fetchMock = replyFetch('reply-456');
      globalThis.fetch = fetchMock;

      const result = await provider.replyToComment('user-1', 'tok', 'thread-1', 'parent-1', 'Nice!', mockIntegration);

      const createCall = fetchMock.mock.calls.find(
        ([url]) => url === 'https://graph.threads.net/v1.0/user-1/threads'
      );
      expect(createCall).toBeDefined();
      // The kernel turns the FormData into a multipart buffer before dispatch.
      const body = String((createCall as any)[1]?.body);
      expect(body).toContain('name="media_type"\r\n\r\nTEXT');
      expect(body).toContain('name="text"\r\n\r\nNice!');
      expect(body).toContain('name="reply_to_id"\r\n\r\nparent-1');

      expect(fetchMock).toHaveBeenCalledWith(
        'https://graph.threads.net/v1.0/user-1/threads_publish?creation_id=container-1&access_token=tok',
        expect.objectContaining({ method: 'POST' })
      );
      expect(result.platformCommentId).toBe('reply-456');
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/replies'))).toBe(false);
    });
  });
});
