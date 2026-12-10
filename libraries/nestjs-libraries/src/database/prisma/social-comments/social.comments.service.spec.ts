import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException, UnprocessableEntityException } from '@nestjs/common';

const { mockRedisSet, mockRedisDel } = vi.hoisted(() => ({
  mockRedisSet: vi.fn(),
  mockRedisDel: vi.fn(),
}));

vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: { set: mockRedisSet, del: mockRedisDel },
}));

import { SocialCommentsService } from './social.comments.service';
import { AI_MODEL_CATEGORIES } from '@postmill-ai/nestjs-libraries/ai/defaults/default-categories';
import { GuardrailViolation } from '@postmill-ai/nestjs-libraries/ai/governance/errors';
import { RefreshToken } from '@postmill-ai/nestjs-libraries/integrations/social.abstract';
import { ChannelEgressService } from '@postmill-ai/nestjs-libraries/vpn/channel-egress.service';
import { getVpnDispatcher } from '@postmill-ai/nestjs-libraries/vpn/vpn.context';

describe('SocialCommentsService — controller-moved logic', () => {
  let service: SocialCommentsService;
  let guardrails: { checkOutput: ReturnType<typeof vi.fn> };
  let repository: any;
  let postsService: any;
  let integrationManager: any;

  const mockOrg = { id: 'org-1', name: 'Test Org' } as any;
  const mockUser = { id: 'user-1', name: 'Test User' } as any;

  beforeEach(() => {
    vi.clearAllMocks();
    mockRedisSet.mockResolvedValue('OK');
    mockRedisDel.mockResolvedValue(1);

    guardrails = {
      checkOutput: vi.fn().mockImplementation((m: string) => Promise.resolve(m)),
    };

    repository = {
      getInbox: vi.fn().mockResolvedValue({ comments: [], nextCursor: undefined }),
      createSavedReply: vi.fn(),
      updateSavedReply: vi.fn(),
    };

    postsService = {};
    integrationManager = {
      getSocialProviderName: vi.fn().mockReturnValue('X'),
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
      undefined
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

    it('validates assigneeId as cuid', () => {
      expect(() =>
        service.parseInboxFilters({ assigneeId: 'not-a-cuid' } as any)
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
        '1',
        'EX',
        86400,
        'NX'
      );
      expect((service as any).replyToPost).toHaveBeenCalledWith(
        'org-1',
        'user-1',
        'post-1',
        'hello'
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
        'reply text'
      );
      expect(result).toEqual({ platformCommentId: 'reply-1' });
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
      provider = {
        commentsCapabilities: { read: true, reply: true, like: true },
        fetchComments: vi.fn(),
      };
      syncRepository = {
        getActiveCommentIds: vi.fn().mockResolvedValue([
          { id: 'stored-comment', platformCommentId: 'platform-old' },
        ]),
        softDeleteCommentsByIds: vi.fn().mockResolvedValue({ count: 1 }),
        countComments: vi.fn().mockResolvedValue(0),
        upsertComment: vi.fn(),
      };
      syncPostsService = { updateCommentCount: vi.fn().mockResolvedValue(undefined) };
      integrationService = {
        refreshNeeded: vi.fn().mockResolvedValue(undefined),
        disconnectChannel: vi.fn().mockResolvedValue(undefined),
      };
      const integrationManager = {
        getSocialIntegrationUnchecked: vi.fn().mockReturnValue(provider),
        requireClientInformation: vi.fn().mockResolvedValue(undefined),
      };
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
        { dispatchEvent: vi.fn().mockResolvedValue(undefined) },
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
      );
      expect(syncRepository.upsertComment).toHaveBeenCalledWith(
        expect.objectContaining({
          platformCommentId: 'platform-new',
          content: 'New platform comment',
        }),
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

    it('reconciles deletions after a successful authoritative empty response', async () => {
      provider.fetchComments.mockResolvedValue({ comments: [] });

      await syncService.syncComments('org-1', post);

      expect(syncRepository.softDeleteCommentsByIds).toHaveBeenCalledWith(
        ['stored-comment'],
        'org-1',
      );
    });

    it('skips providers without comment read support', async () => {
      provider.commentsCapabilities.read = false;

      await syncService.syncComments('org-1', post);

      expect(provider.fetchComments).not.toHaveBeenCalled();
      expect(syncRepository.softDeleteCommentsByIds).not.toHaveBeenCalled();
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
        guardrails as any,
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
});
