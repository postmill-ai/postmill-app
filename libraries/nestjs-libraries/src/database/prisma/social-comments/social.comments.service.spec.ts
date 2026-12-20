import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  BadRequestException,
  ConflictException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createHash } from 'crypto';

function replyIdempotencyFingerprint(
  route: 'add-comment' | 'reply-to-comment',
  postId: string,
  message: string,
  commentId?: string,
) {
  return createHash('sha256')
    .update(
      JSON.stringify({
        route,
        postId,
        commentId: commentId ?? null,
        message,
      }),
    )
    .digest('hex');
}

const { mockRedisSet, mockRedisDel, mockRedisGet, mockAcquireLock, mockReleaseLock } =
  vi.hoisted(() => ({
    mockRedisSet: vi.fn(),
    mockRedisDel: vi.fn(),
    mockRedisGet: vi.fn(),
    mockAcquireLock: vi.fn(),
    mockReleaseLock: vi.fn(),
  }));

vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: { set: mockRedisSet, del: mockRedisDel, get: mockRedisGet },
}));

vi.mock('@postmill-ai/nestjs-libraries/redis/redis-lock', () => ({
  acquireLockWithOwner: mockAcquireLock,
  releaseLock: mockReleaseLock,
}));

import {
  ChannelReconnectRequiredException,
  SocialCommentsService,
} from './social.comments.service';
import { AI_MODEL_CATEGORIES } from '@postmill-ai/nestjs-libraries/ai/defaults/default-categories';
import { GuardrailViolation } from '@postmill-ai/nestjs-libraries/ai/governance/errors';
import {
  BadBody,
  NotEnoughScopes,
  RefreshToken,
} from '@postmill-ai/nestjs-libraries/integrations/social.abstract';
import { ChannelEgressService } from '@postmill-ai/nestjs-libraries/vpn/channel-egress.service';
import { getVpnDispatcher } from '@postmill-ai/nestjs-libraries/vpn/vpn.context';
import {
  SocialCommentAmbiguousError,
  SocialCommentPartialError,
  SocialRateLimitError,
} from '@postmill-ai/provider-kernel';
import dayjs from 'dayjs';

