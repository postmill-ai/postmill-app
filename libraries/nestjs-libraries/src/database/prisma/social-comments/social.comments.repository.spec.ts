import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/prisma.service', () => ({
  PrismaRepository: vi.fn(function() { return { model: {} }; }),
}));

import { PrismaRepository } from '@postmill-ai/nestjs-libraries/database/prisma/prisma.service';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { SocialCommentsRepository } from './social.comments.repository';

describe('SocialCommentsRepository', () => {
  let repository: SocialCommentsRepository;
  let mockSocialComment: Record<string, ReturnType<typeof vi.fn>>;
  let mockPostCommentRead: Record<string, ReturnType<typeof vi.fn>>;
  let mockUserOrganization: Record<string, ReturnType<typeof vi.fn>>;
  let mockPost: Record<string, ReturnType<typeof vi.fn>>;
  let mockSavedReply: Record<string, ReturnType<typeof vi.fn>>;
  let mockIntegration: Record<string, ReturnType<typeof vi.fn>>;
  let mockOrgProviderConfiguration: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    vi.clearAllMocks();

    mockSocialComment = {
      findMany: vi.fn().mockResolvedValue([]),
      findFirst: vi.fn().mockResolvedValue(null),
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({}),
      upsert: vi.fn().mockResolvedValue({}),
      update: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      count: vi.fn().mockResolvedValue(0),
    };

    mockPostCommentRead = {
      findUnique: vi.fn().mockResolvedValue(null),
      upsert: vi.fn().mockResolvedValue({}),
    };

    mockUserOrganization = {
      findFirst: vi.fn().mockResolvedValue(null),
    };

    mockPost = {
      findMany: vi.fn().mockResolvedValue([]),
    };

    mockSavedReply = {
      findMany: vi.fn().mockResolvedValue([]),
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({}),
      update: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    };

    mockIntegration = {
      findMany: vi.fn().mockResolvedValue([]),
    };

    mockOrgProviderConfiguration = {
      findMany: vi.fn().mockResolvedValue([]),
    };

    const socialCommentRepo = new (PrismaRepository as any)();
    socialCommentRepo.model = { socialComment: mockSocialComment };

    const postCommentReadRepo = new (PrismaRepository as any)();
    postCommentReadRepo.model = { postCommentRead: mockPostCommentRead };

    const userOrganizationRepo = new (PrismaRepository as any)();
    userOrganizationRepo.model = { userOrganization: mockUserOrganization };

    const postRepo = new (PrismaRepository as any)();
    postRepo.model = { post: mockPost };

    const savedReplyRepo = new (PrismaRepository as any)();
    savedReplyRepo.model = { inboxSavedReply: mockSavedReply };

    const integrationRepo = new (PrismaRepository as any)();
    integrationRepo.model = {
      integration: mockIntegration,
      orgProviderConfiguration: mockOrgProviderConfiguration,
    };

    repository = new SocialCommentsRepository(
      socialCommentRepo,
      postCommentReadRepo,
      userOrganizationRepo,
      postRepo,
      savedReplyRepo,
      integrationRepo,
    );
  });

  describe('getComments', () => {
    it('returns paginated comments ordered by platformCreatedAt desc scoped to org', async () => {
      const comments = [
        { id: 'c1', platformCreatedAt: new Date('2024-01-03'), postId: 'p1' },
        { id: 'c2', platformCreatedAt: new Date('2024-01-02'), postId: 'p1' },
      ];
      mockSocialComment.findMany.mockResolvedValue(comments);

      const result = await repository.getComments('org1', 'p1');

      expect(mockSocialComment.findMany).toHaveBeenCalledWith({
        where: { postId: 'p1', deletedAt: null, post: { organizationId: 'org1', deletedAt: null } },
        orderBy: [{ platformCreatedAt: 'desc' }, { id: 'desc' }],
        take: 51,
      });
      expect(result).toEqual(comments);
    });

    it('respects cursor parameter', async () => {
      const cursorDate = '2024-01-10T00:00:00.000Z';
      mockSocialComment.findMany.mockResolvedValue([]);

      await repository.getComments('org1', 'p1', cursorDate);

      expect(mockSocialComment.findMany).toHaveBeenCalledWith({
        where: {
          postId: 'p1',
          deletedAt: null,
          post: { organizationId: 'org1', deletedAt: null },
          platformCreatedAt: { lt: new Date(cursorDate) },
        },
        orderBy: [{ platformCreatedAt: 'desc' }, { id: 'desc' }],
        take: 51,
      });
    });

    it('uses the id tie-breaker for comments tied at the cursor timestamp', async () => {
      const cursorDate = '2024-01-10T00:00:00.000Z';
      mockSocialComment.findMany.mockResolvedValue([]);

      await repository.getComments('org1', 'p1', cursorDate, 50, 'cursor-comment-id');

      expect(mockSocialComment.findMany).toHaveBeenCalledWith({
        where: {
          postId: 'p1',
          deletedAt: null,
          post: { organizationId: 'org1', deletedAt: null },
          OR: [
            { platformCreatedAt: { lt: new Date(cursorDate) } },
            { platformCreatedAt: new Date(cursorDate), id: { lt: 'cursor-comment-id' } },
          ],
        },
        orderBy: [{ platformCreatedAt: 'desc' }, { id: 'desc' }],
        take: 51,
      });
    });

    it('fetches limit + 1 items to detect hasMore', async () => {
      mockSocialComment.findMany.mockResolvedValue([]);

      await repository.getComments('org1', 'p1', undefined, 20);

      expect(mockSocialComment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 21 })
      );
    });
  });

  describe('getInbox pagination (1.1)', () => {
    const rows = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: `c${i}`,
        postId: 'p1',
        // strictly-descending timestamps so the cursor is deterministic
        platformCreatedAt: new Date(2024, 0, 1, 0, 0, n - i),
      }));

    it('threads limit → take pageSize+1 and derives cursor from the last RETURNED item', async () => {
      const data = rows(26); // one more than the page size
      mockSocialComment.findMany.mockResolvedValue(data);

      const result = await repository.getInbox('org1', 'u1', { limit: 25 } as any);

      // take is pageSize + 1
      expect(mockSocialComment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 26 })
      );
      // only pageSize items surface
      expect(result.comments).toHaveLength(25);
      // cursor is the 25th (last returned) item, NOT the 26th
      expect(result.nextCursor).toBe(data[24].platformCreatedAt.toISOString());
      expect(result.nextCursorId).toBe(data[24].id);
    });

    it('matches the compound cursor predicate to timestamp/id ordering', async () => {
      const cursor = '2024-01-10T00:00:00.000Z';
      mockSocialComment.findMany.mockResolvedValue([]);

      await repository.getInbox('org1', 'u1', {
        cursor,
        cursorId: 'cursor-comment-id',
      });

      expect(mockSocialComment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            organizationId: 'org1',
            deletedAt: null,
            post: { deletedAt: null },
            OR: [
              { platformCreatedAt: { lt: new Date(cursor) } },
              { platformCreatedAt: new Date(cursor), id: { lt: 'cursor-comment-id' } },
            ],
          },
        })
      );
    });

    it('keeps the legacy timestamp-only predicate when cursorId is absent', async () => {
      const cursor = '2024-01-10T00:00:00.000Z';
      mockSocialComment.findMany.mockResolvedValue([]);

      await repository.getInbox('org1', 'u1', { cursor });

      expect(mockSocialComment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            organizationId: 'org1',
            deletedAt: null,
            post: { deletedAt: null },
            platformCreatedAt: { lt: new Date(cursor) },
          },
        })
      );
    });

    it('derives the cursor before priority display sorting', async () => {
      const data = rows(26).map((comment, index) => ({
        ...comment,
        priority: index === 0 ? 'high' : 'low',
      }));
      mockSocialComment.findMany.mockResolvedValue(data);

      const result = await repository.getInbox('org1', 'u1', {
        limit: 25,
        sortBy: 'priority',
      });

      expect(result.comments[0].id).toBe('c0');
      expect(result.nextCursor).toBe(data[24].platformCreatedAt.toISOString());
      expect(result.nextCursorId).toBe('c24');
    });

    it('clamps limit into [1,50]', async () => {
      mockSocialComment.findMany.mockResolvedValue([]);
      await repository.getInbox('org1', 'u1', { limit: 999 } as any);
      expect(mockSocialComment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 51 })
      );

      mockSocialComment.findMany.mockClear();
      await repository.getInbox('org1', 'u1', { limit: 0 } as any);
      expect(mockSocialComment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 2 })
      );
    });

    it('absent limit keeps the byte-identical 50/51 math', async () => {
      const data = rows(51);
      mockSocialComment.findMany.mockResolvedValue(data);

      const result = await repository.getInbox('org1', 'u1', {} as any);

      expect(mockSocialComment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 51 })
      );
      expect(result.comments).toHaveLength(50);
      expect(result.nextCursor).toBe(data[49].platformCreatedAt.toISOString());
    });

    it('no cursor when the result fits in one page', async () => {
      mockSocialComment.findMany.mockResolvedValue(rows(10));
      const result = await repository.getInbox('org1', 'u1', { limit: 25 } as any);
      expect(result.comments).toHaveLength(10);
      expect(result.nextCursor).toBeUndefined();
    });
  });

  describe('getInbox filters', () => {
    it('joins the brand filter through Post.brandId', async () => {
      mockSocialComment.findMany.mockResolvedValue([]);

      await repository.getInbox('org1', 'u1', { brandIds: ['brand1'] } as any);

      expect(mockSocialComment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            post: { deletedAt: null, brandId: { in: ['brand1'] } },
          }),
        })
      );
    });

    it('combines campaign and brand filters instead of overwriting one', async () => {
      mockSocialComment.findMany.mockResolvedValue([]);

      await repository.getInbox('org1', 'u1', {
        campaignIds: ['c-1'],
        brandIds: ['brand1'],
      } as any);

      expect(mockSocialComment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            post: {
              deletedAt: null,
              campaignId: { in: ['c-1'] },
              brandId: { in: ['brand1'] },
            },
          }),
        })
      );
    });

    it('includes the handler and the post brand in the inbox payload', async () => {
      mockSocialComment.findMany.mockResolvedValue([]);

      await repository.getInbox('org1', 'u1', {} as any);

      const call = mockSocialComment.findMany.mock.calls[0][0];
      expect(call.include.post.select.brand).toEqual({
        select: { id: true, name: true },
      });
      expect(call.include.handledBy.select.email).toBe(false);
    });

    it('includes handler email only when team-read access was established', async () => {
      mockSocialComment.findMany.mockResolvedValue([]);

      await repository.getInbox('org1', 'u1', {} as any, true);

      const call = mockSocialComment.findMany.mock.calls[0][0];
      expect(call.include.handledBy.select.email).toBe(true);
    });
  });

  describe('saved replies', () => {
    it('lists org-wide and brand-scoped replies when a brand is selected', async () => {
      await repository.getSavedReplies('org1', 'brand1');

      expect(mockSavedReply.findMany).toHaveBeenCalledWith({
        where: {
          organizationId: 'org1',
          deletedAt: null,
          OR: [{ brandId: null }, { brandId: 'brand1' }],
        },
        orderBy: [{ usageCount: 'desc' }, { createdAt: 'desc' }],
      });
    });

    it('lists only live replies for the org without a brand filter', async () => {
      await repository.getSavedReplies('org1');

      expect(mockSavedReply.findMany).toHaveBeenCalledWith({
        where: { organizationId: 'org1', deletedAt: null },
        orderBy: [{ usageCount: 'desc' }, { createdAt: 'desc' }],
      });
    });

    it('creates a reply with the creator and brand scope', async () => {
      mockSavedReply.create.mockResolvedValue({ id: 'sr1' });
      await repository.createSavedReply('org1', 'u1', {
        name: 'Shipping',
        content: 'Orders ship in 2 days.',
        brandId: 'brand1',
      });

      expect(mockSavedReply.create).toHaveBeenCalledWith({
        data: {
          organizationId: 'org1',
          createdById: 'u1',
          name: 'Shipping',
          content: 'Orders ship in 2 days.',
          brandId: 'brand1',
        },
      });
    });

    it('soft-deletes a saved reply', async () => {
      mockSavedReply.update.mockResolvedValue({ id: 'sr1' });
      await repository.deleteSavedReply('sr1', 'org1');

      expect(mockSavedReply.update).toHaveBeenCalledWith({
        where: { id: 'sr1', organizationId: 'org1' },
        data: { deletedAt: expect.any(Date) },
      });
    });
  });

  describe('getInbox assignee filter', () => {
    it('filters by the selected user UUID', async () => {
      const assigneeId = '123e4567-e89b-42d3-a456-426614174000';
      mockSocialComment.findMany.mockResolvedValue([]);

      await repository.getInbox('org1', 'u1', { assigneeId } as any);

      expect(mockSocialComment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ organizationId: 'org1', assigneeId }),
        })
      );
    });
  });

  describe('isOrganizationMember', () => {
    it('returns true when the user belongs to the organization', async () => {
      mockUserOrganization.findFirst.mockResolvedValue({ userId: 'u1' });

      await expect(repository.isOrganizationMember('u1', 'org1')).resolves.toBe(true);

      expect(mockUserOrganization.findFirst).toHaveBeenCalledWith({
        where: { userId: 'u1', organizationId: 'org1' },
        select: { userId: true },
      });
    });

    it('returns false when no membership exists', async () => {
      mockUserOrganization.findFirst.mockResolvedValue(null);

      await expect(repository.isOrganizationMember('u1', 'org1')).resolves.toBe(false);
    });
  });

  describe('getCommentById', () => {
    it('returns a single comment by id scoped to the organization', async () => {
      const comment = { id: 'c1', postId: 'p1', platformCommentId: 'pc1', organizationId: 'org1' };
      mockSocialComment.findFirst.mockResolvedValue(comment);

      const result = await repository.getCommentById('c1', 'org1');

      expect(mockSocialComment.findFirst).toHaveBeenCalledWith({
        where: {
          id: 'c1',
          organizationId: 'org1',
          deletedAt: null,
          post: { deletedAt: null },
        },
      });
      expect(result).toEqual(comment);
    });

    it('returns null when comment does not exist in the organization', async () => {
      mockSocialComment.findFirst.mockResolvedValue(null);

      const result = await repository.getCommentById('nonexistent', 'org1');

      expect(result).toBeNull();
    });
  });

  describe('updateCommentStatus', () => {
    it('updates the status scoped to the organization', async () => {
      mockSocialComment.update.mockResolvedValue({ id: 'c1', status: 'handled' });

      const result = await repository.updateCommentStatus('c1', 'org1', 'handled');

      expect(mockSocialComment.update).toHaveBeenCalledWith({
        where: { id: 'c1', organizationId: 'org1', deletedAt: null },
        data: { status: 'handled', handledAt: expect.any(Date) },
      });
      expect(result.status).toBe('handled');
    });

    it('records who handled it and when', async () => {
      mockSocialComment.update.mockResolvedValue({ id: 'c1', status: 'handled' });

      await repository.updateCommentStatus('c1', 'org1', 'handled', 'u1');

      expect(mockSocialComment.update).toHaveBeenCalledWith({
        where: { id: 'c1', organizationId: 'org1', deletedAt: null },
        data: {
          status: 'handled',
          handledAt: expect.any(Date),
          handledById: 'u1',
        },
      });
    });

    it('clears the handled audit fields when reopened', async () => {
      mockSocialComment.update.mockResolvedValue({ id: 'c1', status: 'needs_reply' });

      await repository.updateCommentStatus('c1', 'org1', 'needs_reply', 'u1');

      expect(mockSocialComment.update).toHaveBeenCalledWith({
        where: { id: 'c1', organizationId: 'org1', deletedAt: null },
        data: { status: 'needs_reply', handledAt: null, handledById: null },
      });
    });

    it('rejects cross-org updates', async () => {
      mockSocialComment.update.mockRejectedValue({ code: 'P2025' });

      await expect(
        repository.updateCommentStatus('c1', 'org2', 'handled')
      ).rejects.toBeDefined();
    });
  });

  describe('bulkMarkRead', () => {
    it('only flips comments still in needs_reply — never overwrites ignored/handled', async () => {
      mockSocialComment.updateMany.mockResolvedValue({ count: 2 });

      const result = await repository.bulkMarkRead(['c1', 'c2', 'c3'], 'org1');

      expect(mockSocialComment.updateMany).toHaveBeenCalledWith({
        where: {
          id: { in: ['c1', 'c2', 'c3'] },
          organizationId: 'org1',
          status: 'needs_reply',
          deletedAt: null,
          post: { deletedAt: null },
        },
        data: { status: 'handled', handledAt: expect.any(Date) },
      });
      expect(result).toEqual({ count: 2 });
    });

    it('records who marked the threads handled', async () => {
      mockSocialComment.updateMany.mockResolvedValue({ count: 1 });

      await repository.bulkMarkRead(['c1'], 'org1', 'u1');

      expect(mockSocialComment.updateMany).toHaveBeenCalledWith({
        where: {
          id: { in: ['c1'] },
          organizationId: 'org1',
          status: 'needs_reply',
          deletedAt: null,
          post: { deletedAt: null },
        },
        data: { status: 'handled', handledAt: expect.any(Date), handledById: 'u1' },
      });
    });

    it('is a no-op for an empty id list', async () => {
      await expect(repository.bulkMarkRead([], 'org1')).resolves.toEqual({ count: 0 });
      expect(mockSocialComment.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('getInboxUnreadCount', () => {
    it('is org-wide: counts non-own, non-deleted, not-handled comments for the org only', async () => {
      mockSocialComment.count.mockResolvedValue(7);

      await expect(repository.getInboxUnreadCount('org1')).resolves.toBe(7);
      expect(mockSocialComment.count).toHaveBeenCalledWith({
        where: { organizationId: 'org1', deletedAt: null, isOwn: false, status: { not: 'handled' }, post: { deletedAt: null } },
      });
      // The unused per-user parameter is gone from the signature.
      expect(repository.getInboxUnreadCount.length).toBe(1);
    });
  });

  describe('assignComment', () => {
    it('assigns the comment scoped to the organization', async () => {
      mockSocialComment.update.mockResolvedValue({ id: 'c1', assigneeId: 'u2' });

      const result = await repository.assignComment('c1', 'org1', 'u2');

      expect(mockSocialComment.update).toHaveBeenCalledWith({
        where: { id: 'c1', organizationId: 'org1', deletedAt: null },
        data: { assigneeId: 'u2' },
      });
      expect(result.assigneeId).toBe('u2');
    });

    it('clears the assignee scoped to the organization', async () => {
      mockSocialComment.update.mockResolvedValue({ id: 'c1', assigneeId: null });

      const result = await repository.assignComment('c1', 'org1', null);

      expect(mockSocialComment.update).toHaveBeenCalledWith({
        where: { id: 'c1', organizationId: 'org1', deletedAt: null },
        data: { assigneeId: null },
      });
      expect(result.assigneeId).toBeNull();
    });

    it('rejects cross-org assignments', async () => {
      mockSocialComment.update.mockRejectedValue({ code: 'P2025' });

      await expect(
        repository.assignComment('c1', 'org2', 'u2')
      ).rejects.toBeDefined();
    });
  });

  describe('upsertComment', () => {
    const commentData = {
      organizationId: 'org-1',
      postId: 'p1',
      integrationId: 'i1',
      platformCommentId: 'pc1',
      parentPlatformCommentId: undefined,
      authorId: 'a1',
      authorName: 'Author',
      authorUsername: 'author_user',
      authorPicture: 'https://pic.example.com/avatar.jpg',
      content: 'Test comment content',
      likeCount: 5,
      replyCount: 2,
      likedByMe: false,
      isOwn: true,
      platformCreatedAt: new Date('2024-01-01T12:00:00Z'),
      raw: '{"key":"value"}',
    };

    it('creates a new comment via upsert', async () => {
      const created = { id: 'new-id', ...commentData };
      mockSocialComment.upsert.mockResolvedValue(created);

      const result = await repository.upsertComment(commentData);

      expect(mockSocialComment.upsert).toHaveBeenCalledWith({
        where: {
          integrationId_platformCommentId: {
            integrationId: 'i1',
            platformCommentId: 'pc1',
          },
        },
        create: {
          ...commentData,
          likeCount: 5,
          replyCount: 2,
          likedByMe: false,
          isOwn: true,
        },
        update: {
          authorName: 'Author',
          authorUsername: 'author_user',
          authorPicture: 'https://pic.example.com/avatar.jpg',
          content: 'Test comment content',
          platformCreatedAt: new Date('2024-01-01T12:00:00Z'),
          likeCount: 5,
          replyCount: 2,
          likedByMe: false,
          isOwn: true,
          raw: '{"key":"value"}',
        },
      });
      expect(result).toEqual(created);
    });

    it('restores a soft-deleted comment only when an authoritative sync asks it to', async () => {
      const synced = { id: 'existing-id', ...commentData };
      mockSocialComment.upsert.mockResolvedValue(synced);

      await repository.upsertComment(commentData, { restoreDeleted: true });

      expect(mockSocialComment.upsert.mock.calls[0][0].update).toEqual(
        expect.objectContaining({ deletedAt: null }),
      );
    });

    it('corrects the stored platformCreatedAt when the provider returns a time', async () => {
      const providerTime = new Date('2023-12-31T09:30:00Z');
      mockSocialComment.upsert.mockResolvedValue({ id: 'existing-id' });

      await repository.upsertComment({
        organizationId: 'org-1',
        postId: 'p1',
        integrationId: 'i1',
        platformCommentId: 'pc1',
        authorId: 'a1',
        authorName: 'Author',
        content: 'Hello',
        platformCreatedAt: providerTime,
      });

      const call = mockSocialComment.upsert.mock.calls[0][0];
      expect(call.update).toMatchObject({ platformCreatedAt: providerTime });
    });

    it('keeps the stored platformCreatedAt when the provider returns no time', async () => {
      mockSocialComment.upsert.mockResolvedValue({ id: 'existing-id' });

      await repository.upsertComment({
        organizationId: 'org-1',
        postId: 'p1',
        integrationId: 'i1',
        platformCommentId: 'pc1',
        authorId: 'a1',
        authorName: 'Author',
        content: 'Hello',
        platformCreatedAt: undefined,
      });

      const call = mockSocialComment.upsert.mock.calls[0][0];
      expect(call.update).not.toHaveProperty('platformCreatedAt');
      // A first insert still needs a timestamp; the create branch stamps "now".
      expect(call.create.platformCreatedAt).toBeInstanceOf(Date);
    });

    it('updates an existing comment via upsert', async () => {
      const existing = { id: 'existing-id', ...commentData };
      mockSocialComment.upsert.mockResolvedValue(existing);

      const result = await repository.upsertComment(commentData);

      expect(result).toEqual(existing);
    });

    it('applies defaults for optional fields', async () => {
      const minimalData = {
        organizationId: 'org-1',
        postId: 'p1',
        integrationId: 'i1',
        platformCommentId: 'pc1',
        authorId: 'a1',
        authorName: 'Author',
        content: 'Hello',
        platformCreatedAt: new Date('2024-01-01'),
      } as any;

      mockSocialComment.upsert.mockResolvedValue({ id: 'new' });

      await repository.upsertComment(minimalData);

      expect(mockSocialComment.upsert).toHaveBeenCalledWith({
        where: {
          integrationId_platformCommentId: {
            integrationId: 'i1',
            platformCommentId: 'pc1',
          },
        },
        create: {
          ...minimalData,
          likeCount: 0,
          replyCount: 0,
          likedByMe: false,
          isOwn: false,
        },
        update: {
          authorName: 'Author',
          authorUsername: undefined,
          authorPicture: undefined,
          content: 'Hello',
          platformCreatedAt: new Date('2024-01-01'),
        },
      });
    });

    it('stores a replied-to parent on create and never re-parents in the update', async () => {
      const replyData = {
        ...commentData,
        parentPlatformCommentId: 'parent-1',
      };
      mockSocialComment.upsert.mockResolvedValue({
        id: 'reply-id',
        ...replyData,
        parentPlatformCommentId: 'parent-1',
      });

      await repository.upsertComment(replyData);

      const call = mockSocialComment.upsert.mock.calls[0][0];
      expect(call.create.parentPlatformCommentId).toBe('parent-1');
      expect(call.update).not.toHaveProperty('parentPlatformCommentId');
      expect(mockSocialComment.findFirst).not.toHaveBeenCalled();
      expect(mockSocialComment.update).not.toHaveBeenCalled();
    });

    it('fills a missing parent on an existing reply when the parent is a stored comment', async () => {
      const replyData = {
        ...commentData,
        parentPlatformCommentId: 'parent-1',
      };
      mockSocialComment.upsert.mockResolvedValue({
        id: 'reply-id',
        ...replyData,
        parentPlatformCommentId: null,
      });
      mockSocialComment.findFirst.mockResolvedValue({ id: 'parent-row' });

      await repository.upsertComment(replyData);

      expect(mockSocialComment.findFirst).toHaveBeenCalledWith({
        where: {
          organizationId: 'org-1',
          integrationId: 'i1',
          platformCommentId: 'parent-1',
          deletedAt: null,
        },
        select: { id: true },
      });
      expect(mockSocialComment.update).toHaveBeenCalledWith({
        where: { id: 'reply-id' },
        data: { parentPlatformCommentId: 'parent-1' },
      });
    });

    it('does not attach a top-level reply to a parent that is not a stored comment (the post itself)', async () => {
      const replyData = {
        ...commentData,
        parentPlatformCommentId: 'post-1',
      };
      mockSocialComment.upsert.mockResolvedValue({
        id: 'reply-id',
        ...replyData,
        parentPlatformCommentId: null,
      });
      mockSocialComment.findFirst.mockResolvedValue(null);

      await repository.upsertComment(replyData);

      expect(mockSocialComment.findFirst).toHaveBeenCalled();
      expect(mockSocialComment.update).not.toHaveBeenCalled();
    });

    it('does not clobber unspecified counts on a partial update (e.g. a like toggle)', async () => {
      const partial = {
        organizationId: 'org-1',
        postId: 'p1',
        integrationId: 'i1',
        platformCommentId: 'pc1',
        authorId: 'a1',
        authorName: 'Author',
        content: 'Hello',
        platformCreatedAt: new Date('2024-01-01'),
        likeCount: 7,
        likedByMe: true,
      } as any;

      mockSocialComment.upsert.mockResolvedValue({ id: 'new' });

      await repository.upsertComment(partial);

      const call = mockSocialComment.upsert.mock.calls[0][0];
      expect(call.update).toEqual({
        authorName: 'Author',
        authorUsername: undefined,
        authorPicture: undefined,
        content: 'Hello',
        platformCreatedAt: new Date('2024-01-01'),
        likeCount: 7,
        likedByMe: true,
      });
      expect(call.update).not.toHaveProperty('replyCount');
      expect(call.update).not.toHaveProperty('isOwn');
      expect(call.update).not.toHaveProperty('deletedAt');
      expect(call.update).not.toHaveProperty('parentPlatformCommentId');
    });

    it('marks an existing row as own when the sync proves it', async () => {
      mockSocialComment.upsert.mockResolvedValue({ id: 'new' });

      await repository.upsertComment({
        organizationId: 'org-1',
        postId: 'p1',
        integrationId: 'i1',
        platformCommentId: 'pc1',
        authorId: 'a1',
        authorName: 'Author',
        content: 'Hello',
        isOwn: true,
        platformCreatedAt: new Date('2024-01-01'),
      });

      const call = mockSocialComment.upsert.mock.calls[0][0];
      expect(call.update.isOwn).toBe(true);
    });

    it('never clears isOwn on an existing row', async () => {
      mockSocialComment.upsert.mockResolvedValue({ id: 'new' });

      await repository.upsertComment({
        organizationId: 'org-1',
        postId: 'p1',
        integrationId: 'i1',
        platformCommentId: 'pc1',
        authorId: 'a1',
        authorName: 'Author',
        content: 'Hello',
        isOwn: false,
        platformCreatedAt: new Date('2024-01-01'),
      });

      const call = mockSocialComment.upsert.mock.calls[0][0];
      expect(call.update).not.toHaveProperty('isOwn');
    });
  });

  describe('upsertCommentWithCreated', () => {
    const commentData = {
      organizationId: 'org-1',
      postId: 'p1',
      integrationId: 'i1',
      platformCommentId: 'pc1',
      authorId: 'a1',
      authorName: 'Author',
      content: 'Hello',
      platformCreatedAt: new Date('2024-01-01T12:00:00Z'),
    };

    it('reports created when this replica wins the unique insert', async () => {
      const created = { id: 'new-id', ...commentData };
      mockSocialComment.create.mockResolvedValue(created);

      const result = await repository.upsertCommentWithCreated(commentData);

      expect(mockSocialComment.create).toHaveBeenCalledWith({
        data: {
          ...commentData,
          likeCount: 0,
          replyCount: 0,
          likedByMe: false,
          isOwn: false,
        },
      });
      expect(result).toEqual({ comment: created, created: true });
      expect(mockSocialComment.upsert).not.toHaveBeenCalled();
    });

    it('falls back to the update path and reports not created on a unique race', async () => {
      mockSocialComment.create.mockRejectedValue({ code: 'P2002' });
      const existing = { id: 'existing-id', ...commentData };
      mockSocialComment.upsert.mockResolvedValue(existing);

      const result = await repository.upsertCommentWithCreated(commentData);

      expect(mockSocialComment.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            integrationId_platformCommentId: {
              integrationId: 'i1',
              platformCommentId: 'pc1',
            },
          },
        }),
      );
      expect(result).toEqual({ comment: existing, created: false });
    });

    it('rethrows non-unique create failures', async () => {
      mockSocialComment.create.mockRejectedValue(new Error('db down'));

      await expect(
        repository.upsertCommentWithCreated(commentData)
      ).rejects.toThrow('db down');
      expect(mockSocialComment.upsert).not.toHaveBeenCalled();
    });
  });

  describe('getKnownCommentIds', () => {
    it('matches the row unique key so a reply fetched by several posts is known, including soft-deleted rows', async () => {
      mockSocialComment.findMany.mockResolvedValue([
        { platformCommentId: 'old-1' },
      ]);

      const result = await repository.getKnownCommentIds(
        'integration-1',
        ['old-1', 'new-1'],
        'org1',
      );

      expect(mockSocialComment.findMany).toHaveBeenCalledWith({
        where: {
          organizationId: 'org1',
          integrationId: 'integration-1',
          platformCommentId: { in: ['old-1', 'new-1'] },
        },
        select: { platformCommentId: true },
      });
      expect(result).toEqual([{ platformCommentId: 'old-1' }]);
    });
  });

  describe('getActiveCommentIds', () => {
    it('returns id + platformCommentId + parent id for active comments of a post scoped to org', async () => {
      mockSocialComment.findMany.mockResolvedValue([
        { id: 'db-1', platformCommentId: 'c1', parentPlatformCommentId: null },
      ]);

      const result = await repository.getActiveCommentIds('p1', 'org1');

      expect(mockSocialComment.findMany).toHaveBeenCalledWith({
        where: { postId: 'p1', deletedAt: null, post: { organizationId: 'org1', deletedAt: null } },
        select: { id: true, platformCommentId: true, parentPlatformCommentId: true },
      });
      expect(result).toEqual([
        { id: 'db-1', platformCommentId: 'c1', parentPlatformCommentId: null },
      ]);
    });

    it('only returns comments written before the sync snapshot', async () => {
      const snapshotAt = new Date('2026-12-12T10:00:00.000Z');
      mockSocialComment.findMany.mockResolvedValue([]);

      await repository.getActiveCommentIds('p1', 'org1', snapshotAt);

      expect(mockSocialComment.findMany).toHaveBeenCalledWith({
        where: {
          postId: 'p1',
          deletedAt: null,
          post: { organizationId: 'org1', deletedAt: null },
          updatedAt: { lte: snapshotAt },
        },
        select: { id: true, platformCommentId: true, parentPlatformCommentId: true },
      });
    });
  });

  describe('getCommentQueueIntegrationIds', () => {
    const previousTelegramToken = process.env.TELEGRAM_TOKEN;

    afterEach(() => {
      if (previousTelegramToken === undefined) {
        delete process.env.TELEGRAM_TOKEN;
      } else {
        process.env.TELEGRAM_TOKEN = previousTelegramToken;
      }
    });

    it('matches every config with the same decrypted client id, across configs', async () => {
      delete process.env.TELEGRAM_TOKEN;
      mockOrgProviderConfiguration.findMany.mockResolvedValue([
        { id: 'cfg-a', clientId: AuthService.fixedEncryption('shared-bot') },
        { id: 'cfg-b', clientId: AuthService.fixedEncryption('shared-bot') },
        { id: 'cfg-other', clientId: AuthService.fixedEncryption('other-bot') },
      ]);
      mockIntegration.findMany.mockResolvedValue([{ id: 'i1' }, { id: 'i2' }]);

      const result = await repository.getCommentQueueIntegrationIds(
        'telegram',
        'shared-bot',
      );

      expect(mockOrgProviderConfiguration.findMany).toHaveBeenCalledWith({
        where: { identifier: 'telegram' },
        select: { id: true, clientId: true },
      });
      expect(mockIntegration.findMany).toHaveBeenCalledWith({
        where: {
          providerIdentifier: 'telegram',
          deletedAt: null,
          OR: [{ providerConfigId: { in: ['cfg-a', 'cfg-b'] } }],
        },
        select: { id: true },
      });
      expect(result).toEqual(['i1', 'i2']);
    });

    it('includes unbound integrations only when the drained token is the env token', async () => {
      process.env.TELEGRAM_TOKEN = 'env-bot';
      mockOrgProviderConfiguration.findMany.mockResolvedValue([
        { id: 'cfg-env', clientId: AuthService.fixedEncryption('env-bot') },
      ]);
      mockIntegration.findMany.mockResolvedValue([
        { id: 'i-bound' },
        { id: 'i-unbound' },
      ]);

      await repository.getCommentQueueIntegrationIds('telegram', 'env-bot');

      expect(mockIntegration.findMany).toHaveBeenCalledWith({
        where: {
          providerIdentifier: 'telegram',
          deletedAt: null,
          OR: [
            { providerConfigId: { in: ['cfg-env'] } },
            { providerConfigId: null },
          ],
        },
        select: { id: true },
      });
    });

    it('includes keyless config rows that fall back to the drained env token', async () => {
      process.env.TELEGRAM_TOKEN = 'env-bot';
      mockOrgProviderConfiguration.findMany.mockResolvedValue([
        { id: 'cfg-null', clientId: null },
        { id: 'cfg-empty', clientId: '' },
        { id: 'cfg-other', clientId: AuthService.fixedEncryption('byo-bot') },
      ]);
      mockIntegration.findMany.mockResolvedValue([{ id: 'i-keyless' }]);

      const result = await repository.getCommentQueueIntegrationIds(
        'telegram',
        'env-bot',
      );

      expect(mockIntegration.findMany).toHaveBeenCalledWith({
        where: {
          providerIdentifier: 'telegram',
          deletedAt: null,
          OR: [
            { providerConfigId: { in: ['cfg-null', 'cfg-empty'] } },
            { providerConfigId: null },
          ],
        },
        select: { id: true },
      });
      expect(result).toEqual(['i-keyless']);
    });

    it('excludes unbound integrations and keyless configs when the drained token is not the env token', async () => {
      process.env.TELEGRAM_TOKEN = 'env-bot';
      mockOrgProviderConfiguration.findMany.mockResolvedValue([
        { id: 'cfg-a', clientId: AuthService.fixedEncryption('byo-bot') },
        { id: 'cfg-empty', clientId: null },
      ]);
      mockIntegration.findMany.mockResolvedValue([{ id: 'i-bound' }]);

      await repository.getCommentQueueIntegrationIds('telegram', 'byo-bot');

      expect(mockIntegration.findMany).toHaveBeenCalledWith({
        where: {
          providerIdentifier: 'telegram',
          deletedAt: null,
          OR: [{ providerConfigId: { in: ['cfg-a'] } }],
        },
        select: { id: true },
      });
    });

    it('returns no candidates when no config or env token matches', async () => {
      delete process.env.TELEGRAM_TOKEN;
      mockOrgProviderConfiguration.findMany.mockResolvedValue([
        { id: 'cfg-a', clientId: AuthService.fixedEncryption('other-bot') },
      ]);

      await expect(
        repository.getCommentQueueIntegrationIds('telegram', 'shared-bot'),
      ).resolves.toEqual([]);
      expect(mockIntegration.findMany).not.toHaveBeenCalled();
    });

    it('skips config rows that cannot be decrypted', async () => {
      delete process.env.TELEGRAM_TOKEN;
      mockOrgProviderConfiguration.findMany.mockResolvedValue([
        { id: 'cfg-legacy', clientId: 'plaintext-token' },
        { id: 'cfg-a', clientId: AuthService.fixedEncryption('shared-bot') },
      ]);
      mockIntegration.findMany.mockResolvedValue([{ id: 'i1' }]);

      await repository.getCommentQueueIntegrationIds('telegram', 'shared-bot');

      expect(mockIntegration.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: [{ providerConfigId: { in: ['cfg-a'] } }],
          }),
        }),
      );
    });

    it('leaves the lookup unscoped when the bot token is unknown', async () => {
      mockIntegration.findMany.mockResolvedValue([{ id: 'i1' }]);

      await repository.getCommentQueueIntegrationIds('telegram', undefined);

      expect(mockOrgProviderConfiguration.findMany).not.toHaveBeenCalled();
      expect(mockIntegration.findMany).toHaveBeenCalledWith({
        where: {
          providerIdentifier: 'telegram',
          deletedAt: null,
        },
        select: { id: true },
      });
    });
  });

  describe('getPostsByCommentQueueTargets', () => {
    it('scopes candidate posts to the drained bot integrations', async () => {
      mockPost.findMany.mockResolvedValue([]);

      await repository.getPostsByCommentQueueTargets(
        'telegram',
        ['-1001'],
        ['42'],
        ['i1', 'i2'],
      );

      expect(mockPost.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            integrationId: { in: ['i1', 'i2'] },
          }),
        }),
      );
    });

    it('no-ops when the resolved candidate integration set is empty', async () => {
      expect(
        await repository.getPostsByCommentQueueTargets(
          'telegram',
          ['-1001'],
          ['42'],
          [],
        ),
      ).toEqual([]);

      expect(mockPost.findMany).not.toHaveBeenCalled();
    });

    it('decrypts tokens in memory and keeps only posts in the drained chats', async () => {
      mockPost.findMany.mockResolvedValue([
        {
          id: 'p1',
          releaseId: '42',
          integrationId: 'i1',
          organizationId: 'org1',
          integration: { token: AuthService.fixedEncryption('-1001') },
        },
        {
          id: 'p3',
          releaseId: '42',
          integrationId: 'i3',
          organizationId: 'org3',
          integration: { token: AuthService.fixedEncryption('-3003') },
        },
      ]);

      const result = await repository.getPostsByCommentQueueTargets(
        'telegram',
        ['-1001', '-2002'],
        ['42'],
      );

      // `Integration.token` is v2:-encrypted with a random IV, so the query
      // must not filter on it; matching happens after decryption.
      expect(mockPost.findMany).toHaveBeenCalledWith({
        where: {
          deletedAt: null,
          integration: {
            is: {
              providerIdentifier: 'telegram',
              deletedAt: null,
            },
          },
          OR: expect.arrayContaining([
            { releaseId: { in: ['42'] } },
            { releaseId: { startsWith: '42,' } },
            { releaseId: { endsWith: ',42' } },
            { releaseId: { contains: ',42,' } },
          ]),
        },
        select: {
          id: true,
          releaseId: true,
          integrationId: true,
          organizationId: true,
          integration: { select: { token: true } },
        },
      });
      expect(result).toEqual([
        {
          id: 'p1',
          releaseId: '42',
          integrationId: 'i1',
          organizationId: 'org1',
          integration: { token: '-1001' },
        },
      ]);
    });

    it('returns album posts whose compound release id includes an incoming message id', async () => {
      mockPost.findMany.mockResolvedValue([
        {
          id: 'album-1',
          releaseId: '42,43',
          integrationId: 'i1',
          organizationId: 'org1',
          integration: { token: AuthService.fixedEncryption('-1001') },
        },
        {
          id: 'other-album',
          releaseId: '142,44',
          integrationId: 'i1',
          organizationId: 'org1',
          integration: { token: AuthService.fixedEncryption('-1001') },
        },
      ]);

      const result = await repository.getPostsByCommentQueueTargets(
        'telegram',
        ['-1001'],
        ['43'],
      );

      expect(result).toEqual([
        {
          id: 'album-1',
          releaseId: '42,43',
          integrationId: 'i1',
          organizationId: 'org1',
          integration: { token: '-1001' },
        },
      ]);
      const where = mockPost.findMany.mock.calls[0][0].where;
      expect(where.OR).toEqual(
        expect.arrayContaining([
          { releaseId: { startsWith: '43,' } },
          { releaseId: { endsWith: ',43' } },
          { releaseId: { contains: ',43,' } },
        ]),
      );
    });

    it('skips rows whose token cannot be decrypted', async () => {
      mockPost.findMany.mockResolvedValue([
        {
          id: 'p1',
          releaseId: '42',
          integrationId: 'i1',
          organizationId: 'org1',
          integration: { token: 'not-encrypted' },
        },
        {
          id: 'p2',
          releaseId: '42',
          integrationId: 'i2',
          organizationId: 'org2',
          integration: { token: AuthService.fixedEncryption('-1001') },
        },
      ]);

      const result = await repository.getPostsByCommentQueueTargets(
        'telegram',
        ['-1001'],
        ['42'],
      );

      expect(result).toEqual([
        {
          id: 'p2',
          releaseId: '42',
          integrationId: 'i2',
          organizationId: 'org2',
          integration: { token: '-1001' },
        },
      ]);
    });

    it('no-ops on an empty chat or release id list', async () => {
      expect(
        await repository.getPostsByCommentQueueTargets('telegram', [], ['42']),
      ).toEqual([]);
      expect(
        await repository.getPostsByCommentQueueTargets('telegram', ['-1001'], []),
      ).toEqual([]);

      expect(mockPost.findMany).not.toHaveBeenCalled();
    });
  });

  describe('getCommentsByCommentQueueReplyTargets', () => {
    it('scopes candidate comments to the drained bot integrations', async () => {
      mockSocialComment.findMany.mockResolvedValue([]);

      await repository.getCommentsByCommentQueueReplyTargets(
        'telegram',
        ['-1001'],
        ['100'],
        ['i1', 'i2'],
      );

      expect(mockSocialComment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            platformCommentId: { in: ['100'] },
            integrationId: { in: ['i1', 'i2'] },
          }),
        }),
      );
    });

    it('no-ops when the resolved candidate integration set is empty', async () => {
      expect(
        await repository.getCommentsByCommentQueueReplyTargets(
          'telegram',
          ['-1001'],
          ['100'],
          [],
        ),
      ).toEqual([]);

      expect(mockSocialComment.findMany).not.toHaveBeenCalled();
    });

    it('matches a stored comment by its raw chat and ignores the same id in another chat', async () => {
      mockSocialComment.findMany.mockResolvedValue([
        {
          platformCommentId: '100',
          postId: 'p1',
          organizationId: 'org1',
          integrationId: 'i1',
          raw: JSON.stringify({ chat: { id: -1001 } }),
          post: { integration: { token: AuthService.fixedEncryption('-1001') } },
        },
        {
          platformCommentId: '100',
          postId: 'p2',
          organizationId: 'org2',
          integrationId: 'i2',
          raw: JSON.stringify({ chat: { id: -2002 } }),
          post: { integration: { token: AuthService.fixedEncryption('-2002') } },
        },
      ]);

      const result = await repository.getCommentsByCommentQueueReplyTargets(
        'telegram',
        ['-1001'],
        ['100'],
      );

      expect(mockSocialComment.findMany).toHaveBeenCalledWith({
        where: {
          platformCommentId: { in: ['100'] },
          post: {
            deletedAt: null,
            integration: {
              is: {
                providerIdentifier: 'telegram',
                deletedAt: null,
              },
            },
          },
        },
        select: {
          platformCommentId: true,
          postId: true,
          organizationId: true,
          integrationId: true,
          raw: true,
          post: {
            select: {
              integration: { select: { token: true } },
            },
          },
        },
      });
      // Message ids repeat across chats, so the same id in `-2002` must not be
      // attributed to a reply drained from `-1001`.
      expect(result).toEqual([
        {
          chatPlatformId: '-1001',
          platformCommentId: '100',
          postId: 'p1',
          organizationId: 'org1',
          integrationId: 'i1',
        },
      ]);
    });

    it('falls back to the connected chat for a legacy comment without raw', async () => {
      mockSocialComment.findMany.mockResolvedValue([
        {
          platformCommentId: '100',
          postId: 'p1',
          organizationId: 'org1',
          integrationId: 'i1',
          raw: null,
          post: { integration: { token: AuthService.fixedEncryption('-1001') } },
        },
        {
          platformCommentId: '100',
          postId: 'p2',
          organizationId: 'org2',
          integrationId: 'i2',
          raw: 'not-json',
          post: { integration: { token: 'not-encrypted' } },
        },
      ]);

      const result = await repository.getCommentsByCommentQueueReplyTargets(
        'telegram',
        ['-1001'],
        ['100'],
      );

      expect(result).toEqual([
        {
          chatPlatformId: '-1001',
          platformCommentId: '100',
          postId: 'p1',
          organizationId: 'org1',
          integrationId: 'i1',
        },
      ]);
    });

    it('no-ops on an empty chat or comment id list', async () => {
      expect(
        await repository.getCommentsByCommentQueueReplyTargets('telegram', [], ['100']),
      ).toEqual([]);
      expect(
        await repository.getCommentsByCommentQueueReplyTargets('telegram', ['-1001'], []),
      ).toEqual([]);

      expect(mockSocialComment.findMany).not.toHaveBeenCalled();
    });
  });

  describe('softDeleteCommentsByIds', () => {
    it('no-ops on an empty id list', async () => {
      const result = await repository.softDeleteCommentsByIds([], 'org-1');
      expect(mockSocialComment.updateMany).not.toHaveBeenCalled();
      expect(result).toEqual({ count: 0 });
    });

    it('soft-deletes only ids whose post belongs to the org', async () => {
      mockSocialComment.updateMany.mockResolvedValue({ count: 2 });

      const result = await repository.softDeleteCommentsByIds(
        ['db-2', 'db-3'],
        'org-1'
      );

      expect(mockSocialComment.updateMany).toHaveBeenCalledWith({
        where: {
          id: { in: ['db-2', 'db-3'] },
          post: { organizationId: 'org-1', deletedAt: null },
        },
        data: { deletedAt: expect.any(Date) },
      });
      expect(result).toEqual({ count: 2 });
    });

    it('re-checks the sync snapshot in the delete so concurrent writes survive', async () => {
      const snapshotAt = new Date('2026-12-12T10:00:00.000Z');
      mockSocialComment.updateMany.mockResolvedValue({ count: 1 });

      await repository.softDeleteCommentsByIds(
        ['db-2', 'db-3'],
        'org-1',
        snapshotAt,
      );

      expect(mockSocialComment.updateMany).toHaveBeenCalledWith({
        where: {
          id: { in: ['db-2', 'db-3'] },
          post: { organizationId: 'org-1', deletedAt: null },
          updatedAt: { lte: snapshotAt },
        },
        data: { deletedAt: expect.any(Date) },
      });
    });
  });

  describe('read state', () => {
    it('getReadState returns existing read state', async () => {
      const readState = {
        userId: 'u1',
        postId: 'p1',
        lastReadAt: new Date('2024-01-15'),
        lastReadCount: 10,
      };
      mockPostCommentRead.findUnique.mockResolvedValue(readState);

      const result = await repository.getReadState('u1', 'p1');

      expect(mockPostCommentRead.findUnique).toHaveBeenCalledWith({
        where: { userId_postId: { userId: 'u1', postId: 'p1' } },
      });
      expect(result).toEqual(readState);
    });

    it('getReadState returns null when no read state exists', async () => {
      mockPostCommentRead.findUnique.mockResolvedValue(null);

      const result = await repository.getReadState('u1', 'p1');

      expect(result).toBeNull();
    });

    it('upsertReadState creates a new read state', async () => {
      const now = new Date('2024-01-20T12:00:00Z');
      mockPostCommentRead.upsert.mockResolvedValue({
        userId: 'u1',
        postId: 'p1',
        lastReadAt: now,
        lastReadCount: 10,
      });

      const result = await repository.upsertReadState('u1', 'p1', now, 10);

      expect(mockPostCommentRead.upsert).toHaveBeenCalledWith({
        where: { userId_postId: { userId: 'u1', postId: 'p1' } },
        create: { userId: 'u1', postId: 'p1', lastReadAt: now, lastReadCount: 10 },
        update: { lastReadAt: now, lastReadCount: 10 },
      });
      expect(result).toEqual({
        userId: 'u1',
        postId: 'p1',
        lastReadAt: now,
        lastReadCount: 10,
      });
    });

    it('upsertReadState updates existing state without lastReadCount', async () => {
      const now = new Date('2024-01-20T12:00:00Z');
      mockPostCommentRead.upsert.mockResolvedValue({
        userId: 'u1',
        postId: 'p1',
        lastReadAt: now,
        lastReadCount: 0,
      });

      const result = await repository.upsertReadState('u1', 'p1', now);

      expect(mockPostCommentRead.upsert).toHaveBeenCalledWith({
        where: { userId_postId: { userId: 'u1', postId: 'p1' } },
        create: { userId: 'u1', postId: 'p1', lastReadAt: now, lastReadCount: 0 },
        update: { lastReadAt: now },
      });
      expect(result).toEqual({
        userId: 'u1',
        postId: 'p1',
        lastReadAt: now,
        lastReadCount: 0,
      });
    });
  });

  describe('countComments', () => {
    it('returns count of non-deleted comments for a post scoped to org', async () => {
      mockSocialComment.count.mockResolvedValue(7);

      const result = await repository.countComments('p1', 'org1');

      expect(mockSocialComment.count).toHaveBeenCalledWith({
        where: { postId: 'p1', deletedAt: null, post: { organizationId: 'org1', deletedAt: null } },
      });
      expect(result).toBe(7);
    });

    it('returns 0 when no comments exist', async () => {
      mockSocialComment.count.mockResolvedValue(0);

      const result = await repository.countComments('p1', 'org1');

      expect(result).toBe(0);
    });
  });

  describe('getUnreadCount', () => {
    it('counts non-own comments when no read state exists scoped to org', async () => {
      mockPostCommentRead.findUnique.mockResolvedValue(null);
      mockSocialComment.count.mockResolvedValue(3);

      const result = await repository.getUnreadCount('u1', 'p1', 'org1');

      expect(mockPostCommentRead.findUnique).toHaveBeenCalledWith({
        where: { userId_postId: { userId: 'u1', postId: 'p1' } },
      });
      expect(mockSocialComment.count).toHaveBeenCalledWith({
        where: {
          postId: 'p1',
          deletedAt: null,
          isOwn: false,
          post: { organizationId: 'org1', deletedAt: null },
        },
      });
      expect(result).toBe(3);
    });

    it('filters by createdAt after lastReadAt when read state exists scoped to org', async () => {
      const lastReadAt = new Date('2024-01-10T10:00:00Z');
      mockPostCommentRead.findUnique.mockResolvedValue({
        userId: 'u1',
        postId: 'p1',
        lastReadAt,
        lastReadCount: 5,
      });
      mockSocialComment.count.mockResolvedValue(2);

      const result = await repository.getUnreadCount('u1', 'p1', 'org1');

      expect(mockSocialComment.count).toHaveBeenCalledWith({
        where: {
          postId: 'p1',
          deletedAt: null,
          isOwn: false,
          createdAt: { gt: lastReadAt },
          post: { organizationId: 'org1', deletedAt: null },
        },
      });
      expect(result).toBe(2);
    });
  });

  describe('getPublishedPostsForSync', () => {
    it('excludes posts on disabled, deleted, credential-blocked, or comment-paused channels', async () => {
      await repository.getPublishedPostsForSync('org1', new Date('2024-01-01'));

      expect(mockPost.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            organizationId: 'org1',
            deletedAt: null,
            integration: {
              is: {
                disabled: false,
                deletedAt: null,
                refreshNeeded: false,
                commentsRefreshNeeded: false,
                inBetweenSteps: false,
              },
            },
          }),
        })
      );
    });

    it('pages with an id keyset when a cursor is given', async () => {
      await repository.getPublishedPostsForSync('org1', new Date('2024-01-01'), 'p50');

      expect(mockPost.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: { gt: 'p50' } }),
          take: 50,
          orderBy: { id: 'asc' },
        })
      );
      const query = mockPost.findMany.mock.calls[0][0];
      expect(query).not.toHaveProperty('cursor');
      expect(query).not.toHaveProperty('skip');
    });

    it('does not skip the next post when the cursor row leaves the filter mid-sweep', async () => {
      const channels: Record<
        string,
        {
          disabled: boolean;
          deletedAt: Date | null;
          refreshNeeded: boolean;
          commentsRefreshNeeded: boolean;
          inBetweenSteps: boolean;
        }
      > = {};
      const posts = Array.from({ length: 60 }, (_, index) => {
        const id = `p${String(index + 1).padStart(3, '0')}`;
        const integrationId = id === 'p050' ? 'channel-failing' : 'channel-healthy';
        channels[integrationId] ??= {
          disabled: false,
          deletedAt: null,
          refreshNeeded: false,
          commentsRefreshNeeded: false,
          inBetweenSteps: false,
        };
        return {
          id,
          organizationId: 'org1',
          releaseId: 'rel-1',
          publishDate: new Date('2024-02-01'),
          integrationId,
          integration: channels[integrationId],
        };
      });

      // Faithful enough to Prisma's cursor semantics for this query: filter,
      // then apply the id lower bound, then `skip`. When the cursor row itself
      // is filtered out, `skip: 1` drops the next matching row.
      mockPost.findMany.mockImplementation(
        ({ where, take, skip, cursor }: any) => {
          let rows = posts.filter((post) => {
            if (post.organizationId !== where.organizationId) return false;
            if (where.id?.gt && post.id <= where.id.gt) return false;
            if (where.releaseId?.not === null && post.releaseId === null) return false;
            if (where.publishDate?.gte && post.publishDate < where.publishDate.gte) {
              return false;
            }
            const integrationFilter = where.integration?.is;
            if (integrationFilter) {
              for (const [key, expected] of Object.entries(integrationFilter)) {
                if ((post.integration as any)[key] !== expected) return false;
              }
            }
            return true;
          });
          if (cursor) {
            rows = rows.filter((post) => post.id >= cursor.id);
          }
          if (skip) {
            rows = rows.slice(skip);
          }
          return Promise.resolve(rows.slice(0, take));
        }
      );

      const since = new Date('2024-01-01');
      const firstPage = await repository.getPublishedPostsForSync('org1', since);
      expect(firstPage).toHaveLength(50);
      expect(firstPage[firstPage.length - 1].id).toBe('p050');

      // The sweep's token refresh fails on the last post's channel, so that
      // channel (and its posts) leave the filter before the next page loads.
      channels['channel-failing'].refreshNeeded = true;

      const secondPage = await repository.getPublishedPostsForSync(
        'org1',
        since,
        firstPage[firstPage.length - 1].id
      );
      expect(secondPage.map((post) => post.id)).toEqual(
        Array.from({ length: 10 }, (_, index) => `p${String(index + 51).padStart(3, '0')}`)
      );
    });

    it('returns LinkedIn roots and X thread posts, but not LinkedIn comment children', async () => {
      const posts = [
        { id: 'linkedin-root', parentPostId: null, integration: { providerIdentifier: 'linkedin' } },
        { id: 'linkedin-comment', parentPostId: 'linkedin-root', integration: { providerIdentifier: 'linkedin' } },
        { id: 'x-root', parentPostId: null, integration: { providerIdentifier: 'x' } },
        { id: 'x-thread', parentPostId: 'x-root', integration: { providerIdentifier: 'x' } },
      ];
      mockPost.findMany.mockImplementation(async ({ where }: any) =>
        posts.filter((post) => {
          if (!where.OR) return true;
          return where.OR.some((clause: any) => {
            if (clause.parentPostId === null) return post.parentPostId === null;
            const notIn = clause.integration?.is?.providerIdentifier?.notIn;
            return post.parentPostId !== null && notIn &&
              !notIn.includes(post.integration.providerIdentifier);
          });
        })
      );

      const result = await repository.getPublishedPostsForSync(
        'org1',
        new Date('2024-01-01')
      );

      expect(result.map((post) => post.id)).toEqual([
        'linkedin-root',
        'x-root',
        'x-thread',
      ]);
    });

    it('returns decrypted integration access and refresh tokens', async () => {
      const encryptedToken = AuthService.fixedEncryption('decrypted-access-token');
      const encryptedRefreshToken = AuthService.fixedEncryption('decrypted-refresh-token');
      mockPost.findMany.mockResolvedValue([
        {
          id: 'post-1',
          integration: {
            token: encryptedToken,
            refreshToken: encryptedRefreshToken,
          },
        },
      ]);

      const posts = await repository.getPublishedPostsForSync(
        'org1',
        new Date('2024-01-01'),
      );

      expect(encryptedToken).toMatch(/^v2:/);
      expect(encryptedRefreshToken).toMatch(/^v2:/);
      expect(posts).toEqual([
        {
          id: 'post-1',
          integration: {
            token: 'decrypted-access-token',
            refreshToken: 'decrypted-refresh-token',
          },
        },
      ]);
    });

    it('keeps Facebook comment children in comment sync so replies are polled', async () => {
      const posts = [
        { id: 'facebook-root', parentPostId: null, integration: { providerIdentifier: 'facebook' } },
        { id: 'facebook-comment', parentPostId: 'facebook-root', integration: { providerIdentifier: 'facebook' } },
        { id: 'x-root', parentPostId: null, integration: { providerIdentifier: 'x' } },
        { id: 'x-thread', parentPostId: 'x-root', integration: { providerIdentifier: 'x' } },
      ];
      mockPost.findMany.mockImplementation(async ({ where }: any) =>
        posts.filter((post) => {
          if (!where.OR) return true;
          return where.OR.some((clause: any) => {
            if (clause.parentPostId === null) return post.parentPostId === null;
            const notIn = clause.integration?.is?.providerIdentifier?.notIn;
            return post.parentPostId !== null && notIn &&
              !notIn.includes(post.integration.providerIdentifier);
          });
        })
      );

      const result = await repository.getPublishedPostsForSync(
        'org1',
        new Date('2024-01-01')
      );

      expect(result.map((post) => post.id)).toEqual([
        'facebook-root',
        'facebook-comment',
        'x-root',
        'x-thread',
      ]);
    });
  });
  describe('soft-deleted post isolation', () => {
  it('filters the inbox by Post.deletedAt even without a campaign filter', async () => {
    await repository.getInbox('org1', 'u1', { limit: 1 } as any);

    expect(mockSocialComment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ post: { deletedAt: null } }),
      })
    );
  });

  it('filters unclassified comment reads by Post.deletedAt', async () => {
    await repository.getUnclassifiedComments('org1', 'p1');

    expect(mockSocialComment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          post: { organizationId: 'org1', deletedAt: null },
        }),
      })
    );
  });

  it('excludes soft-deleted posts from comment digests', async () => {
    const since = new Date('2024-01-01');
    await repository.getPostsForCommentDigest('org1', since);
    expect(mockPost.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ deletedAt: null }),
      })
    );
  });

  it('counts the full unhandled digest backlog beyond the display cap', async () => {
    const cutoff = new Date('2024-01-01');

    await repository.getPostsForCommentDigest('org1', cutoff);

    const query = mockPost.findMany.mock.calls[0][0];
    const commentWhere = {
      createdAt: { gt: cutoff },
      isOwn: false,
      status: 'needs_reply',
      deletedAt: null,
    };
    expect(query.where.socialComments.some).toEqual(commentWhere);
    expect(query.include.socialComments).toEqual({
      where: commentWhere,
      orderBy: { createdAt: 'desc' },
      take: 5,
    });
    expect(query.include._count).toEqual({
      select: { socialComments: { where: commentWhere } },
    });
  });

  it('excludes soft-deleted posts from provider sync selection', async () => {
    await repository.getPublishedPostsForSync('org1', new Date('2024-01-01'));

    expect(mockPost.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ deletedAt: null }),
      })
    );
  });

  it('filters the campaign comment count by Post.deletedAt', async () => {
    mockSocialComment.count.mockResolvedValue(2);

    const result = await repository.countByCampaign('org1', 'campaign1');

    expect(mockSocialComment.count).toHaveBeenCalledWith({
      where: {
        organizationId: 'org1',
        deletedAt: null,
        post: { campaignId: 'campaign1', deletedAt: null },
      },
    });
    expect(result).toBe(2);
  });
  });
});
