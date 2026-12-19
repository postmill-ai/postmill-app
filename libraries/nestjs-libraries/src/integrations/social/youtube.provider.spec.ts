import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import EventEmitter from 'events';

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
vi.mock('ws', () => {
  return { default: class MockWebSocket extends EventEmitter { close = vi.fn(); } };
});
vi.mock('axios', () => ({ default: vi.fn() }));

const mockCommentThreadsList = vi.hoisted(() => vi.fn());
const mockCommentsInsert = vi.hoisted(() => vi.fn());
const mockCommentsList = vi.hoisted(() => vi.fn());

vi.mock('googleapis', () => ({
  google: {
    auth: {
      OAuth2: vi.fn(function() {
        return { setCredentials: vi.fn() };
      }),
    },
    youtube: vi.fn(() => ({
      commentThreads: { list: mockCommentThreadsList },
      comments: { insert: mockCommentsInsert, list: mockCommentsList },
      channels: { list: vi.fn() },
      videos: { list: vi.fn() },
      thumbnails: { set: vi.fn() },
    })),
    oauth2: vi.fn(() => ({ userinfo: { get: vi.fn() } })),
    youtubeAnalytics: vi.fn(() => ({ reports: { query: vi.fn() } })),
  },
  youtube_v3: {},
}));

process.env.FRONTEND_URL = 'http://localhost:5000';

import { SocialCommentAmbiguousError } from '@postmill-ai/provider-kernel';
import { BadBodyError } from '@postmill-ai/nestjs-libraries/inngest/errors';
import { YoutubeProvider } from './youtube.provider';

const mockIntegration = {
  internalId: 'int-1',
  name: 'Test User',
  profile: 'testuser',
  picture: 'https://ex.com/pic.jpg',
} as any;

