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
vi.mock('image-to-pdf', () => ({ default: vi.fn(() => ({ pipe: vi.fn(), on: vi.fn() })) }));
vi.mock('mime-types', () => ({ lookup: vi.fn() }));

import { LinkedinProvider } from './linkedin.provider';

function resp(data: any, headerId = 'urn:li:post:abc') {
  return {
    status: 200, ok: true,
    json: vi.fn().mockResolvedValue(data),
    text: vi.fn().mockResolvedValue(JSON.stringify(data)),
    headers: new Map([['x-restli-id', headerId], ['get', (k: string) => k === 'x-restli-id' ? headerId : undefined]]),
  };
}

const mockIntegration = {
  internalId: 'int-1',
  name: 'Test User',
  profile: 'testuser',
  picture: 'https://ex.com/pic.jpg',
} as any;

describe('LinkedIn - comment capabilities', () => {
  let provider: LinkedinProvider;

  beforeEach(() => {
    provider = new LinkedinProvider();
    globalThis.fetch = vi.fn();
  });

  describe('commentsCapabilities', () => {
    it('returns read, reply, and like as true', () => {
      expect(provider.commentsCapabilities).toEqual({ read: true, reply: true, like: true });
    });
  });

  describe('fetchComments', () => {
    it('returns comments when API responds successfully', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(resp({
        elements: [{
          id: 'comment-1',
          'actor~': {
            localizedFirstName: 'John',
            localizedLastName: 'Doe',
            'profilePicture~': { elements: [{ identifiers: [{ identifier: 'https://ex.com/pic.jpg' }] }] },
          },
          actor: 'urn:li:person:abc123',
          message: { text: 'Great post!' },
          createdAt: '2024-01-01T00:00:00.000Z',
        }],
      }));
      const result = await provider.fetchComments('user-123', 'tok', 'post-123', undefined, mockIntegration);
      expect(result.comments).toHaveLength(1);
      expect(result.comments[0].platformCommentId).toBe('comment-1');
      expect(result.comments[0].author.name).toBe('John Doe');
      expect(result.comments[0].content).toBe('Great post!');
    });

    it('returns empty comments when API returns empty', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(resp({ elements: [] }));
      const result = await provider.fetchComments('user-123', 'tok', 'post-123', undefined, mockIntegration);
      expect(result.comments).toEqual([]);
    });

    it('propagates API errors instead of returning an authoritative empty result', async () => {
      globalThis.fetch = vi.fn().mockRejectedValue(new Error('Network error'));
      await expect(
        provider.fetchComments('user-123', 'tok', 'post-123', undefined, mockIntegration),
      ).rejects.toThrow('Network error');
    });

    it('uses correct auth headers and endpoint URL', async () => {
      const fetchMock = vi.fn().mockResolvedValue(resp({ elements: [] }));
      globalThis.fetch = fetchMock;
      await provider.fetchComments('user-123', 'tok', 'post-123', undefined, mockIntegration);
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('api.linkedin.com/rest/socialActions/post-123/comments'),
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Bearer tok',
            'X-Restli-Protocol-Version': '2.0.0',
          }),
        })
      );
    });
  });

  describe('replyToComment', () => {
    it('returns a SocialCommentDTO with correct fields', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(resp({ object: 'urn:li:post:abc' }, 'urn:li:comment:reply-123'));
      const result = await provider.replyToComment('user-123', 'tok', 'post-123', 'parent-1', 'Thanks!', mockIntegration);
      expect(result.platformCommentId).toBe('urn:li:comment:reply-123');
      expect(result.parentPlatformCommentId).toBe('parent-1');
      expect(result.content).toBe('Thanks!');
      expect(result.author.name).toBe('Test User');
    });

    it('rejects with check-before-retrying guidance on an API error', async () => {
      globalThis.fetch = vi.fn().mockRejectedValue(new Error('API error'));
      await expect(
        provider.replyToComment('user-123', 'tok', 'post-123', 'parent-1', 'Thanks!', mockIntegration),
      ).rejects.toMatchObject({
        name: 'BadBodyError',
        message: expect.stringContaining('Check the post on LinkedIn before trying again'),
      });
    });

    it('sends POST to the parent comment URN for a nested reply', async () => {
      const parentUrn = 'urn:li:comment:(urn:li:activity:999,parent-1)';
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(resp({ commentUrn: parentUrn }))
        .mockResolvedValueOnce(resp({ object: 'urn:li:comment:reply-456' }));
      globalThis.fetch = fetchMock;
      await provider.replyToComment('user-123', 'tok', 'post-123', 'parent-1', 'Nice!', mockIntegration);
      expect(fetchMock).toHaveBeenLastCalledWith(
        expect.stringContaining(`api.linkedin.com/rest/socialActions/${encodeURIComponent(parentUrn)}/comments`),
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('Nice!'),
        })
      );
    });

    it.each([
      ['the post itself', 'urn:li:share:123'],
      ['empty', ''],
    ])(
      'posts a top-level comment when the parent is %s (KAN-710)',
      async (_label, parent) => {
        const postId = 'urn:li:share:123';
        const fetchMock = vi.fn().mockResolvedValue(resp({ id: 'reply-1' }));
        globalThis.fetch = fetchMock;

        await provider.replyToComment(
          'user-123',
          'tok',
          postId,
          parent,
          'Thanks!',
          mockIntegration
        );

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe(
          `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(postId)}/comments`
        );
        expect(init).toMatchObject({ method: 'POST' });
        const body = JSON.parse((init as RequestInit).body as string);
        expect(body).toEqual({
          actor: 'urn:li:person:user-123',
          object: postId,
          message: { text: 'Thanks!' },
        });
        expect(body).not.toHaveProperty('parentComment');
      }
    );

    it('resolves the activity-based parent URN and posts a nested reply (KAN-710)', async () => {
      const postId = 'urn:li:share:123';
      const activityUrn = 'urn:li:activity:999';
      const parentUrn = `urn:li:comment:(${activityUrn},456)`;
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          resp({ id: '456', object: activityUrn, commentUrn: parentUrn })
        )
        .mockResolvedValueOnce(resp({ id: 'reply-2' }));
      globalThis.fetch = fetchMock;

      await provider.replyToComment(
        'user-123',
        'tok',
        postId,
        '456',
        'Thanks!',
        mockIntegration
      );

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[0][0]).toBe(
        `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(postId)}/comments/456`
      );
      const [url, init] = fetchMock.mock.calls[1];
      expect(url).toBe(
        `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(parentUrn)}/comments`
      );
      expect(init).toMatchObject({ method: 'POST' });
      expect(JSON.parse((init as RequestInit).body as string)).toEqual({
        actor: 'urn:li:person:user-123',
        object: postId,
        parentComment: parentUrn,
        message: { text: 'Thanks!' },
      });
    });
  });

  describe('likeComment', () => {
    it('returns { liked: true } when liking', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(resp({}));
      const result = await provider.likeComment('user-123', 'tok', 'post-123', 'comment-1', true, mockIntegration);
      expect(result).toEqual({ liked: true });
    });

    it('returns { liked: false } when unliking', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(resp({}));
      const result = await provider.likeComment('user-123', 'tok', 'post-123', 'comment-1', false, mockIntegration);
      expect(result).toEqual({ liked: false });
    });

    it('throws on API error', async () => {
      globalThis.fetch = vi.fn().mockRejectedValue(new Error('API error'));
      await expect(provider.likeComment('user-123', 'tok', 'post-123', 'comment-1', true, mockIntegration)).rejects.toThrow('API error');
    });

    it('uses correct endpoint for like', async () => {
      const fetchMock = vi.fn().mockResolvedValue(resp({}));
      globalThis.fetch = fetchMock;
      await provider.likeComment('user-123', 'tok', 'post-123', 'comment-1', true, mockIntegration);
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining(`api.linkedin.com/rest/socialActions/${encodeURIComponent('urn:li:comment:(post-123,comment-1)')}/likes`),
        expect.objectContaining({ method: 'POST' })
      );
    });
  });
});
