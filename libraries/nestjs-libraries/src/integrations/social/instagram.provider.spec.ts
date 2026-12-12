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
vi.mock('mime-types', () => ({ lookup: vi.fn() }));

import { InstagramProvider } from './instagram.provider';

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

describe('Instagram - comment capabilities', () => {
  let provider: InstagramProvider;

  beforeEach(() => {
    provider = new InstagramProvider();
    globalThis.fetch = vi.fn();
  });

  describe('commentsCapabilities', () => {
    it('returns read, reply, and like as true', () => {
      expect(provider.commentsCapabilities).toEqual({ read: true, reply: true, like: true });
    });
  });

  describe('Graph host selection', () => {
    it('keeps Facebook-login comment APIs on graph.facebook.com', async () => {
      const fetchMock = vi.fn().mockResolvedValue(resp({ data: [], id: 'reply-1' }));
      globalThis.fetch = fetchMock;

      await provider.fetchComments('ig-1', 'tok', 'media-1', undefined, mockIntegration);
      await provider.replyToComment('ig-1', 'tok', 'media-1', 'parent-1', 'Thanks!', mockIntegration);
      await provider.likeComment('ig-1', 'tok', 'media-1', 'comment-1', true, mockIntegration);

      const urls = (fetchMock.mock.calls as unknown as [string][]).map(([url]) => url);
      expect(urls).toHaveLength(3);
      expect(urls.every((url) => url.startsWith('https://graph.facebook.com/'))).toBe(true);
    });
  });

  describe('fetchComments', () => {
    it('returns comments when API responds successfully', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(resp({
        data: [
          {
            id: 'comment-1',
            message: 'Great post!',
            from: { id: 'user-1', name: 'John', picture: { data: { url: 'https://ex.com/pic.jpg' } } },
            created_time: '2024-01-01T00:00:00.000Z',
            like_count: 5,
            reply_count: 1,
            user_likes: true,
          },
        ],
        paging: { cursors: { after: 'next-cursor' } },
      }));
      const result = await provider.fetchComments('ig-1', 'tok', 'media-1', undefined, mockIntegration);
      expect(result.comments).toHaveLength(1);
      expect(result.comments[0].platformCommentId).toBe('comment-1');
      expect(result.comments[0].author.name).toBe('John');
      expect(result.comments[0].content).toBe('Great post!');
      expect(result.comments[0].likeCount).toBe(5);
      expect(result.comments[0].likedByMe).toBe(true);
    });

    it('includes cursor in URL when provided', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(resp({ data: [], paging: {} }));
      await provider.fetchComments('ig-1', 'tok', 'media-1', 'cursor-123', mockIntegration);
      expect(globalThis.fetch).toHaveBeenCalledWith(
        expect.stringContaining('after=cursor-123'),
        expect.any(Object)
      );
    });

    it('returns empty comments when API returns empty data', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(resp({ data: [] }));
      const result = await provider.fetchComments('ig-1', 'tok', 'media-1', undefined, mockIntegration);
      expect(result.comments).toEqual([]);
    });

    it('propagates API errors instead of returning an authoritative empty result', async () => {
      globalThis.fetch = vi.fn().mockRejectedValue(new Error('API error'));
      await expect(
        provider.fetchComments('ig-1', 'tok', 'media-1', undefined, mockIntegration),
      ).rejects.toThrow('API error');
    });
  });

  describe('replyToComment', () => {
    it('returns a SocialCommentDTO with correct fields', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(resp({ id: 'reply-123' }));
      const result = await provider.replyToComment('ig-1', 'tok', 'media-1', 'parent-1', 'Thanks!', mockIntegration);
      expect(result.platformCommentId).toBe('reply-123');
      expect(result.parentPlatformCommentId).toBe('parent-1');
      expect(result.content).toBe('Thanks!');
      expect(result.author.name).toBe('Test User');
    });

    it('handles API error gracefully', async () => {
      globalThis.fetch = vi.fn().mockRejectedValue(new Error('API error'));
      const result = await provider.replyToComment('ig-1', 'tok', 'media-1', 'parent-1', 'Thanks!', mockIntegration);
      expect(result.platformCommentId).toBe('');
      expect(result.content).toBe('Thanks!');
    });

    it('sends POST to correct endpoint with message', async () => {
      const fetchMock = vi.fn().mockResolvedValue(resp({ id: 'reply-456' }));
      globalThis.fetch = fetchMock;
      await provider.replyToComment('ig-1', 'tok', 'media-1', 'parent-1', 'Nice!', mockIntegration);
      expect(fetchMock).toHaveBeenCalledWith(
        'https://graph.facebook.com/v20.0/parent-1/replies?access_token=tok',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('Nice!'),
        })
      );
    });
  });

  describe('likeComment', () => {
    it('returns { liked: true } when liking', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(resp({}));
      const result = await provider.likeComment('ig-1', 'tok', 'media-1', 'comment-1', true, mockIntegration);
      expect(result).toEqual({ liked: true });
    });

    it('returns { liked: false } when unliking', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(resp({}));
      const result = await provider.likeComment('ig-1', 'tok', 'media-1', 'comment-1', false, mockIntegration);
      expect(result).toEqual({ liked: false });
    });

    it('throws on API error', async () => {
      globalThis.fetch = vi.fn().mockRejectedValue(new Error('API error'));
      await expect(provider.likeComment('ig-1', 'tok', 'media-1', 'comment-1', true, mockIntegration)).rejects.toThrow('API error');
    });

    it('uses POST for like and DELETE for unlike', async () => {
      const fetchMock = vi.fn().mockResolvedValue(resp({}));
      globalThis.fetch = fetchMock;

      await provider.likeComment('ig-1', 'tok', 'media-1', 'comment-1', true, mockIntegration);
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('comment-1/likes'),
        expect.objectContaining({ method: 'POST' })
      );

      fetchMock.mockClear();
      await provider.likeComment('ig-1', 'tok', 'media-1', 'comment-1', false, mockIntegration);
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('comment-1/likes'),
        expect.objectContaining({ method: 'DELETE' })
      );
    });
  });
});