describe('SocialCommentsService — controller-moved logic', () => {
  let service: SocialCommentsService;
  let guardrails: { checkOutput: ReturnType<typeof vi.fn> };
  let repository: any;
  let postsService: any;
  let integrationManager: any;
  let rolesService: any;

  const mockOrg = { id: 'org-1', name: 'Test Org' } as any;
  const mockUser = { id: 'user-1', name: 'Test User' } as any;

  beforeEach(() => {
    vi.clearAllMocks();
    mockRedisSet.mockResolvedValue('OK');
    mockRedisGet.mockResolvedValue(null);
    mockRedisDel.mockResolvedValue(1);
    mockAcquireLock.mockResolvedValue('lease-owner');
    mockReleaseLock.mockResolvedValue(undefined);

    guardrails = {
      checkOutput: vi.fn().mockImplementation((m: string) => Promise.resolve(m)),
    };

    repository = {
      getInbox: vi.fn().mockResolvedValue({ comments: [], nextCursor: undefined }),
      getCommentById: vi.fn(),
      createSavedReply: vi.fn(),
      updateSavedReply: vi.fn(),
    };

    postsService = {};
    integrationManager = {
      getSocialProviderName: vi.fn().mockReturnValue('X'),
    };
    rolesService = {
      canReadTeam: vi.fn().mockResolvedValue(false),
    };

    service = new SocialCommentsService(
      repository,
      postsService,
      integrationManager,
      {},
      {},
      {},
      {},
      guardrails as any,
      { getBrand: vi.fn() } as any,
      undefined,
      undefined,
      undefined,
      rolesService
    );
  });

  describe('getInbox', () => {
    it('adds the platform display name to each post integration', async () => {
      repository.getInbox.mockResolvedValue({
        comments: [
          {
            id: 'comment-1',
            post: {
              id: 'post-1',
              integration: { name: 'Postmill', providerIdentifier: 'x' },
            },
          },
        ],
        nextCursor: undefined,
      });

      const result = await service.getInbox('org-1', 'user-1', {});

      expect(result.comments[0].post.integration).toMatchObject({
        name: 'Postmill',
        providerIdentifier: 'x',
        providerName: 'X',
      });
    });

    it('marks an inbox comment unlikeable when its pinned provider cannot like comments', async () => {
      repository.getInbox.mockResolvedValue({
        comments: [
          {
            id: 'comment-1',
            post: {
              id: 'post-1',
              integration: {
                name: 'Hashnode',
                providerIdentifier: 'hashnode',
                providerVersion: 'v1',
              },
            },
          },
        ],
        nextCursor: undefined,
      });
      integrationManager.getSocialIntegrationUnchecked = vi.fn().mockReturnValue({
        commentsCapabilities: { read: true, reply: true, like: false },
      });

      const result = await service.getInbox('org-1', 'user-1', {});

      expect(result.comments[0].canLike).toBe(false);
      expect(integrationManager.getSocialIntegrationUnchecked).toHaveBeenCalledWith(
        'hashnode',
        'v1',
      );
    });

    it('omits handledBy email for callers without team-read permission', async () => {
      repository.getInbox.mockResolvedValue({
        comments: [
          {
            id: 'comment-1',
            handledBy: {
              id: 'user-2',
              email: 'private@example.com',
              profile: { name: null },
            },
          },
        ],
        nextCursor: undefined,
      });

      const result = await service.getInbox('org-1', 'user-1', {});

      expect(repository.getInbox).toHaveBeenCalledWith('org-1', 'user-1', {}, false);
      expect(result.comments[0].handledBy).toEqual({
        id: 'user-2',
        profile: { name: null },
      });
      expect(JSON.stringify(result)).not.toContain('private@example.com');
    });

    it('retains handledBy email for callers with team-read permission', async () => {
      rolesService.canReadTeam.mockResolvedValue(true);
      repository.getInbox.mockResolvedValue({
        comments: [
          {
            id: 'comment-1',
            handledBy: {
              id: 'user-2',
              email: 'team@example.com',
              profile: { name: null },
            },
          },
        ],
        nextCursor: undefined,
      });

      const result = await service.getInbox('org-1', 'user-1', {});

      expect(repository.getInbox).toHaveBeenCalledWith('org-1', 'user-1', {}, true);
      expect(result.comments[0].handledBy).toHaveProperty('email', 'team@example.com');
    });
  });

  describe('comment likes capability', () => {
    const post = {
      id: 'post-1',
      organizationId: 'org-1',
      integrationId: 'integration-1',
      releaseId: 'release-1',
      integration: {
        id: 'integration-1',
        organizationId: 'org-1',
        providerIdentifier: 'tiktok',
        providerVersion: 'v1',
        providerConfigId: null,
        internalId: 'internal-1',
        token: 'token',
        tokenExpiration: null,
      },
    } as any;

    beforeEach(() => {
      postsService.getPostById = vi.fn().mockResolvedValue(post);
      repository.getComments = vi.fn().mockResolvedValue([]);
      repository.getUnreadCount = vi.fn().mockResolvedValue(0);
      repository.getCommentById = vi.fn().mockResolvedValue({
        id: 'comment-1',
        postId: 'post-1',
        integrationId: 'integration-1',
        platformCommentId: 'platform-1',
        authorId: 'author-1',
        authorName: 'Author',
        likeCount: 0,
        platformCreatedAt: new Date(),
      });
      repository.upsertComment = vi.fn();
    });

    it('tells the post-detail UI when the provider cannot like comments', async () => {
      integrationManager.getSocialIntegrationUnchecked = vi.fn().mockReturnValue({
        commentsCapabilities: { read: true, reply: true, like: false },
      });

      await expect(
        service.getComments('org-1', 'user-1', 'post-1'),
      ).resolves.toMatchObject({ canLike: false });
    });

    it('keeps likes enabled when the provider supports them', async () => {
      integrationManager.getSocialIntegrationUnchecked = vi.fn().mockReturnValue({
        commentsCapabilities: { read: true, reply: true, like: true },
      });

      await expect(
        service.getComments('org-1', 'user-1', 'post-1'),
      ).resolves.toMatchObject({ canLike: true });
    });

    it('keeps likes disabled when the provider is missing a like capability', async () => {
      integrationManager.getSocialIntegrationUnchecked = vi.fn().mockReturnValue({
        likeComment: vi.fn(),
      });

      await expect(
        service.getComments('org-1', 'user-1', 'post-1'),
      ).resolves.toMatchObject({ canLike: false });
    });

    it('rejects an unsupported like without calling the adapter or persisting state', async () => {
      const likeComment = vi.fn();
      integrationManager.getSocialIntegrationUnchecked = vi.fn().mockReturnValue({
        commentsCapabilities: { read: true, reply: true, like: false },
        likeComment,
      });

      await expect(
        service.likeComment('org-1', 'user-1', 'post-1', 'comment-1', true),
      ).rejects.toThrow('Liking comments is not supported for this channel');

      expect(likeComment).not.toHaveBeenCalled();
      expect(repository.upsertComment).not.toHaveBeenCalled();
    });

    it('rejects a provider that cannot like comments and exposes no adapter method', async () => {
      integrationManager.getSocialIntegrationUnchecked = vi.fn().mockReturnValue({
        commentsCapabilities: { read: true, reply: true, like: false },
      });

      await expect(
        service.likeComment('org-1', 'user-1', 'post-1', 'comment-1', true),
      ).rejects.toThrow('Liking comments is not supported for this channel');

      expect(repository.upsertComment).not.toHaveBeenCalled();
    });
  });

  describe('getCommentReplyCapability', () => {
    const post = {
      releaseId: 'release-1',
      integration: {
        providerIdentifier: 'devto',
        providerVersion: 'v1',
        name: 'My Dev.to blog',
      },
    } as any;

    it('reports unsupported when the provider advertises reply:false', async () => {
      postsService.getPostById = vi.fn().mockResolvedValue(post);
      integrationManager.getSocialIntegrationUnchecked = vi.fn().mockReturnValue({
        name: 'Dev.to',
        replyToComment: vi.fn(),
        commentsCapabilities: { read: true, reply: false, like: false },
      });
      integrationManager.getSocialProviderName = vi.fn().mockReturnValue('Dev.to');

      await expect(service.getCommentReplyCapability('org-1', 'post-1')).resolves.toEqual({
        canReply: false,
        channelName: 'Dev.to',
      });
    });

    it('reports unsupported when the provider has no replyToComment method', async () => {
      postsService.getPostById = vi.fn().mockResolvedValue(post);
      integrationManager.getSocialIntegrationUnchecked = vi.fn().mockReturnValue({
        name: 'Dev.to',
        commentsCapabilities: { read: true, reply: true, like: false },
      });
      integrationManager.getSocialProviderName = vi.fn().mockReturnValue('Dev.to');

      await expect(service.getCommentReplyCapability('org-1', 'post-1')).resolves.toEqual({
        canReply: false,
        channelName: 'Dev.to',
      });
    });

    it('reports supported when the provider can reply', async () => {
      postsService.getPostById = vi.fn().mockResolvedValue(post);
      integrationManager.getSocialIntegrationUnchecked = vi.fn().mockReturnValue({
        name: 'X',
        replyToComment: vi.fn(),
        commentsCapabilities: { read: true, reply: true, like: true },
      });
      integrationManager.getSocialProviderName = vi.fn().mockReturnValue('X');

      await expect(service.getCommentReplyCapability('org-1', 'post-1')).resolves.toEqual({
        canReply: true,
        channelName: 'X',
      });
    });

    it('reports unsupported while comment sync is paused for missing scopes', async () => {
      postsService.getPostById = vi.fn().mockResolvedValue({
        ...post,
        integration: { ...post.integration, commentsRefreshNeeded: true },
      });
      integrationManager.getSocialIntegrationUnchecked = vi.fn().mockReturnValue({
        name: 'X',
        replyToComment: vi.fn(),
        commentsCapabilities: { read: true, reply: true, like: true },
      });
      integrationManager.getSocialProviderName = vi.fn().mockReturnValue('X');

      await expect(service.getCommentReplyCapability('org-1', 'post-1')).resolves.toEqual({
        canReply: false,
        channelName: 'X',
      });
    });
  });

  describe('reply dispatch capability', () => {
    it('refuses replyToComment with a machine-readable unsupported code', async () => {
      const provider = {
        replyToComment: vi.fn(),
        commentsCapabilities: { read: true, reply: false, like: false },
      };
      repository.getCommentById = vi
        .fn()
        .mockResolvedValue({ postId: 'post-1', platformCommentId: 'platform-1' });
      postsService.getPostById = vi.fn().mockResolvedValue({
        releaseId: 'release-1',
        integration: { providerIdentifier: 'devto', providerVersion: 'v1' },
      });
      integrationManager.getSocialIntegrationUnchecked = vi.fn().mockReturnValue(provider);

      await expect(
        service.replyToComment('org-1', 'user-1', 'post-1', 'comment-1', 'hi')
      ).rejects.toMatchObject({
        response: { code: 'comment_reply_unsupported' },
      });
      expect(provider.replyToComment).not.toHaveBeenCalled();
    });
  });

  describe('likeComment', () => {
    it('refuses a legacy LinkedIn reply when the channel cannot like comments', async () => {
      repository.getCommentById.mockResolvedValue({
        id: 'comment-1',
        postId: 'post-1',
        platformCommentId: 'urn:li:share:parent',
      });
      const localPostsService = {
        getPostById: vi.fn().mockResolvedValue({
          id: 'post-1',
          releaseId: 'urn:li:share:parent',
          integration: {
            providerIdentifier: 'linkedin',
            providerVersion: 'v1',
            organizationId: 'org-1',
            providerConfigId: null,
          },
        }),
      };
      const localIntegrationManager = {
        getSocialIntegrationUnchecked: vi.fn().mockReturnValue({
          commentsCapabilities: { read: true, reply: true, like: true },
        }),
      };
      const localService = new SocialCommentsService(
        repository,
        localPostsService as any,
        localIntegrationManager as any,
        {},
        {},
        {},
        {},
        guardrails as any,
        { getBrand: vi.fn() } as any,
        undefined,
        undefined
      );

      await expect(
        localService.likeComment('org-1', 'user-1', 'post-1', 'comment-1', true)
      ).rejects.toMatchObject({
        response: {
          code: 'legacy_linkedin_comment_id',
          message: expect.stringContaining("can't be liked on LinkedIn"),
        },
      });
      expect(
        localIntegrationManager.getSocialIntegrationUnchecked
      ).toHaveBeenCalledTimes(1);
    });
  });

  describe('likeComment', () => {
    const legacyComment = {
      id: 'comment-1',
      postId: 'post-1',
      integrationId: 'integration-1',
      platformCommentId: 'urn:li:share:parent',
      authorId: 'person-1',
      authorName: 'Postmill',
      content: 'Legacy reply',
      likeCount: 0,
      isOwn: true,
      platformCreatedAt: new Date('2024-01-01T00:00:00.000Z'),
    };
    const linkedinPost = {
      id: 'post-1',
      releaseId: 'urn:li:share:parent',
      integration: {
        providerIdentifier: 'linkedin',
        providerVersion: 'v1',
        organizationId: 'org-1',
        providerConfigId: null,
        internalId: 'person-1',
        token: 'token',
        tokenExpiration: null,
      },
    };

    const buildLikeService = (provider: any, egress?: ChannelEgressService) => {
      const localIntegrationManager = {
        getSocialIntegrationUnchecked: vi.fn().mockReturnValue({
          commentsCapabilities: { read: true, reply: true, like: true },
          ...provider,
        }),
        requireClientInformation: vi.fn().mockResolvedValue(undefined),
      };
      const localService = new SocialCommentsService(
        repository,
        { getPostById: vi.fn().mockResolvedValue(linkedinPost) } as any,
        localIntegrationManager as any,
        {},
        {},
        {},
        {},
        guardrails as any,
        { getBrand: vi.fn() } as any,
        undefined,
        undefined,
        egress
      );
      return { localService, localIntegrationManager };
    };

    it('resolves a legacy own reply by author and text before liking it', async () => {
      repository.getCommentById.mockResolvedValue(legacyComment);
      repository.upsertComment = vi.fn().mockResolvedValue({});
      const provider = {
        fetchComments: vi.fn().mockResolvedValue({
          comments: [
            {
              platformCommentId: '456',
              author: { id: 'urn:li:person:person-1', username: 'person-1' },
              content: 'Legacy reply',
            },
          ],
        }),
        likeComment: vi.fn().mockResolvedValue({ liked: true }),
      };
      const { localService } = buildLikeService(provider);

      await expect(
        localService.likeComment('org-1', 'user-1', 'post-1', 'comment-1', true)
      ).resolves.toEqual({ liked: true });
      expect(provider.likeComment).toHaveBeenCalledWith(
        'person-1',
        'token',
        'urn:li:share:parent',
        '456',
        true,
        linkedinPost.integration,
        undefined
      );
    });

    it('runs the legacy lookup and the like on the channel VPN dispatcher', async () => {
      const dispatcher = { id: 'vpn-dispatcher' } as any;
      let fetchSeen: unknown;
      let likeSeen: unknown;
      repository.getCommentById.mockResolvedValue(legacyComment);
      repository.upsertComment = vi.fn().mockResolvedValue({});
      const provider = {
        fetchComments: vi.fn().mockImplementation(async () => {
          fetchSeen = getVpnDispatcher();
          return {
            comments: [
              {
                platformCommentId: '456',
                author: { id: 'urn:li:person:person-1', username: 'person-1' },
                content: 'Legacy reply',
              },
            ],
          };
        }),
        likeComment: vi.fn().mockImplementation(async () => {
          likeSeen = getVpnDispatcher();
          return { liked: true };
        }),
      };
      const egress = new ChannelEgressService(
        {
          getVpnSelectionForIntegration: vi.fn().mockResolvedValue({
            identifier: 'custom-proxy',
            regionId: 'region-1',
            vpnVersion: 'v1',
          }),
        } as any,
        {
          resolveProxyForChannel: vi
            .fn()
            .mockResolvedValue({ region: { id: 'region-1' } }),
        } as any,
        { get: vi.fn().mockReturnValue(dispatcher) } as any
      );
      const { localService } = buildLikeService(provider, egress);

      await expect(
        localService.likeComment('org-1', 'user-1', 'post-1', 'comment-1', true)
      ).resolves.toEqual({ liked: true });
      expect(fetchSeen).toBe(dispatcher);
      expect(likeSeen).toBe(dispatcher);
      expect(getVpnDispatcher()).toBeUndefined();
    });

    it('does not resolve another author\'s identical reply', async () => {
      repository.getCommentById.mockResolvedValue(legacyComment);
      repository.upsertComment = vi.fn();
      const provider = {
        fetchComments: vi.fn().mockResolvedValue({
          comments: [
            {
              platformCommentId: 'comment-someone-else',
              author: { id: 'urn:li:person:someone-else', username: 'someone-else' },
              content: 'Legacy reply',
            },
          ],
        }),
        likeComment: vi.fn(),
      };
      const { localService } = buildLikeService(provider);

      await expect(
        localService.likeComment('org-1', 'user-1', 'post-1', 'comment-1', true)
      ).rejects.toMatchObject({
        response: {
          code: 'legacy_linkedin_comment_id',
          message: expect.stringContaining("can't be liked on LinkedIn"),
        },
      });
      expect(provider.likeComment).not.toHaveBeenCalled();
      expect(repository.upsertComment).not.toHaveBeenCalled();
    });

    it('keeps refusing a legacy reply without a unique author-and-text match', async () => {
      repository.getCommentById.mockResolvedValue(legacyComment);
      repository.upsertComment = vi.fn();
      const provider = {
        fetchComments: vi.fn().mockResolvedValue({
          comments: [
            {
              platformCommentId: 'comment-someone-else',
              author: { id: 'urn:li:person:someone-else', username: 'someone-else' },
              content: 'Legacy reply',
            },
            {
              platformCommentId: 'comment-duplicate-1',
              author: { id: 'urn:li:person:person-1', username: 'person-1' },
              content: 'Legacy reply',
            },
            {
              platformCommentId: 'comment-duplicate-2',
              author: { id: 'urn:li:person:person-1', username: 'person-1' },
              content: 'Legacy reply',
            },
          ],
        }),
        likeComment: vi.fn(),
      };
      const { localService } = buildLikeService(provider);

      await expect(
        localService.likeComment('org-1', 'user-1', 'post-1', 'comment-1', true)
      ).rejects.toMatchObject({
        response: {
          code: 'legacy_linkedin_comment_id',
          message: expect.stringContaining("can't be liked on LinkedIn"),
        },
      });
      expect(provider.likeComment).not.toHaveBeenCalled();
      expect(repository.upsertComment).not.toHaveBeenCalled();
    });

    it('refuses a legacy own reply when the remote comment sweep is incomplete', async () => {
      repository.getCommentById.mockResolvedValue(legacyComment);
      repository.upsertComment = vi.fn();
      const provider = {
        fetchComments: vi.fn().mockResolvedValue({
          comments: [
            {
              platformCommentId: '456',
              author: { id: 'urn:li:person:person-1', username: 'person-1' },
              content: 'Legacy reply',
            },
          ],
          complete: false,
        }),
        likeComment: vi.fn(),
      };
      const { localService } = buildLikeService(provider);

      await expect(
        localService.likeComment('org-1', 'user-1', 'post-1', 'comment-1', true)
      ).rejects.toMatchObject({
        response: {
          code: 'legacy_linkedin_comment_id',
          message: expect.stringContaining("can't be liked on LinkedIn"),
        },
      });
      expect(provider.likeComment).not.toHaveBeenCalled();
      expect(repository.upsertComment).not.toHaveBeenCalled();
    });

    it('refuses a legacy reply that is not our own without fetching remote comments', async () => {
      repository.getCommentById.mockResolvedValue({ ...legacyComment, isOwn: false });
      repository.upsertComment = vi.fn();
      const provider = {
        fetchComments: vi.fn(),
        likeComment: vi.fn(),
      };
      const { localService } = buildLikeService(provider);

      await expect(
        localService.likeComment('org-1', 'user-1', 'post-1', 'comment-1', true)
      ).rejects.toMatchObject({
        response: {
          code: 'legacy_linkedin_comment_id',
          message: expect.stringContaining("can't be liked on LinkedIn"),
        },
      });
      expect(provider.fetchComments).not.toHaveBeenCalled();
      expect(provider.likeComment).not.toHaveBeenCalled();
      expect(repository.upsertComment).not.toHaveBeenCalled();
    });
  });

  describe('parseInboxFilters', () => {
    it('accepts a valid status', () => {
      const result = service.parseInboxFilters({ status: 'needs_reply' } as any);
      expect(result.status).toBe('needs_reply');
    });

    it('rejects an invalid status', () => {
      expect(() => service.parseInboxFilters({ status: 'invalid' } as any)).toThrow(
        BadRequestException
      );
    });

    it('accepts a real user UUID as assigneeId', () => {
      const assigneeId = '123e4567-e89b-42d3-a456-426614174000';
      const result = service.parseInboxFilters({ assigneeId } as any);
      expect(result.assigneeId).toBe(assigneeId);
    });

    it('rejects malformed assigneeId values', () => {
      expect(() =>
        service.parseInboxFilters({ assigneeId: 'not-a-uuid' } as any)
      ).toThrow(BadRequestException);
    });

    it('accepts a cursor id only with a valid cursor pair', () => {
      const result = service.parseInboxFilters({
        cursor: '2024-01-10T00:00:00.000Z',
        cursorId: '550e8400-e29b-41d4-a716-446655440000',
      } as any);
      expect(result.cursorId).toBe('550e8400-e29b-41d4-a716-446655440000');

      expect(() =>
        service.parseInboxFilters({ cursorId: '550e8400-e29b-41d4-a716-446655440000' } as any)
      ).toThrow(BadRequestException);
      expect(() =>
        service.parseInboxFilters({
          cursor: '2024-01-10T00:00:00.000Z',
          cursorId: 'not-a-uuid',
        } as any)
      ).toThrow(BadRequestException);
    });

    it('splits and validates campaignId list as UUIDs', () => {
      const result = service.parseInboxFilters({
        campaignId: ' a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11 , 550e8400-e29b-41d4-a716-446655440000 ',
      } as any);
      expect(result.campaignIds).toEqual([
        'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
        '550e8400-e29b-41d4-a716-446655440000',
      ]);
    });

    it('rejects invalid campaignId values', () => {
      expect(() =>
        service.parseInboxFilters({ campaignId: 'not-a-uuid' } as any)
      ).toThrow(BadRequestException);
    });

    it('splits and validates integrationId list as cuids', () => {
      const result = service.parseInboxFilters({
        integrationId: 'clabcdefghijklmnopqrs123, clstuvwxyz1234567890',
      } as any);
      expect(result.integrationIds).toEqual([
        'clabcdefghijklmnopqrs123',
        'clstuvwxyz1234567890',
      ]);
    });

    it('rejects invalid integrationId values', () => {
      expect(() =>
        service.parseInboxFilters({ integrationId: 'not-a-cuid' } as any)
      ).toThrow(BadRequestException);
    });

    it('splits and validates the brand filter list as cuids', () => {
      const result = service.parseInboxFilters({
        brandId: 'clabcdefghijklmnopqrs123, clstuvwxyz1234567890',
      } as any);
      expect(result.brandIds).toEqual([
        'clabcdefghijklmnopqrs123',
        'clstuvwxyz1234567890',
      ]);
    });

    it('rejects invalid brandId values', () => {
      expect(() =>
        service.parseInboxFilters({ brandId: 'not-a-cuid' } as any)
      ).toThrow(BadRequestException);
    });
  });

  describe('getInbox', () => {
    it('reports AI suggestion availability alongside the comments', async () => {
      repository.getInbox.mockResolvedValue({ comments: [], nextCursor: undefined });
      const resolution = {
        resolve: vi.fn().mockResolvedValue({ providerId: 'openai', version: 'v1' }),
      };
      const withAi = new SocialCommentsService(
        repository,
        postsService,
        integrationManager,
        {},
        {},
        {},
        {},
        guardrails as any,
        { getBrand: vi.fn() } as any,
        resolution as any,
        undefined,
      );

      const result = await withAi.getInbox('org-1', 'user-1', {} as any);

      expect(resolution.resolve).toHaveBeenCalledWith('ai', 'high-reasoning', 'org-1');
      expect(result.aiSuggestionsEnabled).toBe(true);
    });

    it('hides AI suggestions when no default resolves', async () => {
      repository.getInbox.mockResolvedValue({ comments: [], nextCursor: undefined });
      const resolution = { resolve: vi.fn().mockResolvedValue(null) };
      const withAi = new SocialCommentsService(
        repository,
        postsService,
        integrationManager,
        {},
        {},
        {},
        {},
        guardrails as any,
        { getBrand: vi.fn() } as any,
        resolution as any,
        undefined,
      );

      const result = await withAi.getInbox('org-1', 'user-1', {} as any);

      expect(result.aiSuggestionsEnabled).toBe(false);
    });

    it('treats an unavailable AI stack as suggestions-off', async () => {
      repository.getInbox.mockResolvedValue({ comments: [], nextCursor: undefined });

      await expect(service.getInbox('org-1', 'user-1', {} as any)).resolves.toEqual({
        comments: [],
        nextCursor: undefined,
        aiSuggestionsEnabled: false,
      });
    });

    it('marks inbox comments as unlikeable when the provider turns likes off', async () => {
      repository.getInbox.mockResolvedValue({
        comments: [
          {
            id: 'comment-1',
            post: {
              id: 'post-1',
              integration: { name: 'Dev.to', providerIdentifier: 'devto', providerVersion: 'v1' },
            },
          },
        ],
        nextCursor: undefined,
      });
      integrationManager.getSocialIntegrationUnchecked = vi
        .fn()
        .mockReturnValue({ commentsCapabilities: { read: true, reply: false, like: false } });

      const result = await service.getInbox('org-1', 'user-1', {});

      expect(result.comments[0].canLike).toBe(false);
      expect(result.comments[0].canReply).toBe(false);
    });

    it('marks inbox comments unreplyable while comment sync is paused for missing scopes', async () => {
      repository.getInbox.mockResolvedValue({
        comments: [
          {
            id: 'comment-1',
            post: {
              id: 'post-1',
              integration: {
                name: 'Slack',
                providerIdentifier: 'slack',
                providerVersion: 'v1',
                commentsRefreshNeeded: true,
              },
            },
          },
        ],
        nextCursor: undefined,
      });
      integrationManager.getSocialIntegrationUnchecked = vi
        .fn()
        .mockReturnValue({ commentsCapabilities: { read: true, reply: true, like: false } });

      const result = await service.getInbox('org-1', 'user-1', {});

      expect(result.comments[0].canReply).toBe(false);
    });
  });

  describe('saved replies', () => {
    it('scopes creation to the org and rejects a cross-org brand', async () => {
      const brands = { getBrand: vi.fn().mockResolvedValue(null) };
      const withBrands = new SocialCommentsService(
        repository,
        postsService,
        integrationManager,
        {},
        {},
        {},
        {},
        guardrails as any,
        brands as any,
        undefined,
        undefined,
      );

      await expect(
        withBrands.createSavedReply('org-1', 'user-1', {
          name: 'Hi',
          content: 'Hello',
          brandId: 'clbrandnotinorg000000000',
        } as any)
      ).rejects.toThrow(BadRequestException);
      expect(repository.createSavedReply).not.toHaveBeenCalled();
    });

    it('rejects a cross-org brand when updating a saved reply', async () => {
      repository.getSavedReply = vi
        .fn()
        .mockResolvedValue({ id: 'sr-1', organizationId: 'org-1' });
      const brands = { getBrand: vi.fn().mockResolvedValue(null) };
      const withBrands = new SocialCommentsService(
        repository,
        postsService,
        integrationManager,
        {},
        {},
        {},
        {},
        guardrails as any,
        brands as any,
        undefined,
        undefined,
      );

      await expect(
        withBrands.updateSavedReply('org-1', 'sr-1', {
          brandId: 'clbrandnotinorg000000000',
        } as any)
      ).rejects.toThrow(BadRequestException);
      expect(repository.updateSavedReply).not.toHaveBeenCalled();
    });

    it('does not create a saved reply for a missing record on update', async () => {
      repository.getSavedReply = vi.fn().mockResolvedValue(null);

      await expect(
        service.updateSavedReply('org-1', 'sr-1', { name: 'x' } as any)
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('addComment', () => {
    it('guards the message and dispatches replyToPost', async () => {
      (service as any).replyToPost = vi
        .fn()
        .mockResolvedValue({ platformCommentId: 'c1' });

      const result = await service.addComment(
        'org-1',
        'user-1',
        'post-1',
        'hello',
        mockOrg,
        mockUser,
        'idem-key'
      );

      expect(guardrails.checkOutput).toHaveBeenCalledWith('hello', {
        orgId: 'org-1',
        userId: 'user-1',
      });
      expect(mockRedisSet).toHaveBeenCalledWith(
        'idem:org-1:idem-key',
        JSON.stringify({
          status: 'pending',
          fingerprint: replyIdempotencyFingerprint(
            'add-comment',
            'post-1',
            'hello'
          ),
        }),
        'EX',
        86400,
        'NX'
      );
      expect((service as any).replyToPost).toHaveBeenCalledWith(
        'org-1',
        'user-1',
        'post-1',
        'hello',
        false,
        expect.any(Function),
        expect.any(Function)
      );
      expect(result).toEqual({ platformCommentId: 'c1' });
    });

    it('maps GuardrailViolation to 422 and does not claim idempotency key', async () => {
      guardrails.checkOutput.mockRejectedValueOnce(
        new GuardrailViolation('Blocked', 'pii', 'block')
      );

      await expect(
        service.addComment('org-1', 'user-1', 'post-1', 'ssn', mockOrg, mockUser, 'idem-key')
      ).rejects.toBeInstanceOf(UnprocessableEntityException);
      expect(mockRedisSet).not.toHaveBeenCalled();
    });

    it('returns duplicate when the idempotency key is already claimed', async () => {
      mockRedisSet.mockResolvedValueOnce(null);

      const result = await service.addComment(
        'org-1',
        'user-1',
        'post-1',
        'hi',
        mockOrg,
        mockUser,
        'idem-key'
      );

      expect(result).toEqual({ duplicate: true });
    });

    it('releases the key when dispatch throws', async () => {
      (service as any).replyToPost = vi
        .fn()
        .mockRejectedValueOnce(new Error('provider down'));

      await expect(
        service.addComment('org-1', 'user-1', 'post-1', 'hi', mockOrg, mockUser, 'idem-key')
      ).rejects.toThrow('provider down');
      expect(mockRedisDel).toHaveBeenCalledWith('idem:org-1:idem-key');
    });

    it('keeps the claim after the outward write succeeds even if persistence then fails', async () => {
      (service as any).replyToPost = vi
        .fn()
        .mockImplementation(
          async (
            _orgId: string,
            _userId: string,
            _postId: string,
            _message: string,
            _retried: boolean,
            onOutboundWritten: (result: unknown) => Promise<void>
          ) => {
            await onOutboundWritten({ platformCommentId: 'c1' });
            throw new Error('db down');
          }
        );

      await expect(
        service.addComment('org-1', 'user-1', 'post-1', 'hi', mockOrg, mockUser, 'idem-key')
      ).rejects.toThrow('db down');

      // The public reply exists — releasing the key would let the retry re-post it.
      expect(mockRedisDel).not.toHaveBeenCalled();
      expect(mockRedisSet).toHaveBeenCalledWith(
        'idem:org-1:idem-key',
        JSON.stringify({
          status: 'completed',
          fingerprint: replyIdempotencyFingerprint(
            'add-comment',
            'post-1',
            'hi'
          ),
          result: { platformCommentId: 'c1' },
        }),
        'EX',
        86400
      );
    });

    it('replays the stored receipt on a same-key retry instead of dispatching again', async () => {
      mockRedisSet.mockResolvedValueOnce(null);
      mockRedisGet.mockResolvedValueOnce(
        JSON.stringify({
          status: 'completed',
          fingerprint: replyIdempotencyFingerprint(
            'add-comment',
            'post-1',
            'hi'
          ),
          result: { platformCommentId: 'c1' },
        })
      );
      (service as any).replyToPost = vi.fn();

      const result = await service.addComment(
        'org-1',
        'user-1',
        'post-1',
        'hi',
        mockOrg,
        mockUser,
        'idem-key'
      );

      expect(result).toEqual({ platformCommentId: 'c1' });
      expect((service as any).replyToPost).not.toHaveBeenCalled();
    });

    it('returns duplicate without a receipt when the key is claimed but still in flight', async () => {
      mockRedisSet.mockResolvedValueOnce(null);
      mockRedisGet.mockResolvedValueOnce('1');

      const result = await service.addComment(
        'org-1',
        'user-1',
        'post-1',
        'hi',
        mockOrg,
        mockUser,
        'idem-key'
      );

      expect(result).toEqual({ duplicate: true });
    });

    it('fails open when Redis is unavailable', async () => {
      mockRedisSet.mockRejectedValue(new Error('ECONNREFUSED'));
      (service as any).replyToPost = vi
        .fn()
        .mockResolvedValue({ platformCommentId: 'c2' });

      const result = await service.addComment(
        'org-1',
        'user-1',
        'post-1',
        'hi',
        mockOrg,
        mockUser,
        'idem-key'
      );

      expect(result).toEqual({ platformCommentId: 'c2' });
    });
  });

  describe('replyToCommentGuarded', () => {
    it('guards the message and dispatches replyToComment', async () => {
      (service as any).replyToComment = vi
        .fn()
        .mockResolvedValue({ platformCommentId: 'reply-1' });

      const result = await service.replyToCommentGuarded(
        'org-1',
        'user-1',
        'post-1',
        'comment-1',
        'reply text',
        mockOrg,
        mockUser
      );

      expect(guardrails.checkOutput).toHaveBeenCalledWith('reply text', {
        orgId: 'org-1',
        userId: 'user-1',
      });
      expect((service as any).replyToComment).toHaveBeenCalledWith(
        'org-1',
        'user-1',
        'post-1',
        'comment-1',
        'reply text',
        false,
        expect.any(Function),
        expect.any(Function)
      );
      expect(result).toEqual({ platformCommentId: 'reply-1' });
    });
  });

  describe('refresh-token recovery for comment actions', () => {
    let refreshRepository: any;
    let refreshPostsService: any;
    let refreshProvider: any;
    let refreshService: any;
    let integrationService: any;
    let commentService: SocialCommentsService;
    const integration = {
      id: 'integration-1',
      organizationId: 'org-1',
      providerIdentifier: 'x',
      providerVersion: 'v1',
      providerConfigId: null,
      internalId: 'internal-1',
      token: 'revoked-token',
      // Stored expiry is still in the future, so the expiry-only pre-check
      // would hand a retry the same revoked token.
      tokenExpiration: new Date(Date.now() + 60 * 60 * 1000),
      refreshNeeded: false,
    } as any;
    const post = {
      id: 'post-1',
      organizationId: 'org-1',
      integrationId: 'integration-1',
      releaseId: 'release-1',
      integration,
    } as any;
    const comment = {
      id: 'comment-1',
      postId: 'post-1',
      integrationId: 'integration-1',
      platformCommentId: 'platform-comment-1',
    } as any;
    const replyResult = {
      platformCommentId: 'platform-reply-1',
      parentPlatformCommentId: 'platform-comment-1',
      author: { id: 'author-1', name: 'Author' },
      content: 'reply',
      createdAt: new Date().toISOString(),
    };
    const likeResult = { liked: true, likeCount: 2 };

    const refreshTokenError = () =>
      new RefreshToken('integration-1', '{}', '{}', 'refresh required');

    beforeEach(() => {
      refreshProvider = {
        commentsCapabilities: { read: true, reply: true, like: true },
        replyToComment: vi.fn(),
        likeComment: vi.fn(),
      };
      refreshRepository = {
        getCommentById: vi.fn().mockResolvedValue(comment),
        upsertComment: vi.fn().mockResolvedValue(undefined),
      };
      refreshPostsService = {
        getPostById: vi.fn().mockResolvedValue(post),
      };
      const refreshIntegrationManager = {
        getSocialIntegrationUnchecked: vi.fn().mockReturnValue(refreshProvider),
        requireClientInformation: vi.fn().mockResolvedValue(undefined),
      };
      refreshService = { refresh: vi.fn() };
      integrationService = {
        disconnectChannel: vi.fn().mockResolvedValue(undefined),
      };

      commentService = new SocialCommentsService(
        refreshRepository,
        refreshPostsService,
        refreshIntegrationManager,
        refreshService,
        integrationService,
        { dispatchEvent: vi.fn().mockResolvedValue(undefined) },
        {},
        guardrails as any,
        { getBrand: vi.fn() } as any,
        undefined,
        undefined,
      );
    });

    it('refreshes and retries a reply with the new token when expiry is still in the future', async () => {
      refreshService.refresh.mockResolvedValue({ accessToken: 'fresh-token' });
      refreshProvider.replyToComment
        .mockRejectedValueOnce(refreshTokenError())
        .mockResolvedValueOnce(replyResult);

      await expect(
        commentService.replyToComment(
          'org-1',
          'user-1',
          'post-1',
          'comment-1',
          'reply'
        )
      ).resolves.toEqual(replyResult);

      expect(refreshService.refresh).toHaveBeenCalledTimes(1);
      expect(refreshService.refresh).toHaveBeenCalledWith(integration);
      expect(refreshProvider.replyToComment).toHaveBeenCalledTimes(2);
      expect(refreshProvider.replyToComment.mock.calls[0][1]).toBe('revoked-token');
      expect(refreshProvider.replyToComment.mock.calls[1][1]).toBe('fresh-token');
    });

    it('refreshes and retries a like with the new token when expiry is still in the future', async () => {
      refreshService.refresh.mockResolvedValue({ accessToken: 'fresh-token' });
      refreshProvider.likeComment
        .mockRejectedValueOnce(refreshTokenError())
        .mockResolvedValueOnce(likeResult);

      await expect(
        commentService.likeComment(
          'org-1',
          'user-1',
          'post-1',
          'comment-1',
          true
        )
      ).resolves.toEqual(likeResult);

      expect(refreshService.refresh).toHaveBeenCalledTimes(1);
      expect(refreshProvider.likeComment).toHaveBeenCalledTimes(2);
      expect(refreshProvider.likeComment.mock.calls[0][1]).toBe('revoked-token');
      expect(refreshProvider.likeComment.mock.calls[1][1]).toBe('fresh-token');
    });

    it('refreshes and retries a top-level comment with the new token when expiry is still in the future', async () => {
      refreshService.refresh.mockResolvedValue({ accessToken: 'fresh-token' });
      refreshProvider.replyToComment
        .mockRejectedValueOnce(refreshTokenError())
        .mockResolvedValueOnce(replyResult);

      await expect(
        commentService.replyToPost('org-1', 'user-1', 'post-1', 'comment')
      ).resolves.toEqual(replyResult);

      expect(refreshService.refresh).toHaveBeenCalledTimes(1);
      expect(refreshProvider.replyToComment).toHaveBeenCalledTimes(2);
      expect(refreshProvider.replyToComment.mock.calls[0][1]).toBe('revoked-token');
      expect(refreshProvider.replyToComment.mock.calls[1][1]).toBe('fresh-token');
    });

    it('surfaces the reconnect requirement without retrying the unchanged token when refresh fails', async () => {
      refreshService.refresh.mockResolvedValue(false);
      refreshProvider.replyToComment.mockRejectedValue(refreshTokenError());

      await expect(
        commentService.replyToComment(
          'org-1',
          'user-1',
          'post-1',
          'comment-1',
          'reply'
        )
      ).rejects.toThrow(BadRequestException);

      expect(refreshService.refresh).toHaveBeenCalledTimes(1);
      expect(refreshProvider.replyToComment).toHaveBeenCalledTimes(1);
      expect(integrationService.disconnectChannel).toHaveBeenCalledWith(
        'org-1',
        integration
      );
    });
  });

  describe('comment.reply webhooks', () => {
    const post = {
      id: 'post-1',
      organizationId: 'org-1',
      integrationId: 'integration-1',
      releaseId: 'release-1',
      integration: {
        id: 'integration-1',
        organizationId: 'org-1',
        providerIdentifier: 'linkedin',
        providerVersion: 'v1',
        providerConfigId: null,
        internalId: 'internal-1',
        token: 'token',
        tokenExpiration: null,
      },
    } as any;

    const postedReply = {
      platformCommentId: 'platform-reply-1',
      content: 'Thanks for the feedback!',
      author: {
        id: 'author-1',
        name: 'Test Org',
        username: 'test-org',
        picture: null,
      },
      likeCount: 0,
      replyCount: 0,
      likedByMe: false,
      createdAt: '2026-12-13T00:00:00.000Z',
    } as any;

    let provider: any;
    let webhooks: { dispatchEvent: ReturnType<typeof vi.fn> };

    beforeEach(() => {
      provider = {
        replyToComment: vi.fn().mockResolvedValue(postedReply),
      };
      webhooks = { dispatchEvent: vi.fn().mockResolvedValue(undefined) };
      service = new SocialCommentsService(
        repository,
        postsService,
        integrationManager,
        {},
        {},
        webhooks,
        {},
        guardrails as any,
        { getBrand: vi.fn() } as any,
        undefined,
        undefined
      );
      repository.getCommentById = vi.fn().mockResolvedValue({
        id: 'comment-1',
        postId: 'post-1',
        integrationId: 'integration-1',
        platformCommentId: 'platform-parent-1',
      });
      repository.upsertComment = vi.fn().mockResolvedValue(undefined);
      postsService.getPostById = vi.fn().mockResolvedValue(post);
      integrationManager.getSocialIntegrationUnchecked = vi
        .fn()
        .mockReturnValue(provider);
      integrationManager.requireClientInformation = vi
        .fn()
        .mockResolvedValue(undefined);
    });

    it('dispatches comment.reply for a reply to an existing comment', async () => {
      await service.replyToComment(
        'org-1',
        'user-1',
        'post-1',
        'comment-1',
        'Thanks for the feedback!'
      );

      expect(webhooks.dispatchEvent).toHaveBeenCalledWith(
        'org-1',
        'comment.reply',
        {
          postId: 'post-1',
          commentId: 'platform-reply-1',
          content: 'Thanks for the feedback!',
          authorName: 'Test Org',
        }
      );
    });

    it('still dispatches comment.reply for a top-level reply', async () => {
      await service.replyToPost(
        'org-1',
        'user-1',
        'post-1',
        'Thanks for the feedback!'
      );

      expect(webhooks.dispatchEvent).toHaveBeenCalledWith(
        'org-1',
        'comment.reply',
        {
          postId: 'post-1',
          commentId: 'platform-reply-1',
          content: 'Thanks for the feedback!',
          authorName: 'Test Org',
        }
      );
    });

    it('keeps the reply successful when the webhook dispatch throws', async () => {
      webhooks.dispatchEvent.mockRejectedValueOnce(new Error('webhook down'));

      await expect(
        service.replyToComment(
          'org-1',
          'user-1',
          'post-1',
          'comment-1',
          'Thanks for the feedback!'
        )
      ).resolves.toBe(postedReply);
    });
  });

  describe('replyToComment', () => {
    it('forwards the stored parent comment raw payload to the provider', async () => {
      const raw = JSON.stringify({
        message_id: 501,
        chat: { id: -1009999, type: 'supergroup' },
      });
      repository.getCommentById = vi.fn().mockResolvedValue({
        id: 'comment-1',
        postId: 'post-1',
        integrationId: 'int-1',
        platformCommentId: '501',
        raw,
      });
      repository.upsertComment = vi.fn();
      postsService.getPostById = vi.fn().mockResolvedValue({
        id: 'post-1',
        releaseId: '42',
        integration: {
          internalId: 'chan-1',
          token: 'token',
          organizationId: 'org-1',
          providerIdentifier: 'telegram',
          providerVersion: 'v1',
          providerConfigId: null,
          tokenExpiration: null,
        },
      });
      const provider = {
        replyToComment: vi.fn().mockResolvedValue({
          platformCommentId: 'reply-1',
          parentPlatformCommentId: '501',
          author: { id: 'bot', name: 'Bot' },
          content: 'Thanks!',
          createdAt: new Date().toISOString(),
        }),
      };
      integrationManager.getSocialIntegrationUnchecked = vi
        .fn()
        .mockReturnValue(provider);
      integrationManager.requireClientInformation = vi
        .fn()
        .mockResolvedValue({ client_id: 'bot-token' });

      await service.replyToComment(
        'org-1',
        'user-1',
        'post-1',
        'comment-1',
        'Thanks!'
      );

      expect(provider.replyToComment).toHaveBeenCalledWith(
        'chan-1',
        'token',
        '42',
        '501',
        'Thanks!',
        expect.anything(),
        { client_id: 'bot-token' },
        {},
        { parentCommentRaw: raw }
      );
    });

    it('maps a missing provider reply id to check-before-retrying guidance', async () => {
      repository.getCommentById = vi.fn().mockResolvedValue({
        id: 'comment-1',
        postId: 'post-1',
        integrationId: 'int-1',
        platformCommentId: 'platform-parent-1',
      });
      repository.upsertComment = vi.fn();
      postsService.getPostById = vi.fn().mockResolvedValue({
        id: 'post-1',
        releaseId: '42',
        integration: {
          internalId: 'chan-1',
          token: 'token',
          organizationId: 'org-1',
          providerIdentifier: 'linkedin',
          providerVersion: 'v1',
          providerConfigId: null,
          tokenExpiration: null,
        },
      });
      const provider = {
        replyToComment: vi.fn().mockResolvedValue({
          platformCommentId: '',
          parentPlatformCommentId: 'platform-parent-1',
          author: { id: '', name: '' },
          content: 'Thanks!',
          createdAt: new Date().toISOString(),
        }),
      };
      integrationManager.getSocialIntegrationUnchecked = vi
        .fn()
        .mockReturnValue(provider);
      integrationManager.requireClientInformation = vi
        .fn()
        .mockResolvedValue(undefined);

      let failure: unknown;
      try {
        await service.replyToComment(
          'org-1',
          'user-1',
          'post-1',
          'comment-1',
          'Thanks!'
        );
      } catch (err) {
        failure = err;
      }

      expect(failure).toBeInstanceOf(BadRequestException);
      expect((failure as Error).message).toContain(
        'did not confirm whether the reply was posted'
      );
      expect((failure as Error).message).toContain(
        'Check the post before trying again'
      );
      expect((failure as Error).message).not.toContain('please try again');
      expect(repository.upsertComment).not.toHaveBeenCalled();
    });
  });

  describe('soft-deleted target guards', () => {
    const livePost = {
      id: 'post-1',
      releaseId: 'rel-1',
      integration: {
        id: 'integration-1',
        organizationId: 'org-1',
        providerIdentifier: 'linkedin',
        providerVersion: 'v1',
        providerConfigId: null,
        internalId: 'internal-1',
        token: 'token',
        tokenExpiration: null,
      },
    } as any;

    beforeEach(() => {
      repository.getCommentById = vi.fn().mockResolvedValue(null);
      repository.updateCommentStatus = vi.fn();
      repository.assignComment = vi.fn();
      postsService.getPostById = vi.fn().mockResolvedValue(livePost);
    });

    it('replyToComment rejects a retained-out comment before dispatching', async () => {
      await expect(
        service.replyToComment('org-1', 'user-1', 'post-1', 'comment-1', 'reply'),
      ).rejects.toThrow('Comment not found');
    });

    it('likeComment rejects a retained-out comment', async () => {
      await expect(
        service.likeComment('org-1', 'user-1', 'post-1', 'comment-1', true),
      ).rejects.toThrow('Comment not found');
    });

    it('updateCommentStatus rejects a retained-out comment', async () => {
      await expect(
        service.updateCommentStatus('org-1', 'user-1', 'post-1', 'comment-1', 'handled'),
      ).rejects.toThrow('Comment not found');
      expect(repository.updateCommentStatus).not.toHaveBeenCalled();
    });

    it('assignComment rejects a retained-out comment', async () => {
      await expect(
        service.assignComment('org-1', 'user-1', 'post-1', 'comment-1', null),
      ).rejects.toThrow('Comment not found');
      expect(repository.assignComment).not.toHaveBeenCalled();
    });

    it('replyToPost rejects a soft-deleted post', async () => {
      postsService.getPostById.mockResolvedValue(null);

      await expect(
        service.replyToPost('org-1', 'user-1', 'post-1', 'top-level comment'),
      ).rejects.toThrow('Post not found or missing release ID');
    });

    it('replyToComment and likeComment reject a comment whose post is soft-deleted', async () => {
      repository.getCommentById.mockResolvedValue({
        id: 'comment-1',
        postId: 'post-1',
        platformCommentId: 'pc1',
      });
      postsService.getPostById.mockResolvedValue(null);

      await expect(
        service.replyToComment('org-1', 'user-1', 'post-1', 'comment-1', 'reply'),
      ).rejects.toThrow('Post not found or missing release ID');
      await expect(
        service.likeComment('org-1', 'user-1', 'post-1', 'comment-1', true),
      ).rejects.toThrow('Post not found or missing release ID');
    });

    it('status and assignment reject a comment whose post is soft-deleted', async () => {
      repository.getCommentById.mockResolvedValue({
        id: 'comment-1',
        postId: 'post-1',
        platformCommentId: 'pc1',
      });
      postsService.getPostById.mockResolvedValue(null);

      await expect(
        service.updateCommentStatus('org-1', 'user-1', 'post-1', 'comment-1', 'handled'),
      ).rejects.toThrow('Post not found');
      await expect(
        service.assignComment('org-1', 'user-1', 'post-1', 'comment-1', null),
      ).rejects.toThrow('Post not found');
    });

    it('action-driven reply and like upserts do not opt in to restoring a pruned row', async () => {
      const provider = {
        commentsCapabilities: { read: true, reply: true, like: true },
        replyToComment: vi.fn().mockResolvedValue({
          platformCommentId: 'new-comment',
          parentPlatformCommentId: 'pc1',
          author: { id: 'author-1', name: 'Author' },
          content: 'reply',
          createdAt: new Date().toISOString(),
        }),
        likeComment: vi.fn().mockResolvedValue({ liked: true, likeCount: 1 }),
      };
      integrationManager.getSocialIntegrationUnchecked = vi.fn().mockReturnValue(provider);
      integrationManager.requireClientInformation = vi.fn().mockResolvedValue(undefined);
      repository.getCommentById = vi.fn().mockResolvedValue({
        id: 'comment-1',
        postId: 'post-1',
        integrationId: 'integration-1',
        platformCommentId: 'pc1',
        authorId: 'author-1',
        authorName: 'Author',
        content: 'hello',
        platformCreatedAt: new Date(),
      });
      repository.upsertComment = vi.fn().mockResolvedValue(undefined);

      await service.replyToComment('org-1', 'user-1', 'post-1', 'comment-1', 'reply');
      await service.likeComment('org-1', 'user-1', 'post-1', 'comment-1', true);

      expect(repository.upsertComment).toHaveBeenCalledTimes(2);
      for (const call of repository.upsertComment.mock.calls) {
        expect(call).toHaveLength(1);
        expect(call[1]).toBeUndefined();
      }
    });
  });

  describe('classifyPostComments', () => {
    let classifyRepo: any;
    let classifyService: SocialCommentsService;
    let defaultsResolution: any;
    let aiModelProvider: any;

    beforeEach(() => {
      classifyRepo = {
        getUnclassifiedComments: vi.fn().mockResolvedValue([]),
        updateSentimentForIds: vi.fn().mockResolvedValue(undefined),
      };
      defaultsResolution = { resolve: vi.fn().mockResolvedValue(null) };
      aiModelProvider = {
        generateObjectWithModel: vi.fn().mockResolvedValue({ comments: [] }),
      };
      classifyService = new SocialCommentsService(
        classifyRepo,
        {},
        {},
        {},
        {},
        {},
        {},
        guardrails as any,
        { getBrand: vi.fn() } as any,
        defaultsResolution,
        aiModelProvider,
      );
    });

    const makePost = () =>
      ({ id: 'post-1', releaseId: 'rel-1', content: 'Post content' } as any);

    it('skips when no active AI provider / low-reasoning default is resolved', async () => {
      await classifyService.classifyPostComments('org-1', makePost());

      // The category must match the AI model catalog exactly — an invalid
      // category resolves no provider and silently disables classification.
      expect(defaultsResolution.resolve).toHaveBeenCalledWith(
        'ai',
        'low-reasoning',
        'org-1',
      );
      expect(AI_MODEL_CATEGORIES).toContain(
        defaultsResolution.resolve.mock.calls[0][1],
      );
      expect(classifyRepo.getUnclassifiedComments).not.toHaveBeenCalled();
      expect(aiModelProvider.generateObjectWithModel).not.toHaveBeenCalled();
    });

    it('classifies comments when the low-reasoning default resolves', async () => {
      // The resolver filters providers by metadata.modelCategories, so a
      // category outside the catalog (e.g. the old `low_reasoning`) resolves
      // nothing. Only resolve for canonical categories to prove the requested
      // value — this fails on the underscore spelling instead of passing
      // because the mock resolved unconditionally.
      defaultsResolution.resolve.mockImplementation(
        (_domain: string, category: string) =>
          (AI_MODEL_CATEGORIES as readonly string[]).includes(category)
            ? Promise.resolve({
                providerId: 'openai',
                version: 'v1',
                model: 'gpt-4.1',
              })
            : Promise.resolve(null),
      );
      classifyRepo.getUnclassifiedComments.mockResolvedValue([
        { id: 'c1', platformCommentId: 'pc1', content: 'Where is my order?' },
      ]);
      aiModelProvider.generateObjectWithModel.mockResolvedValue({
        comments: [
          {
            platformCommentId: 'pc1',
            sentiment: 'negative',
            priority: 'high',
            confidence: 0.9,
          },
        ],
      });

      await classifyService.classifyPostComments('org-1', makePost());

      expect(classifyRepo.getUnclassifiedComments).toHaveBeenCalledWith(
        'org-1',
        'post-1',
        100,
      );
      expect(aiModelProvider.generateObjectWithModel).toHaveBeenCalledTimes(1);
      expect(classifyRepo.updateSentimentForIds).toHaveBeenCalledWith('org-1', [
        {
          id: 'c1',
          sentiment: 'negative',
          priority: 'high',
          sentimentConfidence: 0.9,
        },
      ]);
    });

    it('persists sentiment, priority, and confidence returned by the AI', async () => {
      defaultsResolution.resolve.mockResolvedValue({
        providerId: 'openai',
        version: 'v1',
        model: 'gpt-4.1',
      });
      classifyRepo.getUnclassifiedComments.mockResolvedValue([
        { id: 'c1', platformCommentId: 'pc1', content: 'Love this!' },
      ]);
      aiModelProvider.generateObjectWithModel.mockResolvedValue({
        comments: [
          {
            platformCommentId: 'pc1',
            sentiment: 'positive',
            priority: 'low',
            confidence: 0.95,
          },
        ],
      });

      await classifyService.classifyPostComments('org-1', makePost());

      expect(aiModelProvider.generateObjectWithModel).toHaveBeenCalledWith(
        'org-1',
        'openai',
        'v1',
        'gpt-4.1',
        expect.objectContaining({
          system: expect.stringContaining('comment triage assistant'),
          schema: expect.anything(),
        }),
      );
      expect(classifyRepo.updateSentimentForIds).toHaveBeenCalledWith('org-1', [
        {
          id: 'c1',
          sentiment: 'positive',
          priority: 'low',
          sentimentConfidence: 0.95,
        },
      ]);
    });

    it('continues without failing when classification throws', async () => {
      defaultsResolution.resolve.mockResolvedValue({
        providerId: 'openai',
        version: 'v1',
        model: 'gpt-4.1',
      });
      classifyRepo.getUnclassifiedComments.mockRejectedValue(
        new Error('db down'),
      );

      await expect(
        classifyService.classifyPostComments('org-1', makePost()),
      ).resolves.toBeUndefined();

      expect(classifyRepo.updateSentimentForIds).not.toHaveBeenCalled();
    });

    it('does not re-classify already-classified comments (idempotent via NULL filter)', async () => {
      defaultsResolution.resolve.mockResolvedValue({
        providerId: 'openai',
        version: 'v1',
        model: 'gpt-4.1',
      });
      classifyRepo.getUnclassifiedComments.mockResolvedValue([]);

      await classifyService.classifyPostComments('org-1', makePost());

      expect(aiModelProvider.generateObjectWithModel).not.toHaveBeenCalled();
      expect(classifyRepo.updateSentimentForIds).not.toHaveBeenCalled();
    });
  });

  describe('syncComments reconciliation', () => {
    let provider: any;
    let syncRepository: any;
    let syncPostsService: any;
    let integrationService: any;
    let syncWebhooksService: any;
    let syncService: SocialCommentsService;
    let syncRefresh: ReturnType<typeof vi.fn>;
    let syncEgressConfig: {
      getVpnSelectionForIntegration: ReturnType<typeof vi.fn>;
    };
    const vpnDispatcher = { id: 'vpn-dispatcher-1' };
    const post = {
      id: 'post-1',
      organizationId: 'org-1',
      integrationId: 'integration-1',
      releaseId: 'release-1',
      publishDate: new Date(),
      settings: JSON.stringify({ channel: 'C_STORED' }),
      integration: {
        id: 'integration-1',
        organizationId: 'org-1',
        providerIdentifier: 'linkedin',
        providerVersion: 'v1',
        providerConfigId: null,
        internalId: 'internal-1',
        token: 'token',
        tokenExpiration: null,
        refreshNeeded: false,
      },
    } as any;

    beforeEach(() => {
      // Most fixtures predate the retention window; isolate retention behaviour
      // to the dedicated test below so those fixtures still exercise sync.
      process.env.SOCIAL_COMMENT_RETENTION_DAYS = '36500';
      provider = {
        commentsCapabilities: { read: true, reply: true, like: true },
        fetchComments: vi.fn(),
      };
      syncRepository = {
        getActiveCommentIds: vi.fn().mockResolvedValue([
          { id: 'stored-comment', platformCommentId: 'platform-old', parentPlatformCommentId: null },
        ]),
        getCommentQueueIntegrationIds: vi.fn().mockResolvedValue(['integration-1']),
        getPostsByCommentQueueTargets: vi.fn().mockResolvedValue([]),
        getCommentsByCommentQueueReplyTargets: vi.fn().mockResolvedValue([]),
        softDeleteCommentsByIds: vi.fn().mockResolvedValue({ count: 1 }),
        countComments: vi.fn().mockResolvedValue(0),
        upsertComment: vi.fn(),
        getKnownCommentIds: vi.fn().mockResolvedValue([
          { platformCommentId: 'platform-old' },
        ]),
      };
      const insertedCommentIds = new Set<string>();
      syncRepository.upsertCommentWithCreated = vi.fn(async (data: any) => {
        const created = !insertedCommentIds.has(data.platformCommentId);
        insertedCommentIds.add(data.platformCommentId);
        await syncRepository.upsertComment(data);
        return { comment: {}, created };
      });
      syncPostsService = { updateCommentCount: vi.fn().mockResolvedValue(undefined) };
      integrationService = {
        refreshNeeded: vi.fn().mockResolvedValue(undefined),
        commentsRefreshNeeded: vi.fn().mockResolvedValue(undefined),
        disconnectChannel: vi.fn().mockResolvedValue(undefined),
      };
      const integrationManager = {
        getSocialIntegrationUnchecked: vi.fn().mockReturnValue(provider),
        requireClientInformation: vi.fn().mockResolvedValue(undefined),
        invalidateIntegrationListCache: vi.fn().mockResolvedValue(undefined),
      };
      syncWebhooksService = { dispatchEvent: vi.fn().mockResolvedValue(undefined) };
      syncRefresh = vi.fn();
      syncEgressConfig = {
        getVpnSelectionForIntegration: vi.fn().mockResolvedValue(null),
      };
      syncService = new SocialCommentsService(
        syncRepository,
        syncPostsService,
        integrationManager,
        { refresh: syncRefresh },
        integrationService,
        syncWebhooksService,
        {},
        guardrails as any,
        { getBrand: vi.fn() } as any,
        undefined,
        undefined,
        new ChannelEgressService(
          syncEgressConfig as any,
          {
            resolveProxyForChannel: vi
              .fn()
              .mockResolvedValue({ region: { id: 'region-1' } }),
          } as any,
          { get: vi.fn().mockReturnValue(vpnDispatcher) } as any
        )
      );
    });

    afterEach(() => {
      delete process.env.SOCIAL_COMMENT_RETENTION_DAYS;
    });

    it('fetches comments on the channel VPN dispatcher', async () => {
      syncEgressConfig.getVpnSelectionForIntegration.mockResolvedValue({
        identifier: 'custom-proxy',
        regionId: 'region-1',
        vpnVersion: 'v1',
      });
      let refreshSeenDispatcher: unknown;
      let fetchSeenDispatcher: unknown;
      syncRefresh.mockImplementation(async () => {
        refreshSeenDispatcher = getVpnDispatcher();
        return { accessToken: 'fresh-token' };
      });
      provider.fetchComments.mockImplementation(async () => {
        fetchSeenDispatcher = getVpnDispatcher();
        return { comments: [] };
      });

      await syncService.syncComments('org-1', {
        ...post,
        integration: {
          ...post.integration,
          tokenExpiration: new Date(Date.now() - 60_000),
        },
      });

      expect(refreshSeenDispatcher).toBe(vpnDispatcher);
      expect(fetchSeenDispatcher).toBe(vpnDispatcher);
      expect(getVpnDispatcher()).toBeUndefined();
    });

    it('passes the decrypted access token to fetchComments and persists new comments', async () => {
      provider.fetchComments.mockResolvedValue({
        comments: [
          {
            platformCommentId: 'platform-new',
            author: {
              id: 'author-1',
              name: 'Comment Author',
              username: 'author',
              picture: null,
            },
            content: 'New platform comment',
            likeCount: 0,
            replyCount: 0,
            likedByMe: false,
            createdAt: new Date('2026-12-10T12:00:00.000Z'),
          },
        ],
      });

      await syncService.syncComments('org-1', {
        ...post,
        integration: {
          ...post.integration,
          token: 'decrypted-access-token',
          refreshToken: 'decrypted-refresh-token',
        },
      });

      expect(provider.fetchComments).toHaveBeenCalledWith(
        'internal-1',
        'decrypted-access-token',
        'release-1',
        undefined,
        expect.objectContaining({ token: 'decrypted-access-token' }),
        undefined,
        { channel: 'C_STORED' },
      );
      expect(syncRepository.upsertComment).toHaveBeenCalledWith(
        expect.objectContaining({
          platformCommentId: 'platform-new',
          content: 'New platform comment',
        }),
        { restoreDeleted: true },
      );
    });

    it('refreshes with the decrypted integration credentials', async () => {
      syncRefresh.mockResolvedValue({ accessToken: 'refreshed-access-token' });
      provider.fetchComments.mockResolvedValue({ comments: [] });

      await syncService.syncComments('org-1', {
        ...post,
        integration: {
          ...post.integration,
          token: 'decrypted-access-token',
          refreshToken: 'decrypted-refresh-token',
          tokenExpiration: new Date(Date.now() - 60_000),
        },
      });

      expect(syncRefresh).toHaveBeenCalledWith(
        expect.objectContaining({
          token: 'decrypted-access-token',
          refreshToken: 'decrypted-refresh-token',
        }),
      );
      expect(provider.fetchComments).toHaveBeenCalledWith(
        'internal-1',
        'refreshed-access-token',
        'release-1',
        undefined,
        expect.objectContaining({ refreshToken: 'decrypted-refresh-token' }),
        undefined,
        { channel: 'C_STORED' },
      );
    });

    it('does not create or restore a comment older than the retention window', async () => {
      process.env.SOCIAL_COMMENT_RETENTION_DAYS = '7';
      syncRepository.getActiveCommentIds.mockResolvedValue([
        { id: 'stored-expired', platformCommentId: 'platform-expired', parentPlatformCommentId: null },
      ]);
      provider.fetchComments.mockResolvedValue({
        comments: [
          {
            platformCommentId: 'platform-expired',
            author: { id: 'a1', name: 'Author' },
            content: 'too old',
            createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(),
          },
        ],
      });

      await syncService.syncComments('org-1', post);

      expect(syncRepository.upsertComment).not.toHaveBeenCalled();
      expect(syncRepository.softDeleteCommentsByIds).toHaveBeenCalledWith(
        [],
        'org-1',
        expect.any(Date),
      );
    });

    it('does not reconcile deletions after a transient fetch failure', async () => {
      provider.fetchComments.mockRejectedValue(new Error('provider unavailable'));

      await syncService.syncComments('org-1', post);

      expect(syncRepository.getActiveCommentIds).not.toHaveBeenCalled();
      expect(syncRepository.softDeleteCommentsByIds).not.toHaveBeenCalled();
      expect(integrationService.refreshNeeded).not.toHaveBeenCalled();
    });

    it('does not reconcile deletions after a malformed provider response', async () => {
      provider.fetchComments.mockRejectedValue(new SyntaxError('malformed response'));

      await syncService.syncComments('org-1', post);

      expect(syncRepository.softDeleteCommentsByIds).not.toHaveBeenCalled();
    });

    it('does not change channel state or reconcile after a refresh-token failure', async () => {
      provider.fetchComments.mockRejectedValue(
        new RefreshToken('integration-1', '{}', '{}', 'refresh required'),
      );

      await syncService.syncComments('org-1', post);

      expect(integrationService.refreshNeeded).not.toHaveBeenCalled();
      expect(syncRepository.softDeleteCommentsByIds).not.toHaveBeenCalled();
    });

    it('persists the fetched replied-to parent during sync', async () => {
      provider.fetchComments.mockResolvedValue({
        comments: [
          {
            platformCommentId: 'reply-1',
            parentPlatformCommentId: 'parent-1',
            author: { id: 'user-2', name: 'Reply User' },
            content: 'A reply',
            createdAt: '2024-01-02T00:00:00.000Z',
          },
        ],
      });

      await syncService.syncComments('org-1', post);

      expect(syncRepository.upsertComment).toHaveBeenCalledWith(
        expect.objectContaining({
          platformCommentId: 'reply-1',
          parentPlatformCommentId: 'parent-1',
        }),
        { restoreDeleted: true },
      );
    });

    it('reconciles deletions after a successful authoritative empty response', async () => {
      provider.fetchComments.mockResolvedValue({ comments: [] });

      await syncService.syncComments('org-1', post);

      expect(syncRepository.getActiveCommentIds).toHaveBeenCalledWith(
        'post-1',
        'org-1',
        expect.any(Date),
      );
      expect(syncRepository.softDeleteCommentsByIds).toHaveBeenCalledWith(
        ['stored-comment'],
        'org-1',
        expect.any(Date),
      );
      expect(provider.fetchComments).toHaveBeenCalledWith(
        'internal-1',
        'token',
        'release-1',
        undefined,
        post.integration,
        undefined,
        { channel: 'C_STORED' },
      );
    });

    it('pauses comment sync without blocking publishing when history scopes are missing', async () => {
      provider.fetchComments.mockRejectedValue(new NotEnoughScopes());

      await syncService.syncComments('org-1', post);

      expect(integrationService.commentsRefreshNeeded).toHaveBeenCalledWith(
        'org-1',
        'integration-1',
      );
      expect(integrationService.refreshNeeded).not.toHaveBeenCalled();
      expect(syncRepository.softDeleteCommentsByIds).not.toHaveBeenCalled();
    });

    it('emits webhooks and returns IDs only for newly inserted comments', async () => {
      const comment = (platformCommentId: string) => ({
        platformCommentId,
        author: { id: 'author-1', name: 'Author', username: 'author' },
        content: platformCommentId,
        createdAt: '2026-01-01T00:00:00.000Z',
      });
      provider.fetchComments.mockResolvedValue({
        comments: [comment('platform-old'), comment('platform-new')],
      });
      syncRepository.getActiveCommentIds.mockResolvedValue([
        { id: 'stored-comment', platformCommentId: 'platform-old' },
        { id: 'stored-new', platformCommentId: 'platform-new' },
      ]);

      await expect(syncService.syncComments('org-1', post)).resolves.toEqual(['platform-new']);

      expect(syncRepository.upsertComment).toHaveBeenCalledTimes(2);
      expect(syncWebhooksService.dispatchEvent).toHaveBeenCalledTimes(1);
      expect(syncWebhooksService.dispatchEvent).toHaveBeenCalledWith('org-1', 'comment.new', {
        postId: 'post-1',
        commentId: 'platform-new',
        content: 'platform-new',
        authorName: 'Author',
        integrationId: 'integration-1',
      });
    });

    it('keeps paging when a page is empty but returns a next cursor', async () => {
      provider.fetchComments
        .mockResolvedValueOnce({ comments: [], nextCursor: 'page-2' })
        .mockResolvedValueOnce({
          comments: [
            {
              platformCommentId: 'platform-new',
              author: { id: 'author-1', name: 'Author' },
              content: 'from the second page',
              createdAt: '2026-01-01T00:00:00.000Z',
            },
          ],
        });

      await syncService.syncComments('org-1', post);

      expect(provider.fetchComments).toHaveBeenCalledTimes(2);
      expect(provider.fetchComments.mock.calls[1][3]).toBe('page-2');
      expect(syncRepository.softDeleteCommentsByIds).toHaveBeenCalledWith(
        ['stored-comment'],
        'org-1',
        expect.any(Date),
      );
    });

    it('keeps a locally posted reply that a top-level-only sweep does not return', async () => {
      // Hashnode's post.comments lists top-level comments only. The reply we
      // posted (own row, parent id set) is live on the platform but absent from
      // this sweep, so reconciliation must not treat it as deleted.
      provider.fetchComments.mockResolvedValue({
        comments: [
          {
            platformCommentId: 'platform-current',
            author: { id: 'author-1', name: 'Author' },
            content: 'still here',
            createdAt: '2026-12-12T00:00:00.000Z',
          },
        ],
      });
      syncRepository.getActiveCommentIds.mockResolvedValue([
        {
          id: 'stored-top-level-removed',
          platformCommentId: 'platform-old',
          parentPlatformCommentId: null,
        },
        {
          id: 'stored-own-reply',
          platformCommentId: 'platform-reply',
          parentPlatformCommentId: 'platform-current',
        },
      ]);

      await syncService.syncComments('org-1', post);

      expect(syncRepository.softDeleteCommentsByIds).toHaveBeenCalledWith(
        ['stored-top-level-removed'],
        'org-1',
        expect.any(Date),
      );
      expect(syncRepository.softDeleteCommentsByIds).not.toHaveBeenCalledWith(
        expect.arrayContaining(['stored-own-reply']),
        expect.anything(),
        expect.anything(),
      );
    });

    it('reconciles a direct comment anchored to the post id but keeps a reply to another comment', async () => {
      // Slack, Telegram, the Mastodon/Misskey families, and Bluesky store a
      // direct comment with the post's platform id as its parent. Those rows
      // are top-level and must still be reconciled when the sweep omits them.
      provider.fetchComments.mockResolvedValue({ comments: [] });
      syncRepository.getActiveCommentIds.mockResolvedValue([
        {
          id: 'stored-post-anchored',
          platformCommentId: 'platform-anchored',
          parentPlatformCommentId: 'release-1',
        },
        {
          id: 'stored-reply-to-comment',
          platformCommentId: 'platform-reply',
          parentPlatformCommentId: 'platform-anchored',
        },
      ]);

      await syncService.syncComments('org-1', post);

      expect(syncRepository.softDeleteCommentsByIds).toHaveBeenCalledWith(
        ['stored-post-anchored'],
        'org-1',
        expect.any(Date),
      );
      expect(syncRepository.softDeleteCommentsByIds).not.toHaveBeenCalledWith(
        expect.arrayContaining(['stored-reply-to-comment']),
        expect.anything(),
        expect.anything(),
      );
    });

    it('keeps a stored own nested reply that a full sync returns by bare id', async () => {
      syncRepository.getActiveCommentIds.mockResolvedValue([
        { id: 'stored-own-reply', platformCommentId: '789', isOwn: true },
      ]);
      provider.fetchComments.mockResolvedValue({
        comments: [
          {
            platformCommentId: '456',
            parentPlatformCommentId: undefined,
            author: { id: 'urn:li:person:parent', name: 'Parent' },
            content: 'parent',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
          {
            platformCommentId: '789',
            parentPlatformCommentId: '456',
            author: { id: 'urn:li:person:us', name: 'Us' },
            content: 'reply',
            createdAt: '2026-01-01T00:00:01.000Z',
          },
        ],
      });

      await syncService.syncComments('org-1', post);

      expect(syncRepository.getActiveCommentIds).toHaveBeenCalled();
      expect(syncRepository.softDeleteCommentsByIds).toHaveBeenCalledWith(
        [],
        'org-1',
        expect.any(Date),
      );
    });

    it('passes the provider time through and leaves a missing one undefined', async () => {
      provider.fetchComments
        .mockResolvedValueOnce({
          comments: [
            { platformCommentId: 'c-1', author: { id: 'a-1', name: 'A' }, content: 'x', createdAt: '' },
            { platformCommentId: 'c-2', author: { id: 'a-2', name: 'B' }, content: 'y', createdAt: '2026-01-02T03:04:05.000Z' },
          ],
        })
        .mockResolvedValue({ comments: [] });

      await syncService.syncComments('org-1', post);

      // An empty time must not become "now": the update would re-stamp the row.
      expect(syncRepository.upsertComment.mock.calls[0][0].platformCreatedAt).toBeUndefined();
      expect(syncRepository.upsertComment.mock.calls[1][0].platformCreatedAt).toEqual(
        new Date('2026-01-02T03:04:05.000Z'),
      );
    });

    it('captures the reconciliation snapshot before the provider fetch', async () => {
      const fetchStartedAt: Date[] = [];
      provider.fetchComments.mockImplementation(async () => {
        fetchStartedAt.push(new Date());
        return { comments: [] };
      });

      await syncService.syncComments('org-1', post);

      const activeSnapshot = syncRepository.getActiveCommentIds.mock.calls[0][2];
      const deleteSnapshot = syncRepository.softDeleteCommentsByIds.mock.calls[0][2];
      expect(activeSnapshot).toBeInstanceOf(Date);
      expect(deleteSnapshot).toBe(activeSnapshot);
      expect(activeSnapshot.getTime()).toBeLessThanOrEqual(fetchStartedAt[0].getTime());
    });

    it('keeps stored comments when the provider reports incomplete coverage', async () => {
      provider.fetchComments.mockResolvedValue({
        comments: [
          {
            platformCommentId: 'platform-new',
            author: { id: 'author-1', name: 'Author' },
            content: 'partial page',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        complete: false,
      });

      await syncService.syncComments('org-1', post);

      expect(syncRepository.upsertComment).toHaveBeenCalledTimes(1);
      expect(syncRepository.getActiveCommentIds).not.toHaveBeenCalled();
      expect(syncRepository.softDeleteCommentsByIds).not.toHaveBeenCalled();
    });

    it('does not reconcile an empty response from a time-bounded reader once the post is outside its window', async () => {
      provider.commentsCapabilities.readWindowDays = 7;
      provider.fetchComments.mockResolvedValue({ comments: [] });
      const oldPost = { ...post, publishDate: dayjs().subtract(8, 'day').toDate() };

      await syncService.syncComments('org-1', oldPost);

      expect(syncRepository.getActiveCommentIds).not.toHaveBeenCalled();
      expect(syncRepository.softDeleteCommentsByIds).not.toHaveBeenCalled();
    });

    it('still upserts comments returned for a post outside a time-bounded reader window', async () => {
      provider.commentsCapabilities.readWindowDays = 7;
      provider.fetchComments.mockResolvedValue({
        comments: [
          {
            platformCommentId: 'new-comment',
            author: { id: 'author-1', name: 'Author' },
            content: 'still here',
            createdAt: new Date().toISOString(),
          },
        ],
      });
      const oldPost = { ...post, publishDate: dayjs().subtract(8, 'day').toDate() };

      await syncService.syncComments('org-1', oldPost);

      expect(syncRepository.upsertComment).toHaveBeenCalledWith(
        expect.objectContaining({ platformCommentId: 'new-comment' }),
        { restoreDeleted: true },
      );
      expect(syncRepository.softDeleteCommentsByIds).not.toHaveBeenCalled();
    });

    it('reconciles a time-bounded reader inside its window', async () => {
      provider.commentsCapabilities.readWindowDays = 7;
      provider.fetchComments.mockResolvedValue({ comments: [] });
      const recentPost = { ...post, publishDate: dayjs().subtract(1, 'day').toDate() };

      await syncService.syncComments('org-1', recentPost);

      expect(syncRepository.softDeleteCommentsByIds).toHaveBeenCalledWith(
        ['stored-comment'],
        'org-1',
        expect.any(Date),
      );
    });

    it('does not reconcile a time-bounded reader when the post date is unknown', async () => {
      provider.commentsCapabilities.readWindowDays = 7;
      provider.fetchComments.mockResolvedValue({ comments: [] });
      const undatedPost = { ...post, publishDate: null };

      await syncService.syncComments('org-1', undatedPost);

      expect(syncRepository.softDeleteCommentsByIds).not.toHaveBeenCalled();
    });

    it('reconciles old posts for readers without a time window', async () => {
      provider.fetchComments.mockResolvedValue({ comments: [] });
      const oldPost = { ...post, publishDate: dayjs().subtract(8, 'day').toDate() };

      await syncService.syncComments('org-1', oldPost);

      expect(syncRepository.softDeleteCommentsByIds).toHaveBeenCalledWith(
        ['stored-comment'],
        'org-1',
        expect.any(Date),
      );
    });

    it('dispatches comment.new once per comment across repeated syncs', async () => {
      const comment = {
        platformCommentId: 'platform-existing',
        author: { id: 'author-1', name: 'Author', username: 'author' },
        content: 'hello',
        createdAt: '2026-01-01T00:00:00.000Z',
      };
      provider.fetchComments.mockResolvedValue({ comments: [comment] });
      // First sync: the comment is unknown. Second sync: the first sync inserted it.
      syncRepository.getKnownCommentIds
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ platformCommentId: 'platform-existing' }]);

      await syncService.syncComments('org-1', post);
      await syncService.syncComments('org-1', post);

      expect(syncWebhooksService.dispatchEvent).toHaveBeenCalledTimes(1);
      expect(syncWebhooksService.dispatchEvent).toHaveBeenCalledWith(
        'org-1',
        'comment.new',
        {
          postId: 'post-1',
          commentId: 'platform-existing',
          content: 'hello',
          authorName: 'Author',
          integrationId: 'integration-1',
        },
      );
      expect(syncRepository.getKnownCommentIds).toHaveBeenCalledWith(
        'integration-1',
        ['platform-existing'],
        'org-1',
      );
    });

    it('keys novelty by integration so a reply fetched by a sibling thread post does not re-fire', async () => {
      const postWithoutReply = { ...post, id: 'post-2' };
      provider.fetchComments.mockResolvedValue({
        comments: [
          {
            platformCommentId: 'platform-reply',
            author: { id: 'author-1', name: 'Author' },
            content: 'thread reply',
          },
        ],
      });
      // The reply row belongs to whichever thread post synced first; the sibling
      // post must still recognise it through the integration-keyed lookup.
      syncRepository.getKnownCommentIds
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ platformCommentId: 'platform-reply' }]);

      await syncService.syncComments('org-1', post);
      await syncService.syncComments('org-1', postWithoutReply);

      expect(syncWebhooksService.dispatchEvent).toHaveBeenCalledTimes(1);
      expect(syncRepository.getKnownCommentIds).toHaveBeenNthCalledWith(
        1,
        'integration-1',
        ['platform-reply'],
        'org-1',
      );
      expect(syncRepository.getKnownCommentIds).toHaveBeenNthCalledWith(
        2,
        'integration-1',
        ['platform-reply'],
        'org-1',
      );
    });

    it('does not dispatch comment.new for known or previously soft-deleted rows', async () => {
      provider.fetchComments.mockResolvedValue({
        comments: [
          {
            platformCommentId: 'platform-old',
            author: { id: 'author-1', name: 'Author' },
            content: 'already reported',
          },
        ],
      });
      syncRepository.getKnownCommentIds.mockResolvedValue([
        { platformCommentId: 'platform-old' },
      ]);

      await syncService.syncComments('org-1', post);

      expect(syncWebhooksService.dispatchEvent).not.toHaveBeenCalled();
    });

    it('keeps stored comments when the provider reports incomplete coverage', async () => {
      provider.fetchComments.mockResolvedValue({
        comments: [
          {
            platformCommentId: 'platform-new',
            author: { id: 'author-1', name: 'Author' },
            content: 'partial page',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        complete: false,
      });

      await syncService.syncComments('org-1', post);

      expect(syncRepository.upsertComment).toHaveBeenCalledTimes(1);
      expect(syncRepository.getActiveCommentIds).not.toHaveBeenCalled();
      expect(syncRepository.softDeleteCommentsByIds).not.toHaveBeenCalled();
    });

    it('skips providers without comment read support', async () => {
      provider.commentsCapabilities.read = false;

      await syncService.syncComments('org-1', post);

      expect(provider.fetchComments).not.toHaveBeenCalled();
      expect(syncRepository.softDeleteCommentsByIds).not.toHaveBeenCalled();
    });

    it('marks a fetched comment authored by the connected account as own', async () => {
      provider.fetchComments.mockResolvedValue({
        comments: [
          {
            platformCommentId: 'own-comment',
            author: { id: 'internal-1', name: 'Connected account' },
            content: 'Reply made outside Postmill',
            createdAt: '2024-01-01T00:00:00.000Z',
          },
        ],
      });

      await syncService.syncComments('org-1', post);

      expect(syncRepository.upsertComment).toHaveBeenCalledWith(
        expect.objectContaining({
          platformCommentId: 'own-comment',
          isOwn: true,
        }),
        { restoreDeleted: true },
      );
      expect(syncWebhooksService.dispatchEvent).not.toHaveBeenCalled();
    });

    it('matches a LinkedIn page actor URN against the bare internal id', async () => {
      const linkedinPagePost = {
        ...post,
        integration: {
          ...post.integration,
          providerIdentifier: 'linkedin-page',
          internalId: '123',
        },
      };
      provider.fetchComments.mockResolvedValue({
        comments: [
          {
            platformCommentId: 'own-linkedin-comment',
            author: { id: 'urn:li:organization:123', name: 'Our page' },
            content: 'Reply made outside Postmill',
            createdAt: '2024-01-01T00:00:00.000Z',
          },
        ],
      });

      await syncService.syncComments('org-1', linkedinPagePost);

      expect(syncRepository.upsertComment).toHaveBeenCalledWith(
        expect.objectContaining({
          platformCommentId: 'own-linkedin-comment',
          isOwn: true,
        }),
        { restoreDeleted: true },
      );
    });

    it('does not mark an external author as own', async () => {
      provider.fetchComments.mockResolvedValue({
        comments: [
          {
            platformCommentId: 'external-comment',
            author: { id: 'someone-else', name: 'Customer' },
            content: 'A customer question',
            createdAt: '2024-01-01T00:00:00.000Z',
          },
        ],
      });

      await syncService.syncComments('org-1', post);

      expect(syncRepository.upsertComment).toHaveBeenCalledWith(
        expect.objectContaining({
          platformCommentId: 'external-comment',
          isOwn: undefined,
        }),
        { restoreDeleted: true },
      );
    });

    it('stores a Discord thread message from the bot as own without firing the webhook', async () => {
      const discordPost = {
        ...post,
        integration: {
          ...post.integration,
          providerIdentifier: 'discord',
          internalId: 'guild-1',
        },
      };
      provider.fetchComments.mockResolvedValue({
        comments: [
          {
            platformCommentId: 'discord-bot-follow-up',
            parentPlatformCommentId: 'post-1',
            // `internalId` is the guild id, so the author id cannot match it;
            // the adapter asserts ownership after checking `author.bot` and
            // the bot's `/users/@me` id.
            author: { id: 'bot-user', name: 'Postmill' },
            content: 'Follow-up posted by the bot',
            createdAt: '2024-01-01T00:00:00.000Z',
            isOwn: true,
            raw: {
              channel_id: 'thread-1',
              author: { id: 'bot-user', bot: true },
            },
          },
        ],
      });

      await syncService.syncComments('org-1', discordPost);

      expect(syncRepository.upsertComment).toHaveBeenCalledWith(
        expect.objectContaining({
          platformCommentId: 'discord-bot-follow-up',
          authorId: 'bot-user',
          isOwn: true,
        }),
        { restoreDeleted: true },
      );
      expect(syncWebhooksService.dispatchEvent).not.toHaveBeenCalled();
    });

    it('fires the comment.new webhook for an incoming Discord comment', async () => {
      const discordPost = {
        ...post,
        integration: {
          ...post.integration,
          providerIdentifier: 'discord',
          internalId: 'guild-1',
        },
      };
      provider.fetchComments.mockResolvedValue({
        comments: [
          {
            platformCommentId: 'discord-customer-comment',
            author: { id: 'customer-1', name: 'Customer' },
            content: 'A customer question',
            createdAt: '2024-01-01T00:00:00.000Z',
          },
        ],
      });

      await syncService.syncComments('org-1', discordPost);

      expect(syncRepository.upsertComment).toHaveBeenCalledWith(
        expect.objectContaining({
          platformCommentId: 'discord-customer-comment',
          isOwn: undefined,
        }),
        { restoreDeleted: true },
      );
      expect(syncWebhooksService.dispatchEvent).toHaveBeenCalledWith(
        'org-1',
        'comment.new',
        expect.objectContaining({
          commentId: 'discord-customer-comment',
        }),
      );
    });

    it('does not match a WordPress guest who uses the channel name', async () => {
      const wordpressPost = {
        ...post,
        integration: {
          ...post.integration,
          providerIdentifier: 'wordpress',
          internalId: 'example.com_1',
          profile: 'admin',
        },
      };
      provider.fetchComments.mockResolvedValue({
        comments: [
          {
            platformCommentId: 'guest-comment',
            author: { id: '', name: 'admin', username: 'admin' },
            content: 'Guest comment',
            createdAt: '2024-01-01T00:00:00.000Z',
          },
        ],
      });

      await syncService.syncComments('org-1', wordpressPost);

      expect(syncRepository.upsertComment).toHaveBeenCalledWith(
        expect.objectContaining({
          platformCommentId: 'guest-comment',
          isOwn: undefined,
        }),
        { restoreDeleted: true },
      );
    });

    it('matches a Threads comment by handle when the reply has no author id', async () => {
      const threadsPost = {
        ...post,
        integration: {
          ...post.integration,
          providerIdentifier: 'threads',
          internalId: 'threads-self',
          profile: '@brand',
        },
      };
      provider.fetchComments.mockResolvedValue({
        comments: [
          {
            platformCommentId: 'threads-own-comment',
            author: { id: '', name: 'Brand', username: 'Brand' },
            content: 'Reply made outside Postmill',
            createdAt: '2024-01-01T00:00:00.000Z',
          },
        ],
      });

      await syncService.syncComments('org-1', threadsPost);

      expect(syncRepository.upsertComment).toHaveBeenCalledWith(
        expect.objectContaining({
          platformCommentId: 'threads-own-comment',
          isOwn: true,
        }),
        { restoreDeleted: true },
      );
    });

    it('matches a Reddit fullname against the bare internal id', async () => {
      const redditPost = {
        ...post,
        integration: {
          ...post.integration,
          providerIdentifier: 'reddit',
          internalId: 'abc12',
          profile: 'someone-else',
        },
      };
      provider.fetchComments.mockResolvedValue({
        comments: [
          {
            platformCommentId: 'reddit-own-comment',
            author: { id: 't2_abc12', name: 'Brand', username: 'brand' },
            content: 'Reply made outside Postmill',
            createdAt: '2024-01-01T00:00:00.000Z',
          },
        ],
      });

      await syncService.syncComments('org-1', redditPost);

      expect(syncRepository.upsertComment).toHaveBeenCalledWith(
        expect.objectContaining({
          platformCommentId: 'reddit-own-comment',
          isOwn: true,
        }),
        { restoreDeleted: true },
      );
    });

    it('stores a comment the adapter marks own as isOwn without firing comment.new', async () => {
      provider.fetchComments.mockResolvedValue({
        comments: [
          {
            platformCommentId: 'own-follow-up',
            author: { id: 'did:plc:abc', name: 'Connected account' },
            content: 'Part 2 of the thread',
            createdAt: '2024-01-01T00:00:00.000Z',
            isOwn: true,
          },
        ],
      });

      await syncService.syncComments('org-1', post);

      expect(syncRepository.upsertComment).toHaveBeenCalledWith(
        expect.objectContaining({
          platformCommentId: 'own-follow-up',
          isOwn: true,
        }),
        { restoreDeleted: true },
      );
      expect(syncWebhooksService.dispatchEvent).not.toHaveBeenCalled();
    });

    it('leaves a third-party comment unchanged and fires comment.new', async () => {
      provider.fetchComments.mockResolvedValue({
        comments: [
          {
            platformCommentId: 'customer-comment',
            author: { id: 'did:plc:customer', name: 'Customer' },
            content: 'A customer question',
            createdAt: '2024-01-01T00:00:00.000Z',
          },
        ],
      });

      await syncService.syncComments('org-1', post);

      expect(syncRepository.upsertComment).toHaveBeenCalledWith(
        expect.objectContaining({
          platformCommentId: 'customer-comment',
          isOwn: undefined,
        }),
        { restoreDeleted: true },
      );
      expect(syncWebhooksService.dispatchEvent).toHaveBeenCalledWith(
        'org-1',
        'comment.new',
        expect.objectContaining({ commentId: 'customer-comment' }),
      );
    });
    it('skips deletion reconciliation for queue-backed providers', async () => {
      provider.commentsCapabilities.reconcileDeletions = false;
      provider.fetchComments.mockResolvedValue({ comments: [] });

      await syncService.syncComments('org-1', post);

      expect(syncRepository.softDeleteCommentsByIds).not.toHaveBeenCalled();
    });

    describe('queue-backed comment sources (Telegram getUpdates)', () => {
      const makeQueuedProvider = (fetchCommentUpdates: any) => ({
        commentsCapabilities: {
          read: true,
          reply: true,
          like: false,
          reconcileDeletions: false,
        },
        fetchCommentUpdates,
      });

      // The post being synced lives in Telegram chat `-1001`; its platform
      // message id (release id) is `42`.
      const telegramPost = {
        id: 'post-1',
        organizationId: 'org-1',
        integrationId: 'integration-1',
        releaseId: '42',
        integration: {
          id: 'integration-1',
          organizationId: 'org-1',
          providerIdentifier: 'telegram',
          providerVersion: 'v1',
          providerConfigId: null,
          internalId: 'internal-1',
          token: '-1001',
          tokenExpiration: null,
          refreshNeeded: false,
        },
      } as any;

      const makeQueuedService = (
        fetchCommentUpdates: any,
        webhooks: { dispatchEvent: any } = {
          dispatchEvent: vi.fn().mockResolvedValue(undefined),
        }
      ) => {
        const integrationManager = {
          getSocialIntegrationUnchecked: vi
            .fn()
            .mockReturnValue(makeQueuedProvider(fetchCommentUpdates)),
          requireClientInformation: vi
            .fn()
            .mockResolvedValue({ client_id: 'bot-token' }),
        };
        return new SocialCommentsService(
          syncRepository,
          syncPostsService,
          integrationManager,
          { refresh: vi.fn() },
          integrationService,
          webhooks,
          {},
          guardrails as any,
          { getBrand: vi.fn() } as any,
          undefined,
          undefined,
        );
      };

      const makeUpdate = (
        chatId: string,
        postPlatformId: string,
        commentId: string,
        content: string,
      ) => ({
        chatPlatformId: chatId,
        postPlatformId,
        comment: {
          platformCommentId: commentId,
          author: { id: 'u1', name: 'Ada' },
          content,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      });

      it('passes the drained bot token so candidate resolution includes every config sharing it', async () => {
        const fetchCommentUpdates = vi.fn().mockResolvedValue({
          updates: [makeUpdate('-1001', '42', 'comment-1', 'hello')],
          nextCursor: '11',
        });
        syncRepository.getPostsByCommentQueueTargets.mockResolvedValue([]);
        const queuedService = makeQueuedService(fetchCommentUpdates);

        await queuedService.syncComments('org-1', telegramPost);

        expect(syncRepository.getCommentQueueIntegrationIds).toHaveBeenCalledWith(
          'telegram',
          'bot-token',
        );
        expect(syncRepository.getPostsByCommentQueueTargets).toHaveBeenCalledWith(
          'telegram',
          ['-1001'],
          ['42'],
          ['integration-1'],
        );
      });

      it('uses the env token when the drained client info has no client id', async () => {
        const fetchCommentUpdates = vi.fn().mockResolvedValue({
          updates: [makeUpdate('-1001', '42', 'comment-1', 'hello')],
          nextCursor: '11',
        });
        syncRepository.getCommentQueueIntegrationIds.mockResolvedValue([
          'integration-env',
        ]);
        syncRepository.getPostsByCommentQueueTargets.mockResolvedValue([]);
        const integrationManager = {
          getSocialIntegrationUnchecked: vi
            .fn()
            .mockReturnValue(makeQueuedProvider(fetchCommentUpdates)),
          requireClientInformation: vi
            .fn()
            .mockResolvedValue({ client_id: '', token: 'env-bot' }),
        };
        const queuedService = new SocialCommentsService(
          syncRepository,
          syncPostsService,
          integrationManager as any,
          { refresh: vi.fn() },
          integrationService,
          { dispatchEvent: vi.fn().mockResolvedValue(undefined) },
          {},
          guardrails as any,
          { getBrand: vi.fn() } as any,
          undefined,
          undefined,
        );

        await queuedService.syncComments('org-1', telegramPost);

        expect(syncRepository.getCommentQueueIntegrationIds).toHaveBeenCalledWith(
          'telegram',
          'env-bot',
        );
        expect(syncRepository.getPostsByCommentQueueTargets).toHaveBeenCalledWith(
          'telegram',
          ['-1001'],
          ['42'],
          ['integration-env'],
        );
      });

      it('keeps stored comments across consecutive syncs with an empty update queue', async () => {
        syncRepository.getPostsByCommentQueueTargets.mockResolvedValue([
          {
            id: 'post-1',
            releaseId: '42',
            integrationId: 'integration-1',
            organizationId: 'org-1',
            integration: { token: '-1001' },
          },
        ]);
        const fetchCommentUpdates = vi
          .fn()
          .mockResolvedValueOnce({
            updates: [makeUpdate('-1001', '42', 'comment-1', 'hello')],
            nextCursor: '11',
          })
          .mockResolvedValueOnce({ updates: [], nextCursor: undefined });

        const queuedService = makeQueuedService(fetchCommentUpdates);

        await queuedService.syncComments('org-1', telegramPost);
        await queuedService.syncComments('org-1', telegramPost);

        expect(syncRepository.upsertComment).toHaveBeenCalledTimes(1);
        expect(syncRepository.softDeleteCommentsByIds).not.toHaveBeenCalled();
        expect(syncRepository.getActiveCommentIds).not.toHaveBeenCalled();
        // Cursor stored only after the comment upsert, so the batch is durable
        // before Telegram acknowledges it on the next read.
        expect(mockRedisSet).toHaveBeenCalledWith(
          expect.stringContaining('comments:update-cursor:'),
          '11',
          'EX',
          expect.any(Number),
        );
      });

      it('leaves platformCreatedAt undefined for a drained reply without a time', async () => {
        const update = makeUpdate('-1001', '42', 'comment-1', 'no time');
        update.comment.createdAt = '';
        const fetchCommentUpdates = vi.fn().mockResolvedValue({
          updates: [update],
          nextCursor: '15',
        });
        syncRepository.getPostsByCommentQueueTargets.mockResolvedValue([
          {
            id: 'post-1',
            releaseId: '42',
            integrationId: 'integration-1',
            organizationId: 'org-1',
            integration: { token: '-1001' },
          },
        ]);
        const queuedService = makeQueuedService(fetchCommentUpdates);

        await queuedService.syncComments('org-1', telegramPost);

        // Never re-stamp a drained reply with "now": the upsert leaves the
        // stored platformCreatedAt untouched when the provider returned none.
        expect(syncRepository.upsertComment).toHaveBeenCalledWith(
          expect.objectContaining({
            platformCommentId: 'comment-1',
            platformCreatedAt: undefined,
          }),
        );
      });

      it("dispatches another post's reply to that post when the current post syncs first", async () => {
        const fetchCommentUpdates = vi.fn().mockResolvedValue({
          updates: [
            makeUpdate('-1001', '42', 'comment-a', 'reply on A'),
            makeUpdate('-1001', '77', 'comment-b', 'reply on B'),
          ],
          nextCursor: '12',
        });
        syncRepository.getPostsByCommentQueueTargets.mockResolvedValue([
          {
            id: 'post-1',
            releaseId: '42',
            integrationId: 'integration-1',
            organizationId: 'org-1',
            integration: { token: '-1001' },
          },
          {
            id: 'post-b',
            releaseId: '77',
            integrationId: 'integration-b',
            organizationId: 'org-1',
            integration: { token: '-1001' },
          },
        ]);
        const queuedService = makeQueuedService(fetchCommentUpdates);

        await queuedService.syncComments('org-1', telegramPost);

        expect(
          syncRepository.getPostsByCommentQueueTargets,
        ).toHaveBeenCalledWith('telegram', ['-1001'], ['42', '77'], ['integration-1']);
        expect(syncRepository.upsertComment).toHaveBeenCalledWith(
          expect.objectContaining({
            postId: 'post-b',
            integrationId: 'integration-b',
            platformCommentId: 'comment-b',
          }),
        );
        expect(syncPostsService.updateCommentCount).toHaveBeenCalledWith(
          'post-b',
          expect.any(Number),
          'org-1',
        );
        // The current post is untouched by the other post's reply, and nothing
        // is reconciled away on an authoritative-looking empty page.
        expect(syncRepository.softDeleteCommentsByIds).not.toHaveBeenCalled();
      });

      it('matches album comments against every message id in a compound release id', async () => {
        const fetchCommentUpdates = vi.fn().mockResolvedValue({
          updates: [
            makeUpdate('-1001', '42', 'comment-42', 'reply to first album item'),
            makeUpdate('-1001', '43', 'comment-43', 'reply to second album item'),
          ],
          nextCursor: '16',
        });
        syncRepository.getPostsByCommentQueueTargets.mockResolvedValue([
          {
            id: 'album-post',
            releaseId: '42,43',
            integrationId: 'integration-1',
            organizationId: 'org-1',
            integration: { token: '-1001' },
          },
        ]);
        const queuedService = makeQueuedService(fetchCommentUpdates);

        await queuedService.syncComments('org-1', telegramPost);

        expect(
          syncRepository.getPostsByCommentQueueTargets,
        ).toHaveBeenCalledWith('telegram', ['-1001'], ['42', '43'], ['integration-1']);
        expect(syncRepository.upsertComment).toHaveBeenCalledWith(
          expect.objectContaining({
            postId: 'album-post',
            platformCommentId: 'comment-42',
          }),
        );
        expect(syncRepository.upsertComment).toHaveBeenCalledWith(
          expect.objectContaining({
            postId: 'album-post',
            platformCommentId: 'comment-43',
          }),
        );
        expect(syncPostsService.updateCommentCount).toHaveBeenCalledWith(
          'album-post',
          expect.any(Number),
          'org-1',
        );
      });

      it('scopes replies to their chat and only targets Telegram posts in that chat', async () => {
        const fetchCommentUpdates = vi.fn().mockResolvedValue({
          updates: [
            makeUpdate('-1001', '42', 'comment-a', 'reply on the synced chat'),
            makeUpdate('-2002', '42', 'comment-other-chat', 'reply in another chat'),
          ],
          nextCursor: '13',
        });
        // `-2002` is not a connected Postmill chat, and the WordPress post with
        // releaseId 42 is a different provider: neither may receive the reply.
        syncRepository.getPostsByCommentQueueTargets.mockResolvedValue([
          {
            id: 'post-1',
            releaseId: '42',
            integrationId: 'integration-1',
            organizationId: 'org-1',
            integration: { token: '-1001' },
          },
        ]);
        const queuedService = makeQueuedService(fetchCommentUpdates);

        await queuedService.syncComments('org-1', telegramPost);

        // Both chats are queried, but only the synced chat's post matches.
        expect(
          syncRepository.getPostsByCommentQueueTargets,
        ).toHaveBeenCalledWith('telegram', ['-1001', '-2002'], ['42'], ['integration-1']);
        expect(syncRepository.upsertComment).toHaveBeenCalledTimes(1);
        expect(syncRepository.upsertComment).toHaveBeenCalledWith(
          expect.objectContaining({
            organizationId: 'org-1',
            postId: 'post-1',
            platformCommentId: 'comment-a',
          }),
        );
        expect(syncRepository.upsertComment).not.toHaveBeenCalledWith(
          expect.objectContaining({ platformCommentId: 'comment-other-chat' }),
        );
      });

      it('stores a reply to a stored comment as a child of that comment', async () => {
        const fetchCommentUpdates = vi.fn().mockResolvedValue({
          updates: [makeUpdate('-1001', '100', 'nested-1', 'reply to a comment')],
          nextCursor: '16',
        });
        // The replied-to message is a comment, not a post, so the post lookup
        // misses and the stored-comment lookup resolves the owning post.
        syncRepository.getPostsByCommentQueueTargets.mockResolvedValue([]);
        syncRepository.getCommentsByCommentQueueReplyTargets.mockResolvedValue([
          {
            chatPlatformId: '-1001',
            platformCommentId: '100',
            postId: 'post-1',
            organizationId: 'org-1',
            integrationId: 'integration-1',
          },
        ]);
        const queuedService = makeQueuedService(fetchCommentUpdates);

        await queuedService.syncComments('org-1', telegramPost);

        expect(
          syncRepository.getCommentsByCommentQueueReplyTargets,
        ).toHaveBeenCalledWith('telegram', ['-1001'], ['100'], ['integration-1']);
        expect(syncRepository.upsertComment).toHaveBeenCalledWith(
          expect.objectContaining({
            organizationId: 'org-1',
            postId: 'post-1',
            integrationId: 'integration-1',
            platformCommentId: 'nested-1',
            parentPlatformCommentId: '100',
          }),
        );
        expect(syncPostsService.updateCommentCount).toHaveBeenCalledWith(
          'post-1',
          expect.any(Number),
          'org-1',
        );
        // The batch is persisted before Telegram acknowledges it on the next read.
        expect(mockRedisSet).toHaveBeenCalledWith(
          expect.stringContaining('comments:update-cursor:'),
          '16',
          'EX',
          expect.any(Number),
        );
      });

      it('threads a reply under a comment stored earlier in the same drain', async () => {
        const fetchCommentUpdates = vi.fn().mockResolvedValue({
          updates: [
            makeUpdate('-1001', '42', '101', 'top-level reply'),
            makeUpdate('-1001', '101', 'nested-1', 'same-batch nested reply'),
          ],
          nextCursor: '17',
        });
        syncRepository.getPostsByCommentQueueTargets.mockResolvedValue([
          {
            id: 'post-1',
            releaseId: '42',
            integrationId: 'integration-1',
            organizationId: 'org-1',
            integration: { token: '-1001' },
          },
        ]);
        const queuedService = makeQueuedService(fetchCommentUpdates);

        await queuedService.syncComments('org-1', telegramPost);

        // The parent comment is not in the database yet; it was persisted earlier
        // in this batch, so the child must still attach to it and to its post.
        expect(syncRepository.getCommentsByCommentQueueReplyTargets).toHaveBeenCalledWith(
          'telegram',
          ['-1001'],
          ['101'],
          ['integration-1'],
        );
        expect(syncRepository.upsertComment).toHaveBeenCalledWith(
          expect.objectContaining({
            postId: 'post-1',
            platformCommentId: 'nested-1',
            parentPlatformCommentId: '101',
          }),
        );
      });

      it("keys a same-drain parent by the comment's own chat, not the dispatched channel", async () => {
        // A linked discussion-group comment is dispatched under the channel
        // post it replies to, but its message (and every reply to it) lives in
        // the group chat.
        const groupComment = makeUpdate(
          '-100CHAN',
          '42',
          '501',
          'group comment',
        );
        groupComment.comment.raw = { chat: { id: '-100GROUP' } };
        const nestedReply = makeUpdate(
          '-100GROUP',
          '501',
          'nested-1',
          'reply to a group comment',
        );
        const fetchCommentUpdates = vi.fn().mockResolvedValue({
          updates: [groupComment, nestedReply],
          nextCursor: '18',
        });
        syncRepository.getPostsByCommentQueueTargets.mockResolvedValue([
          {
            id: 'post-1',
            releaseId: '42',
            integrationId: 'integration-1',
            organizationId: 'org-1',
            integration: { token: '-100CHAN' },
          },
        ]);
        const queuedService = makeQueuedService(fetchCommentUpdates);

        await queuedService.syncComments('org-1', telegramPost);

        expect(syncRepository.upsertComment).toHaveBeenCalledWith(
          expect.objectContaining({
            postId: 'post-1',
            platformCommentId: '501',
          }),
        );
        // Without keying by the comment's raw chat, the reply misses the
        // same-drain map, the stored lookup already ran, and the reply is
        // dropped while the cursor acknowledges it.
        expect(syncRepository.upsertComment).toHaveBeenCalledWith(
          expect.objectContaining({
            postId: 'post-1',
            platformCommentId: 'nested-1',
            parentPlatformCommentId: '501',
          }),
        );
      });

      it("persists another organization's reply on that organization's post", async () => {
        const fetchCommentUpdates = vi.fn().mockResolvedValue({
          updates: [makeUpdate('-2002', '77', 'comment-org2', 'reply on org 2')],
          nextCursor: '14',
        });
        // The platform bot is shared by every org, so a drain triggered by
        // org-1 can carry a reply for a channel in org-2.
        syncRepository.getPostsByCommentQueueTargets.mockResolvedValue([
          {
            id: 'post-org2',
            releaseId: '77',
            integrationId: 'integration-org2',
            organizationId: 'org-2',
            integration: { token: '-2002' },
          },
        ]);
        const queuedService = makeQueuedService(fetchCommentUpdates);

        await queuedService.syncComments('org-1', telegramPost);

        expect(syncRepository.upsertComment).toHaveBeenCalledWith(
          expect.objectContaining({
            organizationId: 'org-2',
            postId: 'post-org2',
            integrationId: 'integration-org2',
            platformCommentId: 'comment-org2',
          }),
        );
        expect(syncPostsService.updateCommentCount).toHaveBeenCalledWith(
          'post-org2',
          expect.any(Number),
          'org-2',
        );
        // The cursor advances only after the update was placed, so the shared
        // bot never acknowledges a reply that had nowhere to go.
        expect(mockRedisSet).toHaveBeenCalledWith(
          expect.stringContaining('comments:update-cursor:'),
          '14',
          'EX',
          expect.any(Number),
        );
      });

      it('does not advance the cursor when the drain fails', async () => {
        const fetchCommentUpdates = vi.fn().mockRejectedValue(new Error('boom'));
        const queuedService = makeQueuedService(fetchCommentUpdates);

        await queuedService.syncComments('org-1', telegramPost);

        expect(mockRedisSet).not.toHaveBeenCalled();
        expect(syncRepository.softDeleteCommentsByIds).not.toHaveBeenCalled();
      });

      it.each(['countComments', 'updateCommentCount'])(
        'keeps the cursor unset when %s fails and retries without duplicates',
        async (failingStep) => {
          const fetchCommentUpdates = vi.fn().mockResolvedValue({
            updates: [makeUpdate('-1001', '42', '101', 'hello')],
            nextCursor: '101',
          });
          syncRepository.getPostsByCommentQueueTargets.mockResolvedValue([
            {
              id: 'post-1',
              releaseId: '42',
              integrationId: 'integration-1',
              organizationId: 'org-1',
              integration: { token: '-1001' },
            },
          ]);
          const storedCommentIds = new Set<string>();
          syncRepository.getKnownCommentIds.mockImplementation(async () =>
            [...storedCommentIds].map((platformCommentId) => ({
              platformCommentId,
            }))
          );
          syncRepository.upsertComment.mockImplementation(async (data: any) => {
            storedCommentIds.add(data.platformCommentId);
          });
          syncRepository.countComments.mockResolvedValue(1);
          if (failingStep === 'countComments') {
            syncRepository.countComments.mockRejectedValueOnce(
              new Error('count failed')
            );
          } else {
            syncPostsService.updateCommentCount.mockRejectedValueOnce(
              new Error('count update failed')
            );
          }
          const webhooks = {
            dispatchEvent: vi.fn().mockResolvedValue(undefined),
          };
          const queuedService = makeQueuedService(fetchCommentUpdates, webhooks);

          await expect(
            queuedService.syncComments('org-1', telegramPost)
          ).rejects.toThrow('count');
          expect(mockRedisSet).not.toHaveBeenCalled();
          expect(storedCommentIds.size).toBe(1);
          expect(webhooks.dispatchEvent).toHaveBeenCalledTimes(1);

          await queuedService.syncComments('org-1', telegramPost);

          expect(syncRepository.countComments).toHaveBeenCalledTimes(2);
          expect(syncPostsService.updateCommentCount).toHaveBeenLastCalledWith(
            'post-1',
            1,
            'org-1'
          );
          expect(storedCommentIds.size).toBe(1);
          expect(syncRepository.upsertComment).toHaveBeenCalledTimes(2);
          expect(webhooks.dispatchEvent).toHaveBeenCalledTimes(1);
          expect(mockRedisSet).toHaveBeenCalledWith(
            expect.stringContaining('comments:update-cursor:telegram:'),
            '101',
            'EX',
            expect.any(Number)
          );
        }
      );

      it('persists replies handed over by the connect poll before acknowledging', async () => {
        syncRepository.getPostsByCommentQueueTargets.mockResolvedValue([
          {
            id: 'post-1',
            releaseId: '42',
            integrationId: 'integration-1',
            organizationId: 'org-1',
            integration: { token: '-1001' },
          },
        ]);
        const webhooks = { dispatchEvent: vi.fn().mockResolvedValue(undefined) };
        const queuedService = makeQueuedService(vi.fn(), webhooks);

        await queuedService.persistQueuedCommentReplies(
          'telegram',
          [makeUpdate('-1001', '42', 'comment-connect', 'reply while connecting')],
          '21',
          { client_id: 'bot-token' },
          null
        );

        // Same resolution and write path as a drain: the reply is stored before
        // the cursor that acknowledges its page.
        expect(syncRepository.upsertComment).toHaveBeenCalledWith(
          expect.objectContaining({
            organizationId: 'org-1',
            postId: 'post-1',
            integrationId: 'integration-1',
            platformCommentId: 'comment-connect',
          })
        );
        expect(syncPostsService.updateCommentCount).toHaveBeenCalled();
        expect(syncRepository.getCommentQueueIntegrationIds).toHaveBeenCalledWith(
          'telegram',
          'bot-token',
        );
        expect(mockRedisSet).toHaveBeenCalledWith(
          expect.stringContaining('comments:update-cursor:telegram:'),
          '21',
          'EX',
          expect.any(Number)
        );
        // The connect-time write is the reply's only consumer: the stored
        // cursor now skips it in every later drain, so this pass must dispatch
        // its `comment.new` webhook itself.
        expect(webhooks.dispatchEvent).toHaveBeenCalledTimes(1);
        expect(webhooks.dispatchEvent).toHaveBeenCalledWith(
          'org-1',
          'comment.new',
          expect.objectContaining({
            postId: 'post-1',
            commentId: 'comment-connect',
            integrationId: 'integration-1',
          })
        );
      });

      it('stores cursor progress for a page with no replies', async () => {
        const queuedService = makeQueuedService(vi.fn());

        await queuedService.persistQueuedCommentReplies(
          'telegram',
          [],
          '31',
          { client_id: 'bot-token' }
        );

        expect(
          syncRepository.getPostsByCommentQueueTargets
        ).not.toHaveBeenCalled();
        expect(syncRepository.upsertComment).not.toHaveBeenCalled();
        expect(mockRedisSet).toHaveBeenCalledWith(
          expect.stringContaining('comments:update-cursor:telegram:'),
          '31',
          'EX',
          expect.any(Number)
        );
      });

      it('reads the stored bot cursor for the connect poll', async () => {
        mockRedisGet.mockResolvedValueOnce('41');
        const queuedService = makeQueuedService(vi.fn());

        await expect(
          queuedService.getQueuedCommentCursor('telegram', {
            client_id: 'bot-token',
          } as any)
        ).resolves.toBe('41');
        // The key is hashed from the credential, so the token is not in Redis.
        expect(mockRedisGet).toHaveBeenCalledWith(
          expect.stringContaining('comments:update-cursor:telegram:')
        );
        expect(mockRedisGet.mock.calls[0][0]).not.toContain('bot-token');
      });

      it('serializes two replica drains of one update so one comment.new webhook fires', async () => {
        syncRepository.getPostsByCommentQueueTargets.mockResolvedValue([
          {
            id: 'post-1',
            releaseId: '42',
            integrationId: 'integration-1',
            organizationId: 'org-1',
            integration: { token: '-1001' },
          },
        ]);
        const heldLocks = new Map<string, string>();
        let lockSeq = 0;
        mockAcquireLock.mockImplementation(async (key: string) => {
          if (heldLocks.has(key)) return null;
          const token = `owner-${++lockSeq}`;
          heldLocks.set(key, token);
          return token;
        });
        mockReleaseLock.mockImplementation(async (key: string, token: string) => {
          if (heldLocks.get(key) === token) heldLocks.delete(key);
        });

        let releaseFirstFetch!: () => void;
        let markFetchStarted!: () => void;
        const fetchStarted = new Promise<void>((resolve) => {
          markFetchStarted = resolve;
        });
        let fetchCalls = 0;
        const fetchCommentUpdates = vi.fn(async () => {
          fetchCalls++;
          if (fetchCalls === 1) {
            markFetchStarted();
            await new Promise<void>((resolve) => {
              releaseFirstFetch = resolve;
            });
          }
          return {
            updates: [makeUpdate('-1001', '42', 'comment-race', 'hello')],
            nextCursor: '43',
          };
        });
        const webhooks = { dispatchEvent: vi.fn().mockResolvedValue(undefined) };
        const replicaA = makeQueuedService(fetchCommentUpdates, webhooks);
        const replicaB = makeQueuedService(fetchCommentUpdates, webhooks);

        const drainA = replicaA.syncComments('org-1', telegramPost);
        await fetchStarted;
        // Replica B arrives while A holds the per-bot lease: it skips the tick
        // instead of polling and persisting the same unacknowledged update.
        await expect(
          replicaB.syncComments('org-1', telegramPost)
        ).resolves.toEqual([]);
        expect(fetchCommentUpdates).toHaveBeenCalledTimes(1);

        releaseFirstFetch();
        await drainA;

        expect(webhooks.dispatchEvent).toHaveBeenCalledTimes(1);
        expect(webhooks.dispatchEvent).toHaveBeenCalledWith(
          'org-1',
          'comment.new',
          expect.objectContaining({ commentId: 'comment-race' })
        );
        expect(mockReleaseLock).toHaveBeenCalledWith(
          expect.stringContaining(':lease'),
          expect.any(String)
        );
      });

      it('gates comment.new on the atomic insert outcome when two replicas persist the same update', async () => {
        syncRepository.getPostsByCommentQueueTargets.mockResolvedValue([
          {
            id: 'post-1',
            releaseId: '42',
            integrationId: 'integration-1',
            organizationId: 'org-1',
            integration: { token: '-1001' },
          },
        ]);
        let firstAtomicWrite = true;
        syncRepository.upsertCommentWithCreated.mockImplementation(
          async () => {
            await Promise.resolve();
            const created = firstAtomicWrite;
            firstAtomicWrite = false;
            return { comment: {}, created };
          }
        );
        const webhooks = { dispatchEvent: vi.fn().mockResolvedValue(undefined) };
        const replicaA = makeQueuedService(vi.fn(), webhooks);
        const replicaB = makeQueuedService(vi.fn(), webhooks);
        const update = makeUpdate('-1001', '42', 'comment-duplicate', 'hello');

        await Promise.all([
          replicaA.persistQueuedCommentReplies(
            'telegram',
            [update],
            '43',
            { client_id: 'bot-token' },
            null
          ),
          replicaB.persistQueuedCommentReplies(
            'telegram',
            [update],
            '43',
            { client_id: 'bot-token' },
            null
          ),
        ]);

        expect(syncRepository.upsertCommentWithCreated).toHaveBeenCalledTimes(2);
        expect(webhooks.dispatchEvent).toHaveBeenCalledTimes(1);
        expect(webhooks.dispatchEvent).toHaveBeenCalledWith(
          'org-1',
          'comment.new',
          expect.objectContaining({ commentId: 'comment-duplicate' })
        );
      });
    });
  });

  describe('comment reply capability', () => {
    const post = {
      id: 'post-1',
      organizationId: 'org-1',
      integrationId: 'integration-1',
      releaseId: 'release-1',
      integration: {
        id: 'integration-1',
        organizationId: 'org-1',
        providerIdentifier: 'devto',
        providerVersion: 'v1',
        providerConfigId: null,
        internalId: 'internal-1',
        token: 'token',
        tokenExpiration: null,
      },
    } as any;

    beforeEach(() => {
      postsService.getPostById = vi.fn().mockResolvedValue(post);
      repository.getComments = vi.fn().mockResolvedValue([]);
      repository.getUnreadCount = vi.fn().mockResolvedValue(0);
    });

    it('tells the UI when the provider cannot reply to comments', async () => {
      integrationManager.getSocialIntegrationUnchecked = vi
        .fn()
        .mockReturnValue({ commentsCapabilities: { read: true, reply: false, like: true } });

      await expect(service.getComments('org-1', 'user-1', 'post-1')).resolves.toMatchObject({
        canReply: false,
      });
    });

    it('keeps replies enabled when the provider supports them', async () => {
      integrationManager.getSocialIntegrationUnchecked = vi
        .fn()
        .mockReturnValue({ commentsCapabilities: { read: true, reply: true, like: true } });

      await expect(service.getComments('org-1', 'user-1', 'post-1')).resolves.toMatchObject({
        canReply: true,
      });
    });

    it('disables replies while comment sync is paused for missing scopes', async () => {
      post.integration.commentsRefreshNeeded = true;
      integrationManager.getSocialIntegrationUnchecked = vi
        .fn()
        .mockReturnValue({ commentsCapabilities: { read: true, reply: true, like: true } });

      try {
        await expect(service.getComments('org-1', 'user-1', 'post-1')).resolves.toMatchObject({
          canReply: false,
        });
      } finally {
        delete (post.integration as any).commentsRefreshNeeded;
      }
    });

    it('rejects a reply request when the provider turns replies off', async () => {
      const replyToComment = vi.fn();
      repository.getCommentById = vi.fn().mockResolvedValue({
        id: 'comment-1',
        postId: 'post-1',
        integrationId: 'integration-1',
        platformCommentId: 'platform-1',
        authorId: 'author-1',
        authorName: 'Author',
        likeCount: 0,
        platformCreatedAt: new Date(),
      });
      integrationManager.getSocialIntegrationUnchecked = vi.fn().mockReturnValue({
        commentsCapabilities: { read: true, reply: false, like: false },
        replyToComment,
      });

      await expect(
        service.replyToComment('org-1', 'user-1', 'post-1', 'comment-1', 'Hello'),
      ).rejects.toThrow('Replying to comments is not supported for this channel');
      expect(replyToComment).not.toHaveBeenCalled();
    });
  });

  describe('Discord comment target', () => {
    const makePost = (
      providerIdentifier = 'discord',
      settings: string | null = JSON.stringify({ channel: 'channel-9' }),
    ) =>
      ({
        id: 'post-1',
        organizationId: 'org-1',
        integrationId: 'integration-1',
        releaseId: 'message-1',
        settings,
        integration: {
          id: 'integration-1',
          organizationId: 'org-1',
          providerIdentifier,
          providerVersion: 'v1',
          providerConfigId: null,
          internalId: 'guild-1',
          token: 'token',
          tokenExpiration: null,
          refreshNeeded: false,
          name: 'Postmill',
          profile: 'postmill',
          picture: null,
        },
      }) as any;

    const makeComment = (raw: string | null = JSON.stringify({ channel_id: 'thread-9' })) =>
      ({
        id: 'comment-row-1',
        postId: 'post-1',
        integrationId: 'integration-1',
        platformCommentId: 'comment-1',
        authorId: 'author-1',
        authorName: 'Author',
        authorUsername: 'author',
        authorPicture: null,
        content: 'hello',
        raw,
      }) as any;

    const makeService = () => {
      const commentRepository = {
        getCommentById: vi.fn(),
        upsertComment: vi.fn(),
        getActiveCommentIds: vi.fn().mockResolvedValue([]),
        getKnownCommentIds: vi.fn().mockResolvedValue([]),
        softDeleteCommentsByIds: vi.fn(),
        countComments: vi.fn().mockResolvedValue(0),
      };
      const posts = {
        getPostById: vi.fn(),
        updateCommentCount: vi.fn(),
      };
      const provider = {
        commentsCapabilities: { read: true, reply: true, like: true },
        fetchComments: vi.fn().mockResolvedValue({ comments: [] }),
        replyToComment: vi.fn().mockResolvedValue({
          platformCommentId: 'new-comment',
          author: { id: 'bot', name: 'Postmill' },
          content: 'reply',
          createdAt: new Date().toISOString(),
        }),
        likeComment: vi.fn().mockResolvedValue({ liked: true }),
      };
      const integrationManager = {
        getSocialIntegrationUnchecked: vi.fn().mockReturnValue(provider),
        requireClientInformation: vi.fn().mockResolvedValue({ token: 'bot-token' }),
      };
      const socialCommentsService = new SocialCommentsService(
        commentRepository,
        posts,
        integrationManager,
        { refresh: vi.fn() },
        { refreshNeeded: vi.fn(), disconnectChannel: vi.fn() },
        { dispatchEvent: vi.fn() },
        {},
        { checkOutput: vi.fn() } as any,
        { getBrand: vi.fn() } as any,
        undefined,
        undefined,
      );
      (socialCommentsService as any).refreshTokenIfExpired = vi
        .fn()
        .mockResolvedValue({ token: 'token' });

      return { socialCommentsService, commentRepository, posts, provider };
    };

    it('syncs Discord comments from the post channel, not the guild id', async () => {
      const { socialCommentsService, provider } = makeService();
      const post = makePost();

      await socialCommentsService.syncComments('org-1', post);

      expect(provider.fetchComments).toHaveBeenCalledWith(
        'channel-9',
        'token',
        'message-1',
        undefined,
        post.integration,
        { token: 'bot-token' },
        { channel: 'channel-9' },
      );
    });

    it('replies in the channel the Discord comment lives in', async () => {
      const { socialCommentsService, commentRepository, posts, provider } =
        makeService();
      const post = makePost();
      commentRepository.getCommentById.mockResolvedValue(makeComment());
      posts.getPostById.mockResolvedValue(post);

      await socialCommentsService.replyToComment(
        'org-1',
        'user-1',
        'post-1',
        'comment-row-1',
        'reply',
      );

      expect(provider.replyToComment).toHaveBeenCalledWith(
        'thread-9',
        'token',
        'message-1',
        'comment-1',
        'reply',
        post.integration,
        { token: 'bot-token' },
        { channel: 'channel-9' },
        { parentCommentRaw: JSON.stringify({ channel_id: 'thread-9' }) },
      );
    });

    it('likes in the channel the Discord comment lives in', async () => {
      const { socialCommentsService, commentRepository, posts, provider } =
        makeService();
      const post = makePost();
      commentRepository.getCommentById.mockResolvedValue(makeComment());
      posts.getPostById.mockResolvedValue(post);

      await socialCommentsService.likeComment(
        'org-1',
        'user-1',
        'post-1',
        'comment-row-1',
        true,
      );

      expect(provider.likeComment).toHaveBeenCalledWith(
        'thread-9',
        'token',
        'message-1',
        'comment-1',
        true,
        post.integration,
        { token: 'bot-token' },
      );
    });

    it('falls back to the post channel when the comment has no raw channel', async () => {
      const { socialCommentsService, commentRepository, posts, provider } =
        makeService();
      const post = makePost();
      commentRepository.getCommentById.mockResolvedValue(makeComment(null));
      posts.getPostById.mockResolvedValue(post);

      await socialCommentsService.replyToComment(
        'org-1',
        'user-1',
        'post-1',
        'comment-row-1',
        'reply',
      );

      expect(provider.replyToComment.mock.calls[0][0]).toBe('channel-9');
    });

    it('replies to a Discord post in the post channel', async () => {
      const { socialCommentsService, posts, provider } = makeService();
      const post = makePost();
      posts.getPostById.mockResolvedValue(post);

      await socialCommentsService.replyToPost(
        'org-1',
        'user-1',
        'post-1',
        'reply',
      );

      expect(provider.replyToComment.mock.calls[0][0]).toBe('channel-9');
      expect(provider.replyToComment.mock.calls[0][3]).toBe('message-1');
    });

    it('keeps integration.internalId for non-Discord providers', async () => {
      const { socialCommentsService, provider } = makeService();
      await socialCommentsService.syncComments('org-1', makePost('linkedin'));

      expect(provider.fetchComments.mock.calls[0][0]).toBe('guild-1');
    });
  });

  describe('inbox replies VPN egress', () => {
    const vpnDispatcher = { id: 'vpn-dispatcher-1' };

    const build = () => {
      const seen: {
        refresh?: unknown;
        reply?: unknown;
        like?: unknown;
      } = {};
      const integration = {
        id: 'int-1',
        organizationId: 'org-1',
        providerIdentifier: 'x',
        providerVersion: 'v1',
        providerConfigId: 'cfg-1',
        internalId: 'internal-1',
        token: 'token',
        tokenExpiration: new Date(Date.now() - 60_000),
      };
      const provider = {
        commentsCapabilities: { read: true, reply: true, like: true },
        refreshWait: false,
        replyToComment: vi.fn(async () => {
          seen.reply = getVpnDispatcher();
          return {
            platformCommentId: 'platform-new',
            author: {
              id: 'me',
              name: 'Me',
              username: 'me',
              picture: null,
            },
            content: 'reply',
            likeCount: 0,
            replyCount: 0,
            likedByMe: false,
            createdAt: new Date(),
          };
        }),
        likeComment: vi.fn(async () => {
          seen.like = getVpnDispatcher();
          return { liked: true, likeCount: 1 };
        }),
      };
      const repository = {
        getCommentById: vi.fn().mockResolvedValue({
          id: 'c-1',
          postId: 'post-1',
          integrationId: 'int-1',
          platformCommentId: 'platform-1',
          authorId: 'author-1',
          authorName: 'Author',
          authorPicture: null,
          content: 'hello',
          likeCount: 0,
          platformCreatedAt: new Date(),
        }),
        upsertComment: vi.fn().mockResolvedValue({}),
      };
      const posts = {
        getPostById: vi.fn().mockResolvedValue({
          id: 'post-1',
          releaseId: 'release-1',
          integrationId: 'int-1',
          integration,
        }),
      };
      const manager = {
        getSocialIntegrationUnchecked: vi.fn().mockReturnValue(provider),
        requireClientInformation: vi.fn().mockResolvedValue(undefined),
      };
      const refresh = vi.fn(async () => {
        seen.refresh = getVpnDispatcher();
        return { accessToken: 'fresh-token' };
      });
      const egress = new ChannelEgressService(
        {
          getVpnSelectionForIntegration: vi.fn().mockResolvedValue({
            identifier: 'custom-proxy',
            regionId: 'region-1',
            vpnVersion: 'v1',
          }),
        } as any,
        {
          resolveProxyForChannel: vi
            .fn()
            .mockResolvedValue({ region: { id: 'region-1' } }),
        } as any,
        { get: vi.fn().mockReturnValue(vpnDispatcher) } as any
      );
      const egressService = new SocialCommentsService(
        repository,
        posts,
        manager,
        { refresh },
        { disconnectChannel: vi.fn() },
        { dispatchEvent: vi.fn().mockResolvedValue(undefined) },
        {},
        {
          checkOutput: vi.fn().mockImplementation((message: string) => Promise.resolve(message)),
        } as any,
        { getBrand: vi.fn() } as any,
        undefined,
        undefined,
        egress
      );
      return { service: egressService, seen };
    };

    it('runs an inbox comment reply on the channel dispatcher', async () => {
      const { service, seen } = build();

      await service.replyToComment('org-1', 'user-1', 'post-1', 'c-1', 'reply');

      expect(seen.refresh).toBe(vpnDispatcher);
      expect(seen.reply).toBe(vpnDispatcher);
      expect(getVpnDispatcher()).toBeUndefined();
    });

    it('runs an inbox post reply on the channel dispatcher', async () => {
      const { service, seen } = build();

      await service.replyToPost('org-1', 'user-1', 'post-1', 'reply');

      expect(seen.refresh).toBe(vpnDispatcher);
      expect(seen.reply).toBe(vpnDispatcher);
    });

    it('runs an inbox comment like on the channel dispatcher', async () => {
      const { service, seen } = build();

      await service.likeComment('org-1', 'user-1', 'post-1', 'c-1', true);

      expect(seen.refresh).toBe(vpnDispatcher);
      expect(seen.like).toBe(vpnDispatcher);
    });
  });
  describe('replyToPost', () => {
    const integration = {
      internalId: 'internal-1',
      providerIdentifier: 'youtube',
      providerVersion: 'v1',
      providerConfigId: null,
      organizationId: 'org-1',
      token: 'channel-token',
      tokenExpiration: null,
    };
    const post = {
      id: 'post-1',
      releaseId: 'release-1',
      integrationId: 'integration-1',
      integration,
    };
    const posted = {
      platformCommentId: 'comment-1',
      author: { id: 'author-1', name: 'Author' },
      content: 'hello',
      createdAt: new Date().toISOString(),
    };

    beforeEach(() => {
      postsService.getPostById = vi.fn().mockResolvedValue(post);
      repository.upsertComment = vi.fn().mockResolvedValue(undefined);
      integrationManager.requireClientInformation = vi.fn().mockResolvedValue({
        client_id: 'client-id',
      });
    });

    it('uses the provider root-comment capability instead of a post id parent', async () => {
      const provider = {
        createComment: vi.fn().mockResolvedValue(posted),
        replyToComment: vi.fn(),
      };
      integrationManager.getSocialIntegrationUnchecked = vi
        .fn()
        .mockReturnValue(provider);

      const result = await service.replyToPost(
        'org-1',
        'user-1',
        'post-1',
        'hello'
      );

      expect(provider.createComment).toHaveBeenCalledWith(
        'internal-1',
        'channel-token',
        'release-1',
        'hello',
        integration,
        { client_id: 'client-id' }
      );
      expect(provider.replyToComment).not.toHaveBeenCalled();
      expect(repository.upsertComment).toHaveBeenCalledWith(
        expect.objectContaining({
          platformCommentId: 'comment-1',
          parentPlatformCommentId: undefined,
        })
      );
      expect(result).toEqual(posted);
    });

    it('keeps the post-id reply fallback for providers without a root-comment capability', async () => {
      const provider = {
        replyToComment: vi.fn().mockResolvedValue(posted),
      };
      integrationManager.getSocialIntegrationUnchecked = vi
        .fn()
        .mockReturnValue(provider);

      await service.replyToPost('org-1', 'user-1', 'post-1', 'hello');

      expect(provider.replyToComment).toHaveBeenCalledWith(
        'internal-1',
        'channel-token',
        'release-1',
        'release-1',
        'hello',
        integration,
        { client_id: 'client-id' },
        {}
      );
    });

    it('persists every root comment created for a compound multi-subreddit release id', async () => {
      const second = {
        ...posted,
        platformCommentId: 'comment-2',
      };
      const provider = {
        createComment: vi.fn().mockResolvedValue([posted, second]),
        replyToComment: vi.fn(),
      };
      integrationManager.getSocialIntegrationUnchecked = vi
        .fn()
        .mockReturnValue(provider);
      repository.upsertComment = vi.fn().mockResolvedValue(undefined);
      const webhooks = { dispatchEvent: vi.fn().mockResolvedValue(undefined) };
      (service as any)._webhooksService = webhooks;

      const result = await service.replyToPost(
        'org-1',
        'user-1',
        'post-1',
        'hello'
      );

      expect(result).toEqual(posted);
      expect(repository.upsertComment).toHaveBeenCalledTimes(2);
      expect(repository.upsertComment).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          platformCommentId: 'comment-1',
          parentPlatformCommentId: undefined,
          isOwn: true,
        })
      );
      expect(repository.upsertComment).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          platformCommentId: 'comment-2',
          parentPlatformCommentId: undefined,
          isOwn: true,
        })
      );
      expect(webhooks.dispatchEvent).toHaveBeenCalledTimes(2);
    });

    it('records all created root comments before failing to persist a later one', async () => {
      const second = {
        ...posted,
        platformCommentId: 'comment-2',
      };
      const provider = {
        createComment: vi.fn().mockResolvedValue([posted, second]),
        replyToComment: vi.fn(),
      };
      integrationManager.getSocialIntegrationUnchecked = vi
        .fn()
        .mockReturnValue(provider);
      repository.upsertComment = vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('db down'));
      const onOutboundWritten = vi.fn().mockResolvedValue(undefined);

      await expect(
        service.replyToPost(
          'org-1',
          'user-1',
          'post-1',
          'hello',
          false,
          onOutboundWritten
        )
      ).rejects.toThrow('db down');

      expect(onOutboundWritten).toHaveBeenNthCalledWith(1, posted, {
        results: [posted, second],
      });
      expect(onOutboundWritten).toHaveBeenNthCalledWith(
        2,
        posted,
        expect.objectContaining({
          results: [posted, second],
          partialError: expect.stringContaining('saving it locally failed'),
        })
      );
      expect(repository.upsertComment).toHaveBeenCalledTimes(2);
    });

    it('persists created comments carried by a partial fan-out error and surfaces the failure', async () => {
      const provider = {
        createComment: vi
          .fn()
          .mockRejectedValue(
            new SocialCommentPartialError(
              'reddit',
              [posted],
              2,
              429,
              'Reddit published the comment on an earlier subreddit, but a later one failed (1 of 2 subreddits succeeded)'
            )
          ),
        replyToComment: vi.fn(),
      };
      integrationManager.getSocialIntegrationUnchecked = vi
        .fn()
        .mockReturnValue(provider);
      repository.upsertComment = vi.fn().mockResolvedValue(undefined);
      const webhooks = { dispatchEvent: vi.fn().mockResolvedValue(undefined) };
      (service as any)._webhooksService = webhooks;
      const onOutboundWritten = vi.fn().mockResolvedValue(undefined);

      await expect(
        service.replyToPost(
          'org-1',
          'user-1',
          'post-1',
          'hello',
          false,
          onOutboundWritten
        )
      ).rejects.toBeInstanceOf(UnprocessableEntityException);

      expect(repository.upsertComment).toHaveBeenCalledTimes(1);
      expect(repository.upsertComment).toHaveBeenCalledWith(
        expect.objectContaining({
          platformCommentId: 'comment-1',
          parentPlatformCommentId: undefined,
        })
      );
      expect(webhooks.dispatchEvent).toHaveBeenCalledTimes(1);
      expect(onOutboundWritten).toHaveBeenCalledWith(
        posted,
        expect.objectContaining({
          results: [posted],
          partialError: expect.stringContaining('later one failed'),
        })
      );
    });

    it('persists valid results and surfaces a partial failure when one result has an empty id', async () => {
      const provider = {
        createComment: vi
          .fn()
          .mockResolvedValue([posted, { ...posted, platformCommentId: '' }]),
        replyToComment: vi.fn(),
      };
      integrationManager.getSocialIntegrationUnchecked = vi
        .fn()
        .mockReturnValue(provider);
      repository.upsertComment = vi.fn().mockResolvedValue(undefined);
      const webhooks = { dispatchEvent: vi.fn().mockResolvedValue(undefined) };
      (service as any)._webhooksService = webhooks;
      const onOutboundWritten = vi.fn().mockResolvedValue(undefined);

      await expect(
        service.replyToPost(
          'org-1',
          'user-1',
          'post-1',
          'hello',
          false,
          onOutboundWritten
        )
      ).rejects.toThrow('missing its comment id');

      expect(repository.upsertComment).toHaveBeenCalledTimes(1);
      expect(webhooks.dispatchEvent).toHaveBeenCalledTimes(1);
      expect(onOutboundWritten).toHaveBeenCalledWith(
        posted,
        expect.objectContaining({
          results: [posted],
          partialError: expect.stringContaining('missing its comment id'),
        })
      );
    });

    it('tells the user to check the post before retrying a single empty-id provider result', async () => {
      const provider = {
        createComment: vi
          .fn()
          .mockResolvedValue({ ...posted, platformCommentId: '' }),
        replyToComment: vi.fn(),
      };
      integrationManager.getSocialIntegrationUnchecked = vi
        .fn()
        .mockReturnValue(provider);
      repository.upsertComment = vi.fn();
      const webhooks = { dispatchEvent: vi.fn().mockResolvedValue(undefined) };
      (service as any)._webhooksService = webhooks;
      const onOutboundWritten = vi.fn().mockResolvedValue(undefined);

      let failure: unknown;
      try {
        await service.replyToPost(
          'org-1',
          'user-1',
          'post-1',
          'hello',
          false,
          onOutboundWritten
        );
      } catch (err) {
        failure = err;
      }

      expect(failure).toBeInstanceOf(BadRequestException);
      expect((failure as Error).message).toContain(
        'did not confirm whether the reply was posted'
      );
      expect((failure as Error).message).toContain(
        'Check the post before trying again'
      );
      expect((failure as Error).message).not.toContain('please try again');
      expect(repository.upsertComment).not.toHaveBeenCalled();
      expect(webhooks.dispatchEvent).not.toHaveBeenCalled();
      expect(onOutboundWritten).not.toHaveBeenCalled();
    });

    it('keeps a first-target rate limit retriable instead of converting it to a failed reply', async () => {
      const provider = {
        createComment: vi
          .fn()
          .mockRejectedValue(
            new SocialRateLimitError(
              'reddit',
              429,
              'Reddit is rate-limiting requests: you are doing that too much'
            )
          ),
        replyToComment: vi.fn(),
      };
      integrationManager.getSocialIntegrationUnchecked = vi
        .fn()
        .mockReturnValue(provider);
      repository.upsertComment = vi.fn();
      const onOutboundWritten = vi.fn().mockResolvedValue(undefined);

      await expect(
        service.replyToPost(
          'org-1',
          'user-1',
          'post-1',
          'hello',
          false,
          onOutboundWritten
        )
      ).rejects.toBeInstanceOf(SocialRateLimitError);

      expect(repository.upsertComment).not.toHaveBeenCalled();
      expect(onOutboundWritten).not.toHaveBeenCalled();
    });
  });
});