describe('YouTube - comment capabilities', () => {
  let provider: YoutubeProvider;

  beforeEach(() => {
    provider = new YoutubeProvider();
    vi.clearAllMocks();
  });

  describe('commentsCapabilities', () => {
    it('returns read and reply as true, like as false', () => {
      expect(provider.commentsCapabilities).toEqual({ read: true, reply: true, like: false });
    });
  });

  describe('fetchComments', () => {
    it('returns comments when API responds successfully', async () => {
      mockCommentThreadsList.mockResolvedValueOnce({
        data: {
          items: [
            {
              id: 'comment-1',
              snippet: {
                topLevelComment: {
                  id: 'comment-1',
                  snippet: {
                    authorChannelId: { value: 'channel-1' },
                    authorDisplayName: 'John',
                    authorChannelUrl: 'https://youtube.com/@john',
                    authorProfileImageUrl: 'https://yt.com/pic.jpg',
                    textOriginal: 'Great video!',
                    publishedAt: '2024-01-01T00:00:00.000Z',
                    likeCount: 10,
                  },
                },
                totalReplyCount: 2,
              },
              replies: {
                comments: [
                  {
                    id: 'reply-1',
                    snippet: {
                      authorDisplayName: 'Jane',
                      textOriginal: 'First reply',
                      publishedAt: '2024-01-01T01:00:00.000Z',
                    },
                  },
                  {
                    id: 'reply-2',
                    snippet: {
                      authorDisplayName: 'Jack',
                      textOriginal: 'Second reply',
                      publishedAt: '2024-01-01T02:00:00.000Z',
                    },
                  },
                ],
              },
            },
          ],
          nextPageToken: 'next-token',
        },
      });
      const result = await provider.fetchComments('channel-1', 'tok', 'video-1', undefined, mockIntegration);
      // The top-level comment plus its embedded replies; replies are part of the
      // authoritative thread and must be retained.
      expect(result.comments).toHaveLength(3);
      expect(result.comments[0].platformCommentId).toBe('comment-1');
      expect(result.comments[0].author.name).toBe('John');
      expect(result.comments[0].content).toBe('Great video!');
      expect(result.comments[0].likeCount).toBe(10);
      expect(result.comments[0].replyCount).toBe(2);
      expect(result.comments[1]).toMatchObject({
        platformCommentId: 'reply-1',
        parentPlatformCommentId: 'comment-1',
        content: 'First reply',
      });
      expect(result.complete).toBe(true);
      expect(result.nextCursor).toBe('next-token');
    });

    it('pages through replies beyond the five embedded by commentThreads', async () => {
      mockCommentThreadsList.mockResolvedValueOnce({
        data: {
          items: [
            {
              id: 'comment-1',
              snippet: {
                topLevelComment: {
                  id: 'comment-1',
                  snippet: { textOriginal: 'Parent', publishedAt: '2024-01-01T00:00:00.000Z' },
                },
                totalReplyCount: 7,
              },
              replies: {
                comments: [
                  { id: 'reply-1', snippet: { textOriginal: 'Embedded 1' } },
                ],
              },
            },
          ],
        },
      });
      mockCommentsList.mockResolvedValueOnce({
        data: {
          items: Array.from({ length: 6 }, (_, i) => ({
            id: `reply-${i + 2}`,
            snippet: { textOriginal: `Paged ${i + 2}` },
          })),
        },
      });

      const result = await provider.fetchComments('channel-1', 'tok', 'video-1', undefined, mockIntegration);

      expect(mockCommentsList).toHaveBeenCalledWith(
        expect.objectContaining({ parentId: 'comment-1', maxResults: 100 })
      );
      expect(result.comments).toHaveLength(8);
      expect(result.comments.map((c) => c.platformCommentId)).toContain('reply-7');
      expect(result.complete).toBe(true);
    });

    it('marks the result incomplete when reply pagination hits the safety cap', async () => {
      mockCommentThreadsList.mockResolvedValueOnce({
        data: {
          items: [
            {
              id: 'comment-1',
              snippet: {
                topLevelComment: {
                  id: 'comment-1',
                  snippet: { textOriginal: 'Parent', publishedAt: '2024-01-01T00:00:00.000Z' },
                },
                totalReplyCount: 5000,
              },
            },
          ],
        },
      });
      mockCommentsList.mockResolvedValue({
        data: {
          items: Array.from({ length: 100 }, (_, i) => ({
            id: `reply-${i}`,
            snippet: { textOriginal: 'reply' },
          })),
          nextPageToken: 'more',
        },
      });

      const result = await provider.fetchComments('channel-1', 'tok', 'video-1', undefined, mockIntegration);

      expect(result.complete).toBe(false);
    });

    it('pages every reply past the embedded five without dropping the tail', async () => {
      mockCommentThreadsList.mockResolvedValueOnce({
        data: {
          items: [
            {
              id: 'comment-1',
              snippet: {
                topLevelComment: {
                  id: 'comment-1',
                  snippet: { textOriginal: 'Parent', publishedAt: '2024-01-01T00:00:00.000Z' },
                },
                totalReplyCount: 103,
              },
              replies: {
                comments: Array.from({ length: 5 }, (_, i) => ({
                  id: `reply-${i + 1}`,
                  snippet: { textOriginal: `Embedded ${i + 1}` },
                })),
              },
            },
          ],
        },
      });
      mockCommentsList
        .mockResolvedValueOnce({
          data: {
            items: Array.from({ length: 100 }, (_, i) => ({
              id: `reply-${i + 1}`,
              snippet: { textOriginal: `Paged ${i + 1}` },
            })),
            nextPageToken: 'p2',
          },
        })
        .mockResolvedValueOnce({
          data: {
            items: Array.from({ length: 3 }, (_, i) => ({
              id: `reply-${i + 101}`,
              snippet: { textOriginal: `Paged ${i + 101}` },
            })),
          },
        });

      const result = await provider.fetchComments('channel-1', 'tok', 'video-1', undefined, mockIntegration);

      expect(mockCommentsList).toHaveBeenCalledTimes(2);
      expect(result.comments).toHaveLength(104);
      expect(result.comments.map((c) => c.platformCommentId)).toContain('reply-103');
      expect(result.complete).toBe(true);
    });

    it('budgets reply requests per sync and marks the page incomplete when exhausted', async () => {
      mockCommentThreadsList.mockResolvedValueOnce({
        data: {
          items: Array.from({ length: 30 }, (_, i) => ({
            id: `comment-${i + 1}`,
            snippet: {
              topLevelComment: {
                id: `comment-${i + 1}`,
                snippet: { textOriginal: 'Parent' },
              },
              totalReplyCount: 6,
            },
          })),
        },
      });
      mockCommentsList.mockResolvedValue({
        data: {
          items: Array.from({ length: 6 }, (_, i) => ({
            id: `reply-${i + 1}`,
            snippet: { textOriginal: 'reply' },
          })),
        },
      });

      const result = await provider.fetchComments('channel-1', 'tok', 'video-1', undefined, mockIntegration);

      expect(mockCommentsList).toHaveBeenCalledTimes(20);
      expect(result.complete).toBe(false);
    });

    it('returns empty comments when API returns no items', async () => {
      mockCommentThreadsList.mockResolvedValueOnce({ data: {} });
      const result = await provider.fetchComments('channel-1', 'tok', 'video-1', undefined, mockIntegration);
      expect(result.comments).toEqual([]);
    });

    it('passes pageToken as cursor', async () => {
      mockCommentThreadsList.mockResolvedValueOnce({ data: {} });
      await provider.fetchComments('channel-1', 'tok', 'video-1', 'prev-token', mockIntegration);
      expect(mockCommentThreadsList).toHaveBeenCalledWith(
        expect.objectContaining({ pageToken: 'prev-token' })
      );
    });

    it('propagates API errors instead of returning an authoritative empty result', async () => {
      mockCommentThreadsList.mockRejectedValueOnce(new Error('API error'));
      await expect(
        provider.fetchComments('channel-1', 'tok', 'video-1', undefined, mockIntegration),
      ).rejects.toThrow('API error');
    });
  });

  describe('replyToComment', () => {
    it('returns a SocialCommentDTO with correct fields', async () => {
      mockCommentsInsert.mockResolvedValueOnce({
        data: {
          id: 'reply-123',
          snippet: {
            authorChannelId: { value: 'my-channel' },
            authorDisplayName: 'Test User',
            authorChannelUrl: 'https://youtube.com/@testuser',
            authorProfileImageUrl: 'https://yt.com/avatar.jpg',
            textOriginal: 'Thanks!',
            publishedAt: '2024-01-01T00:00:00.000Z',
          },
        },
      });
      const result = await provider.replyToComment('channel-1', 'tok', 'video-1', 'parent-1', 'Thanks!', mockIntegration);
      expect(result.platformCommentId).toBe('reply-123');
      expect(result.parentPlatformCommentId).toBe('parent-1');
      expect(result.content).toBe('Thanks!');
      expect(result.author.name).toBe('Test User');
    });

    it('treats a status-less API error as an ambiguous write outcome', async () => {
      mockCommentsInsert.mockRejectedValueOnce(new Error('API error'));
      const error = await provider
        .replyToComment('channel-1', 'tok', 'video-1', 'parent-1', 'Thanks!', mockIntegration)
        .catch((err) => err);

      expect(error).toBeInstanceOf(SocialCommentAmbiguousError);
      expect(error.message).toBe(
        'YouTube may have posted the comment, but the response could not be confirmed. Check YouTube before retrying to avoid posting a duplicate.'
      );
    });

    it('throws a definite provider error for an HTTP 400 rejection', async () => {
      mockCommentsInsert.mockRejectedValueOnce(
        Object.assign(new Error('Bad Request'), {
          response: {
            status: 400,
            data: { error: { message: 'bad content' } },
          },
        })
      );
      const error = await provider
        .replyToComment('channel-1', 'tok', 'video-1', 'parent-1', 'Thanks!', mockIntegration)
        .catch((err) => err);

      expect(error).toBeInstanceOf(BadBodyError);
      expect(error).not.toBeInstanceOf(SocialCommentAmbiguousError);
      expect(error.status).toBe(400);
      expect(error.message).toBe(
        'YouTube rejected the comment. Check the comment content and the channel permissions, then try again.'
      );
    });

    it('calls comments.insert with correct args', async () => {
      mockCommentsInsert.mockResolvedValueOnce({ data: { id: 'reply-456' } });
      await provider.replyToComment('channel-1', 'tok', 'video-1', 'parent-1', 'Nice!', mockIntegration);
      expect(mockCommentsInsert).toHaveBeenCalledWith(
        expect.objectContaining({
          part: ['snippet'],
          requestBody: {
            snippet: {
              parentId: 'parent-1',
              textOriginal: 'Nice!',
            },
          },
        })
      );
    });
  });
});