// These cases deliberately run the real reply methods (no replyToPost /
// replyToComment stub) so they fail if the service stops signalling the
// outward-write boundary to the idempotency wrapper.
describe('reply idempotency across a post-dispatch persistence failure (KAN-1155)', () => {
  const org = { id: 'org-1', name: 'Test Org' } as any;
  const user = { id: 'user-1', name: 'Test User' } as any;

  const reply = {
    platformCommentId: 'reply-1',
    content: 'hi',
    author: { id: 'a', name: 'A', username: 'a', picture: '' },
  };

  let replyService: SocialCommentsService;
  let replyRepository: any;
  let replyRefresh: ReturnType<typeof vi.fn>;
  let replyIntegrationService: {
    disconnectChannel: ReturnType<typeof vi.fn>;
  };
  let replyProvider: {
    replyToComment: ReturnType<typeof vi.fn>;
    createComment?: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockRedisSet.mockResolvedValue('OK');
    mockRedisDel.mockResolvedValue(1);
    mockRedisGet.mockResolvedValue(null);

    replyRepository = {
      getCommentById: vi.fn().mockResolvedValue({
        postId: 'post-1',
        integrationId: 'integration-1',
        platformCommentId: 'parent-1',
      }),
      upsertComment: vi.fn().mockRejectedValue(new Error('db down')),
    };
    replyProvider = {
      replyToComment: vi.fn().mockResolvedValue(reply),
    };
    const postsService = {
      getPostById: vi.fn().mockResolvedValue({
        id: 'post-1',
        releaseId: 'release-1',
        integrationId: 'integration-1',
        integration: {
          id: 'integration-1',
          organizationId: 'org-1',
          providerIdentifier: 'x',
          providerVersion: 'v1',
          providerConfigId: null,
          internalId: 'internal-1',
          token: 'token',
          tokenExpiration: null,
        },
      }),
    };
    const integrationManager = {
      getSocialIntegrationUnchecked: vi.fn().mockReturnValue(replyProvider),
      requireClientInformation: vi.fn().mockResolvedValue(undefined),
    };
    const guardrails = {
      checkOutput: vi.fn().mockImplementation((m: string) => Promise.resolve(m)),
    };
    replyRefresh = vi.fn().mockResolvedValue({ accessToken: 'refreshed-token' });
    replyIntegrationService = { disconnectChannel: vi.fn() };

    replyService = new SocialCommentsService(
      replyRepository,
      postsService,
      integrationManager,
      { refresh: replyRefresh } as any,
      replyIntegrationService as any,
      { dispatchEvent: vi.fn().mockResolvedValue(undefined) } as any,
      {} as any,
      guardrails as any,
      { getBrand: vi.fn() } as any,
      undefined,
      undefined,
    );
  });

  it('keeps the claim and records the receipt when replyToPost persistence fails', async () => {
    await expect(
      replyService.addComment(
        'org-1',
        'user-1',
        'post-1',
        'hi',
        org,
        user,
        'k',
      ),
    ).rejects.toThrow('db down');

    // The public reply exists — releasing the key would let the retry re-post it.
    expect(mockRedisDel).not.toHaveBeenCalled();
    expect(mockRedisSet).toHaveBeenCalledWith(
      'idem:org-1:k',
      JSON.stringify({
        status: 'completed',
        fingerprint: replyIdempotencyFingerprint(
          'add-comment',
          'post-1',
          'hi'
        ),
        result: reply,
      }),
      'EX',
      86400,
    );

    mockRedisSet.mockResolvedValueOnce(null);
    mockRedisGet.mockResolvedValueOnce(
      JSON.stringify({
        status: 'completed',
        fingerprint: replyIdempotencyFingerprint(
          'add-comment',
          'post-1',
          'hi'
        ),
        result: reply,
      })
    );

    await expect(
      replyService.addComment(
        'org-1',
        'user-1',
        'post-1',
        'hi',
        org,
        user,
        'k',
      ),
    ).resolves.toEqual(reply);
    expect(replyProvider.replyToComment).toHaveBeenCalledTimes(1);
  });

  it('records created root comments and keeps the claim when a later fan-out target fails', async () => {
    const created = {
      platformCommentId: 'comment-1',
      content: 'hi',
      author: { id: 'a', name: 'A', username: 'a', picture: '' },
    };
    replyProvider.createComment = vi.fn().mockRejectedValueOnce(
      new SocialCommentPartialError(
        'reddit',
        [created],
        2,
        429,
        'Reddit published the comment on an earlier subreddit, but a later one failed (1 of 2 subreddits succeeded)',
      ),
    );
    replyRepository.upsertComment = vi.fn().mockResolvedValue(undefined);
    const webhooks = { dispatchEvent: vi.fn().mockResolvedValue(undefined) };
    (replyService as any)._webhooksService = webhooks;

    await expect(
      replyService.addComment(
        'org-1',
        'user-1',
        'post-1',
        'hi',
        org,
        user,
        'k',
      ),
    ).rejects.toThrow('later one failed');

    expect(replyProvider.createComment).toHaveBeenCalledTimes(1);
    expect(replyRepository.upsertComment).toHaveBeenCalledTimes(1);
    expect(replyRepository.upsertComment).toHaveBeenCalledWith(
      expect.objectContaining({ platformCommentId: 'comment-1' }),
    );
    expect(webhooks.dispatchEvent).toHaveBeenCalledTimes(1);
    expect(mockRedisDel).not.toHaveBeenCalled();
    const receiptCall = mockRedisSet.mock.calls
      .filter((call) => call[0] === 'idem:org-1:k')
      .pop();
    expect(JSON.parse(receiptCall![1])).toMatchObject({
      result: created,
      results: [created],
      partialError: expect.stringContaining('later one failed'),
    });
    const storedReceipt = receiptCall![1];

    mockRedisSet.mockResolvedValueOnce(null);
    mockRedisGet.mockResolvedValueOnce(storedReceipt);
    await expect(
      replyService.addComment(
        'org-1',
        'user-1',
        'post-1',
        'hi',
        org,
        user,
        'k',
      ),
    ).rejects.toThrow('later one failed');
    expect(replyProvider.createComment).toHaveBeenCalledTimes(1);
  });

  it('records all created targets when a later local upsert fails and the retry surfaces a partial failure', async () => {
    const first = {
      platformCommentId: 'comment-1',
      content: 'hi',
      author: { id: 'a', name: 'A', username: 'a', picture: '' },
    };
    const second = { ...first, platformCommentId: 'comment-2' };
    replyProvider.createComment = vi.fn().mockResolvedValue([first, second]);
    replyRepository.upsertComment = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('db down'));

    await expect(
      replyService.addComment(
        'org-1',
        'user-1',
        'post-1',
        'hi',
        org,
        user,
        'k',
      ),
    ).rejects.toThrow('db down');

    expect(mockRedisDel).not.toHaveBeenCalled();
    const receiptCall = mockRedisSet.mock.calls
      .filter((call) => call[0] === 'idem:org-1:k')
      .pop();
    expect(JSON.parse(receiptCall![1])).toMatchObject({
      result: first,
      results: [first, second],
      partialError: expect.stringContaining('saving it locally failed'),
    });
    const storedReceipt = receiptCall![1];

    mockRedisSet.mockResolvedValueOnce(null);
    mockRedisGet.mockResolvedValueOnce(storedReceipt);
    await expect(
      replyService.addComment(
        'org-1',
        'user-1',
        'post-1',
        'hi',
        org,
        user,
        'k',
      ),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(replyProvider.createComment).toHaveBeenCalledTimes(1);
  });

  it('keeps the claim and replays the receipt after a refresh-token retry in replyToCommentGuarded', async () => {
    replyProvider.replyToComment.mockRejectedValueOnce(
      new RefreshToken('integration-1', '{}', '{}', 'refresh required'),
    );

    await expect(
      replyService.replyToCommentGuarded(
        'org-1',
        'user-1',
        'post-1',
        'comment-1',
        'hi',
        org,
        user,
        'k',
      ),
    ).rejects.toThrow('db down');

    expect(replyProvider.replyToComment).toHaveBeenCalledTimes(2);
    expect(mockRedisDel).not.toHaveBeenCalled();

    mockRedisSet.mockResolvedValueOnce(null);
    mockRedisGet.mockResolvedValueOnce(
      JSON.stringify({
        status: 'completed',
        fingerprint: replyIdempotencyFingerprint(
          'reply-to-comment',
          'post-1',
          'hi',
          'comment-1'
        ),
        result: reply,
      })
    );

    await expect(
      replyService.replyToCommentGuarded(
        'org-1',
        'user-1',
        'post-1',
        'comment-1',
        'hi',
        org,
        user,
        'k',
      ),
    ).resolves.toEqual(reply);
    expect(replyProvider.replyToComment).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      'returns no token',
      (refresh: ReturnType<typeof vi.fn>) =>
        refresh.mockResolvedValue(false),
    ],
    [
      'throws',
      (refresh: ReturnType<typeof vi.fn>) =>
        refresh.mockRejectedValue(new Error('refresh failed')),
    ],
  ])(
    'releases the claim when a forced refresh after a RefreshToken rejection %s',
    async (_label, failRefresh) => {
      replyProvider.replyToComment
        .mockRejectedValueOnce(
          new RefreshToken('integration-1', '{}', '{}', 'refresh required'),
        )
        .mockResolvedValueOnce(reply);
      replyRepository.upsertComment = vi.fn().mockResolvedValue(undefined);
      failRefresh(replyRefresh);

      let claimed = false;
      mockRedisSet.mockImplementation(async () => {
        if (claimed) return null;
        claimed = true;
        return 'OK';
      });
      mockRedisDel.mockImplementation(async () => {
        claimed = false;
        return 1;
      });

      const failure = await replyService
        .replyToCommentGuarded(
          'org-1',
          'user-1',
          'post-1',
          'comment-1',
          'hi',
          org,
          user,
          'refresh-fail-key',
        )
        .catch((err) => err);

      expect(failure).toBeInstanceOf(ChannelReconnectRequiredException);
      expect(failure).toBeInstanceOf(BadRequestException);
      expect(replyRefresh).toHaveBeenCalledTimes(1);
      expect(replyProvider.replyToComment).toHaveBeenCalledTimes(1);
      expect(mockRedisDel).toHaveBeenCalledWith(
        'idem:org-1:refresh-fail-key',
      );

      await expect(
        replyService.replyToCommentGuarded(
          'org-1',
          'user-1',
          'post-1',
          'comment-1',
          'hi',
          org,
          user,
          'refresh-fail-key',
        ),
      ).resolves.toEqual(reply);
      expect(replyProvider.replyToComment).toHaveBeenCalledTimes(2);
      expect(replyRepository.upsertComment).toHaveBeenCalledTimes(1);
    },
  );

  it('releases the claim for a root comment when a forced refresh after a RefreshToken rejection fails', async () => {
    replyProvider.replyToComment
      .mockRejectedValueOnce(
        new RefreshToken('integration-1', '{}', '{}', 'refresh required'),
      )
      .mockResolvedValueOnce(reply);
    replyRepository.upsertComment = vi.fn().mockResolvedValue(undefined);
    replyRefresh.mockResolvedValue(false);

    let claimed = false;
    mockRedisSet.mockImplementation(async () => {
      if (claimed) return null;
      claimed = true;
      return 'OK';
    });
    mockRedisDel.mockImplementation(async () => {
      claimed = false;
      return 1;
    });

    const failure = await replyService
      .addComment(
        'org-1',
        'user-1',
        'post-1',
        'hi',
        org,
        user,
        'refresh-fail-root-key',
      )
      .catch((err) => err);

    expect(failure).toBeInstanceOf(ChannelReconnectRequiredException);
    expect(replyRefresh).toHaveBeenCalledTimes(1);
    expect(replyProvider.replyToComment).toHaveBeenCalledTimes(1);
    expect(replyIntegrationService.disconnectChannel).toHaveBeenCalledWith(
      'org-1',
      expect.objectContaining({ id: 'integration-1' }),
    );
    expect(mockRedisDel).toHaveBeenCalledWith(
      'idem:org-1:refresh-fail-root-key',
    );

    await expect(
      replyService.addComment(
        'org-1',
        'user-1',
        'post-1',
        'hi',
        org,
        user,
        'refresh-fail-root-key',
      ),
    ).resolves.toEqual(reply);
    expect(replyProvider.replyToComment).toHaveBeenCalledTimes(2);
    expect(replyRepository.upsertComment).toHaveBeenCalledTimes(1);
  });

  it('releases the claim when the provider rejects definitely before writing', async () => {
    replyProvider.replyToComment.mockRejectedValueOnce(
      new BadBody('x', '{}', '{}', 'provider 400', 400),
    );

    await expect(
      replyService.addComment(
        'org-1',
        'user-1',
        'post-1',
        'hi',
        org,
        user,
        'k',
      ),
    ).rejects.toThrow('provider 400');

    expect(mockRedisDel).toHaveBeenCalledWith('idem:org-1:k');
    expect(replyRepository.upsertComment).not.toHaveBeenCalled();
  });

  it('releases the claim on a pre-write rate-limit failure', async () => {
    replyProvider.replyToComment.mockRejectedValueOnce(
      new SocialRateLimitError('x', 429, 'rate limited'),
    );

    await expect(
      replyService.addComment(
        'org-1',
        'user-1',
        'post-1',
        'hi',
        org,
        user,
        'k',
      ),
    ).rejects.toBeInstanceOf(SocialRateLimitError);

    expect(mockRedisDel).toHaveBeenCalledWith('idem:org-1:k');
    expect(replyRepository.upsertComment).not.toHaveBeenCalled();
  });

  it('keeps a transient Bluesky login rate limit from disconnecting the channel', async () => {
    replyProvider.replyToComment.mockRejectedValueOnce(
      new SocialRateLimitError(
        'bluesky',
        429,
        'Bluesky is rate-limiting requests',
      ),
    );

    await expect(
      replyService.replyToCommentGuarded(
        'org-1',
        'user-1',
        'post-1',
        'comment-1',
        'hi',
        org,
        user,
        'bluesky-login-rate-limit',
      ),
    ).rejects.toBeInstanceOf(SocialRateLimitError);

    expect(replyRefresh).not.toHaveBeenCalled();
    expect(replyIntegrationService.disconnectChannel).not.toHaveBeenCalled();
    expect(mockRedisDel).toHaveBeenCalledWith(
      'idem:org-1:bluesky-login-rate-limit',
    );
  });

  it('keeps a lost Bluesky login response ambiguous without disconnecting the channel', async () => {
    const ambiguous = new SocialCommentAmbiguousError(
      'bluesky',
      'Bluesky did not confirm whether the reply was posted. Check the comment on Bluesky before trying again.',
    );
    replyProvider.replyToComment.mockRejectedValueOnce(ambiguous);

    await expect(
      replyService.replyToCommentGuarded(
        'org-1',
        'user-1',
        'post-1',
        'comment-1',
        'hi',
        org,
        user,
        'bluesky-login-lost',
      ),
    ).rejects.toBe(ambiguous);

    expect(replyRefresh).not.toHaveBeenCalled();
    expect(replyIntegrationService.disconnectChannel).not.toHaveBeenCalled();
    expect(mockRedisDel).not.toHaveBeenCalledWith(
      'idem:org-1:bluesky-login-lost',
    );
  });

  it.each([
    [
      'reddit',
      'Reddit rejected the post: The thread is locked',
      () =>
        new BadBody(
          'reddit',
          '{}',
          '{}',
          'Reddit rejected the post: The thread is locked',
          400,
        ),
    ],
    [
      'slack',
      'Slack reply failed: channel_not_found',
      () =>
        new BadBody(
          'slack',
          '{}',
          '{}',
          'Slack reply failed: channel_not_found',
          400,
        ),
    ],
    [
      'telegram',
      'Telegram rejected the reply: chat not found',
      () =>
        new BadBody(
          'telegram',
          '{}',
          '{}',
          'Telegram rejected the reply: chat not found',
          400,
        ),
    ],
    [
      'hashnode',
      'Hashnode rejected the reply: Comment not found',
      () =>
        new BadBody(
          'hashnode',
          '{}',
          '{}',
          'Hashnode rejected the reply: Comment not found',
          400,
        ),
    ],
    [
      'x',
      'X rejected the reply: You are not allowed to create a Tweet with duplicate content',
      () =>
        new BadBody(
          'x',
          '{}',
          '{}',
          'X rejected the reply: You are not allowed to create a Tweet with duplicate content',
          403,
        ),
    ],
    [
      'bluesky',
      'Bluesky rejected the reply: Parent not found',
      () =>
        new BadBody(
          'bluesky',
          '{}',
          '{}',
          'Bluesky rejected the reply: Parent not found',
          403,
        ),
    ],
    [
      'bluesky-credentials',
      'Bluesky channel has no stored credentials — reconnect the channel',
      () =>
        new BadBody(
          'bluesky',
          '{}',
          '{}',
          'Bluesky channel has no stored credentials — reconnect the channel',
          400,
        ),
    ],
  ])(
    'releases the claim for a definite %s rejection so a same-key retry reaches the provider again',
    async (providerId, message, makeError) => {
      const key = `definite-${providerId}`;
      replyRepository.upsertComment = vi.fn().mockResolvedValue(undefined);
      replyProvider.replyToComment
        .mockRejectedValueOnce(makeError())
        .mockResolvedValueOnce(reply);

      // Emulate Redis SET NX: only a released key can be claimed a second time.
      let claimed = false;
      mockRedisSet.mockImplementation(async () => {
        if (claimed) return null;
        claimed = true;
        return 'OK';
      });
      mockRedisDel.mockImplementation(async () => {
        claimed = false;
        return 1;
      });

      const failure = await replyService
        .replyToCommentGuarded(
          'org-1',
          'user-1',
          'post-1',
          'comment-1',
          'hi',
          org,
          user,
          key,
        )
        .catch((err) => err);

      expect(failure).toBeInstanceOf(BadBody);
      expect((failure as Error).message).toBe(message);
      expect(mockRedisDel).toHaveBeenCalledWith(`idem:org-1:${key}`);
      expect(replyProvider.replyToComment).toHaveBeenCalledTimes(1);

      await expect(
        replyService.replyToCommentGuarded(
          'org-1',
          'user-1',
          'post-1',
          'comment-1',
          'hi',
          org,
          user,
          key,
        ),
      ).resolves.toEqual(reply);
      expect(replyProvider.replyToComment).toHaveBeenCalledTimes(2);
      expect(replyRepository.upsertComment).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps the claim and replays the check-before-retrying guidance after an ambiguous write', async () => {
    const ambiguous = new SocialCommentAmbiguousError(
      'x',
      'X did not confirm whether the reply was posted. Check the post before retrying.',
      502,
    );
    replyProvider.replyToComment.mockRejectedValueOnce(ambiguous);

    await expect(
      replyService.addComment(
        'org-1',
        'user-1',
        'post-1',
        'hi',
        org,
        user,
        'k',
      ),
    ).rejects.toBe(ambiguous);

    expect(replyProvider.replyToComment).toHaveBeenCalledTimes(1);
    expect(replyRepository.upsertComment).not.toHaveBeenCalled();
    expect(mockRedisDel).not.toHaveBeenCalled();
    const receiptCall = mockRedisSet.mock.calls
      .filter((call) => call[0] === 'idem:org-1:k')
      .pop();
    expect(JSON.parse(receiptCall![1])).toEqual({
      status: 'completed',
      fingerprint: replyIdempotencyFingerprint(
        'add-comment',
        'post-1',
        'hi'
      ),
      ambiguousError: {
        identifier: 'x',
        message:
          'X did not confirm whether the reply was posted. Check the post before retrying.',
        status: 502,
      },
    });
    expect(receiptCall![2]).toBe('EX');
    expect(receiptCall![3]).toBe(86400);

    // A same-key retry replays the original guidance and makes no second
    // provider mutation.
    mockRedisSet.mockResolvedValueOnce(null);
    mockRedisGet.mockResolvedValueOnce(receiptCall![1]);
    await expect(
      replyService.addComment(
        'org-1',
        'user-1',
        'post-1',
        'hi',
        org,
        user,
        'k',
      ),
    ).rejects.toMatchObject({
      name: 'SocialCommentAmbiguousError',
      message:
        'X did not confirm whether the reply was posted. Check the post before retrying.',
      status: 502,
    });
    expect(replyProvider.replyToComment).toHaveBeenCalledTimes(1);
    expect(replyRepository.upsertComment).not.toHaveBeenCalled();
  });

  it('keeps the claim for an ambiguous nested reply and replays the guidance on retry', async () => {
    const ambiguous = new SocialCommentAmbiguousError(
      'x',
      'X did not confirm whether the reply was posted. Check the comment before retrying.',
    );
    replyProvider.replyToComment.mockRejectedValueOnce(ambiguous);

    await expect(
      replyService.replyToCommentGuarded(
        'org-1',
        'user-1',
        'post-1',
        'comment-1',
        'hi',
        org,
        user,
        'nested-key',
      ),
    ).rejects.toBe(ambiguous);

    expect(replyProvider.replyToComment).toHaveBeenCalledTimes(1);
    expect(mockRedisDel).not.toHaveBeenCalledWith('idem:org-1:nested-key');
    const receiptCall = mockRedisSet.mock.calls
      .filter((call) => call[0] === 'idem:org-1:nested-key')
      .pop();

    mockRedisSet.mockResolvedValueOnce(null);
    mockRedisGet.mockResolvedValueOnce(receiptCall![1]);
    await expect(
      replyService.replyToCommentGuarded(
        'org-1',
        'user-1',
        'post-1',
        'comment-1',
        'hi',
        org,
        user,
        'nested-key',
      ),
    ).rejects.toThrow(
      'X did not confirm whether the reply was posted. Check the comment before retrying.',
    );
    expect(replyProvider.replyToComment).toHaveBeenCalledTimes(1);
  });

  it('keeps the claim after an empty-id post-dispatch result so a same-key retry cannot repost', async () => {
    replyProvider.replyToComment.mockResolvedValueOnce({
      ...reply,
      platformCommentId: '',
    });

    await expect(
      replyService.addComment(
        'org-1',
        'user-1',
        'post-1',
        'hi',
        org,
        user,
        'empty-id-key',
      ),
    ).rejects.toMatchObject({
      name: 'SocialCommentAmbiguousError',
      message: expect.stringContaining(
        'did not confirm whether the reply was posted'
      ),
    });

    expect(replyProvider.replyToComment).toHaveBeenCalledTimes(1);
    expect(mockRedisDel).not.toHaveBeenCalledWith('idem:org-1:empty-id-key');
    const claimCall = mockRedisSet.mock.calls
      .filter((call) => call[0] === 'idem:org-1:empty-id-key')
      .pop();
    expect(JSON.parse(claimCall![1])).toMatchObject({
      status: 'completed',
      ambiguousError: {
        message: expect.stringContaining(
          'did not confirm whether the reply was posted'
        ),
      },
    });

    mockRedisSet.mockResolvedValueOnce(null);
    mockRedisGet.mockResolvedValueOnce(claimCall![1]);
    await expect(
      replyService.addComment(
        'org-1',
        'user-1',
        'post-1',
        'hi',
        org,
        user,
        'empty-id-key',
      ),
    ).rejects.toMatchObject({
      name: 'SocialCommentAmbiguousError',
      message: expect.stringContaining(
        'did not confirm whether the reply was posted'
      ),
    });
    expect(replyProvider.replyToComment).toHaveBeenCalledTimes(1);
  });

  it('keeps the claim after an unclassified post-dispatch BadBodyError so a same-key retry cannot repost', async () => {
    replyProvider.replyToComment.mockRejectedValueOnce(
      new BadBody('x', '{}', '{}', 'provider returned no usable body'),
    );

    await expect(
      replyService.addComment(
        'org-1',
        'user-1',
        'post-1',
        'hi',
        org,
        user,
        'unclassified-key',
      ),
    ).rejects.toThrow('provider returned no usable body');

    expect(replyProvider.replyToComment).toHaveBeenCalledTimes(1);
    expect(mockRedisDel).not.toHaveBeenCalledWith(
      'idem:org-1:unclassified-key',
    );
    const claimCall = mockRedisSet.mock.calls
      .filter((call) => call[0] === 'idem:org-1:unclassified-key')
      .pop();
    expect(JSON.parse(claimCall![1])).toMatchObject({ status: 'pending' });

    mockRedisSet.mockResolvedValueOnce(null);
    mockRedisGet.mockResolvedValueOnce(claimCall![1]);
    await expect(
      replyService.addComment(
        'org-1',
        'user-1',
        'post-1',
        'hi',
        org,
        user,
        'unclassified-key',
      ),
    ).resolves.toEqual({ duplicate: true });
    expect(replyProvider.replyToComment).toHaveBeenCalledTimes(1);
  });

  describe('inbox replies VPN egress', () => {
    const vpnDispatcher = { id: 'vpn-dispatcher-1' };

    const build = () => {
      const seen: {
        refresh?: unknown;
        reply?: unknown;
        like?: unknown;
      } = {};
      const integration = {
        id: 'int-1',
        organizationId: 'org-1',
        providerIdentifier: 'x',
        providerVersion: 'v1',
        providerConfigId: 'cfg-1',
        internalId: 'internal-1',
        token: 'token',
        tokenExpiration: new Date(Date.now() - 60_000),
      };
      const provider = {
        commentsCapabilities: { read: true, reply: true, like: true },
        refreshWait: false,
        replyToComment: vi.fn(async () => {
          seen.reply = getVpnDispatcher();
          return {
            platformCommentId: 'platform-new',
            author: {
              id: 'me',
              name: 'Me',
              username: 'me',
              picture: null,
            },
            content: 'reply',
            likeCount: 0,
            replyCount: 0,
            likedByMe: false,
            createdAt: new Date(),
          };
        }),
        likeComment: vi.fn(async () => {
          seen.like = getVpnDispatcher();
          return { liked: true, likeCount: 1 };
        }),
      };
      const repository = {
        getCommentById: vi.fn().mockResolvedValue({
          id: 'c-1',
          postId: 'post-1',
          integrationId: 'int-1',
          platformCommentId: 'platform-1',
          authorId: 'author-1',
          authorName: 'Author',
          authorPicture: null,
          content: 'hello',
          likeCount: 0,
          platformCreatedAt: new Date(),
        }),
        upsertComment: vi.fn().mockResolvedValue({}),
      };
      const posts = {
        getPostById: vi.fn().mockResolvedValue({
          id: 'post-1',
          releaseId: 'release-1',
          integrationId: 'int-1',
          integration,
        }),
      };
      const manager = {
        getSocialIntegrationUnchecked: vi.fn().mockReturnValue(provider),
        requireClientInformation: vi.fn().mockResolvedValue(undefined),
      };
      const refresh = vi.fn(async () => {
        seen.refresh = getVpnDispatcher();
        return { accessToken: 'fresh-token' };
      });
      const egress = new ChannelEgressService(
        {
          getVpnSelectionForIntegration: vi.fn().mockResolvedValue({
            identifier: 'custom-proxy',
            regionId: 'region-1',
            vpnVersion: 'v1',
          }),
        } as any,
        {
          resolveProxyForChannel: vi
            .fn()
            .mockResolvedValue({ region: { id: 'region-1' } }),
        } as any,
        { get: vi.fn().mockReturnValue(vpnDispatcher) } as any
      );
      const egressService = new SocialCommentsService(
        repository,
        posts,
        manager,
        { refresh },
        { disconnectChannel: vi.fn() },
        { dispatchEvent: vi.fn().mockResolvedValue(undefined) },
        {},
        {
          checkOutput: vi.fn().mockImplementation((message: string) => Promise.resolve(message)),
        } as any,
        { getBrand: vi.fn() } as any,
        undefined,
        undefined,
        egress
      );
      return { service: egressService, seen };
    };

    it('runs an inbox comment reply on the channel dispatcher', async () => {
      const { service, seen } = build();

      await service.replyToComment('org-1', 'user-1', 'post-1', 'c-1', 'reply');

      expect(seen.refresh).toBe(vpnDispatcher);
      expect(seen.reply).toBe(vpnDispatcher);
      expect(getVpnDispatcher()).toBeUndefined();
    });

    it('runs an inbox post reply on the channel dispatcher', async () => {
      const { service, seen } = build();

      await service.replyToPost('org-1', 'user-1', 'post-1', 'reply');

      expect(seen.refresh).toBe(vpnDispatcher);
      expect(seen.reply).toBe(vpnDispatcher);
    });

    it('runs an inbox comment like on the channel dispatcher', async () => {
      const { service, seen } = build();

      await service.likeComment('org-1', 'user-1', 'post-1', 'c-1', true);

      expect(seen.refresh).toBe(vpnDispatcher);
      expect(seen.like).toBe(vpnDispatcher);
    });
  });

  describe('replyToComment Slack context', () => {
    let provider: any;
    let repository: any;
    let integrationService: any;
    let service: SocialCommentsService;
    const post = {
      id: 'post-1',
      organizationId: 'org-1',
      integrationId: 'integration-1',
      releaseId: 'release-1',
      settings: JSON.stringify({ channel: 'C_STORED' }),
      integration: {
        id: 'integration-1',
        organizationId: 'org-1',
        providerIdentifier: 'slack',
        providerVersion: 'v1',
        providerConfigId: null,
        internalId: 'T_TEAM',
        token: 'token',
        tokenExpiration: null,
        commentsRefreshNeeded: false,
      },
    } as any;
    const comment = {
      postId: 'post-1',
      integrationId: 'integration-1',
      platformCommentId: 'parent-1',
    };

    beforeEach(() => {
      provider = { replyToComment: vi.fn() };
      repository = {
        getCommentById: vi.fn().mockResolvedValue(comment),
        upsertComment: vi.fn().mockResolvedValue(undefined),
      };
      integrationService = {
        refreshNeeded: vi.fn().mockResolvedValue(undefined),
        commentsRefreshNeeded: vi.fn().mockResolvedValue(undefined),
      };
      service = new SocialCommentsService(
        repository,
        { getPostById: vi.fn().mockResolvedValue(post) } as any,
        {
          getSocialIntegrationUnchecked: vi.fn().mockReturnValue(provider),
          requireClientInformation: vi.fn().mockResolvedValue(undefined),
        } as any,
        {} as any,
        integrationService,
        { dispatchEvent: vi.fn() } as any,
        {} as any,
        {} as any,
        {} as any,
      );
    });

    it('passes the stored conversation settings to the provider', async () => {
      provider.replyToComment.mockResolvedValue({
        platformCommentId: 'reply-1',
        author: { id: 'bot', name: 'Postmill' },
        content: 'Thanks!',
        createdAt: new Date().toISOString(),
      });

      await service.replyToComment('org-1', 'user-1', 'post-1', 'comment-1', 'Thanks!');

      expect(provider.replyToComment).toHaveBeenCalledWith(
        'T_TEAM',
        'token',
        'release-1',
        'parent-1',
        'Thanks!',
        post.integration,
        undefined,
        { channel: 'C_STORED' },
        { parentCommentRaw: undefined },
      );
    });

    it('rejects replies while comment sync is paused for missing scopes', async () => {
      post.integration.commentsRefreshNeeded = true;

      await expect(
        service.replyToComment('org-1', 'user-1', 'post-1', 'comment-1', 'Thanks!'),
      ).rejects.toBeInstanceOf(NotEnoughScopes);

      expect(provider.replyToComment).not.toHaveBeenCalled();
      expect(repository.upsertComment).not.toHaveBeenCalled();
    });
  });
});

describe('reply idempotency payload fingerprints (KAN-2567)', () => {
  const org = { id: 'org-1', name: 'Test Org' } as any;
  const user = { id: 'user-1', name: 'Test User' } as any;

  let service: SocialCommentsService;
  let store: Map<string, string>;
  let replyToPost: ReturnType<typeof vi.fn>;
  let replyToComment: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    store = new Map();
    mockRedisSet.mockImplementation(
      async (key: string, value: string, ...args: unknown[]) => {
        if (args.includes('NX') && store.has(key)) return null;
        store.set(key, value);
        return 'OK';
      }
    );
    mockRedisGet.mockImplementation(
      async (key: string) => store.get(key) ?? null
    );
    mockRedisDel.mockImplementation(async (key: string) =>
      store.delete(key) ? 1 : 0
    );

    service = new SocialCommentsService(
      {
        getCommentById: vi.fn(),
        upsertComment: vi.fn(),
      } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {
        checkOutput: vi
          .fn()
          .mockImplementation((message: string) => Promise.resolve(message)),
      } as any,
      { getBrand: vi.fn() } as any,
      undefined,
      undefined
    );

    replyToPost = vi.fn().mockImplementation(
      async (
        _orgId: string,
        _userId: string,
        _postId: string,
        _message: string,
        _retried: boolean,
        onOutboundWritten: (result: unknown) => Promise<void>
      ) => {
        const result = { platformCommentId: 'post-reply' };
        await onOutboundWritten(result);
        return result;
      }
    );
    replyToComment = vi.fn().mockImplementation(
      async (
        _orgId: string,
        _userId: string,
        _postId: string,
        _commentId: string,
        _message: string,
        _retried: boolean,
        onOutboundWritten: (result: unknown) => Promise<void>
      ) => {
        const result = { platformCommentId: 'thread-reply' };
        await onOutboundWritten(result);
        return result;
      }
    );
    (service as any).replyToPost = replyToPost;
    (service as any).replyToComment = replyToComment;
  });

  it('replays a completed top-level receipt only for the same operation', async () => {
    const first = await service.addComment(
      'org-1',
      'user-1',
      'post-1',
      'hi',
      org,
      user,
      'key-1'
    );
    const second = await service.addComment(
      'org-1',
      'user-1',
      'post-1',
      'hi',
      org,
      user,
      'key-1'
    );

    expect(second).toEqual(first);
    expect(replyToPost).toHaveBeenCalledTimes(1);
  });

  it('rejects reusing a top-level key for a different post with 409', async () => {
    await service.addComment(
      'org-1',
      'user-1',
      'post-1',
      'hi',
      org,
      user,
      'key-1'
    );

    await expect(
      service.addComment(
        'org-1',
        'user-1',
        'post-2',
        'hi',
        org,
        user,
        'key-1'
      )
    ).rejects.toMatchObject({ status: 409 });
    expect(replyToPost).toHaveBeenCalledTimes(1);
  });

  it('rejects reusing a top-level key for a different message with 409', async () => {
    await service.addComment(
      'org-1',
      'user-1',
      'post-1',
      'hi',
      org,
      user,
      'key-1'
    );

    await expect(
      service.addComment(
        'org-1',
        'user-1',
        'post-1',
        'different',
        org,
        user,
        'key-1'
      )
    ).rejects.toBeInstanceOf(ConflictException);
    expect(replyToPost).toHaveBeenCalledTimes(1);
  });

  it('rejects reusing a key across top-level and nested reply routes', async () => {
    await service.addComment(
      'org-1',
      'user-1',
      'post-1',
      'hi',
      org,
      user,
      'key-1'
    );

    await expect(
      service.replyToCommentGuarded(
        'org-1',
        'user-1',
        'post-1',
        'comment-1',
        'hi',
        org,
        user,
        'key-1'
      )
    ).rejects.toMatchObject({ status: 409 });
    expect(replyToComment).not.toHaveBeenCalled();
  });

  it('rejects reusing a nested key for a different parent comment with 409', async () => {
    await service.replyToCommentGuarded(
      'org-1',
      'user-1',
      'post-1',
      'comment-1',
      'hi',
      org,
      user,
      'key-1'
    );

    await expect(
      service.replyToCommentGuarded(
        'org-1',
        'user-1',
        'post-1',
        'comment-2',
        'hi',
        org,
        user,
        'key-1'
      )
    ).rejects.toMatchObject({ status: 409 });
    expect(replyToComment).toHaveBeenCalledTimes(1);
  });

  it('replays a completed nested receipt only for the same operation', async () => {
    const first = await service.replyToCommentGuarded(
      'org-1',
      'user-1',
      'post-1',
      'comment-1',
      'hi',
      org,
      user,
      'key-1'
    );
    const second = await service.replyToCommentGuarded(
      'org-1',
      'user-1',
      'post-1',
      'comment-1',
      'hi',
      org,
      user,
      'key-1'
    );

    expect(second).toEqual(first);
    expect(replyToComment).toHaveBeenCalledTimes(1);
  });

  it('returns duplicate for the same pending claim and 409 for a different payload', async () => {
    store.set(
      'idem:org-1:pending-key',
      JSON.stringify({
        status: 'pending',
        fingerprint: replyIdempotencyFingerprint(
          'add-comment',
          'post-1',
          'hi'
        ),
      })
    );

    await expect(
      service.addComment(
        'org-1',
        'user-1',
        'post-1',
        'hi',
        org,
        user,
        'pending-key'
      )
    ).resolves.toEqual({ duplicate: true });
    await expect(
      service.addComment(
        'org-1',
        'user-1',
        'post-2',
        'hi',
        org,
        user,
        'pending-key'
      )
    ).rejects.toMatchObject({ status: 409 });
    expect(replyToPost).not.toHaveBeenCalled();
  });

  it('rejects a pending nested claim reused for a different parent comment', async () => {
    store.set(
      'idem:org-1:pending-nested',
      JSON.stringify({
        status: 'pending',
        fingerprint: replyIdempotencyFingerprint(
          'reply-to-comment',
          'post-1',
          'hi',
          'comment-1'
        ),
      })
    );

    await expect(
      service.replyToCommentGuarded(
        'org-1',
        'user-1',
        'post-1',
        'comment-2',
        'hi',
        org,
        user,
        'pending-nested'
      )
    ).rejects.toMatchObject({ status: 409 });
    expect(replyToComment).not.toHaveBeenCalled();
  });

  it('does not replay a legacy receipt that has no fingerprint', async () => {
    store.set(
      'idem:org-1:legacy-key',
      JSON.stringify({ result: { platformCommentId: 'old' } })
    );

    await expect(
      service.addComment(
        'org-1',
        'user-1',
        'post-1',
        'hi',
        org,
        user,
        'legacy-key'
      )
    ).rejects.toMatchObject({ status: 409 });
    expect(replyToPost).not.toHaveBeenCalled();
  });
});
