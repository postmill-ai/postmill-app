import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException, UnprocessableEntityException } from '@nestjs/common';

const { mockRedisSet, mockRedisGet, mockRedisDel } = vi.hoisted(() => ({
  mockRedisSet: vi.fn(),
  mockRedisGet: vi.fn(),
  mockRedisDel: vi.fn(),
}));

vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: { set: mockRedisSet, get: mockRedisGet, del: mockRedisDel },
}));

import { SocialCommentsService } from './social.comments.service';
import { AI_MODEL_CATEGORIES } from '@postmill-ai/nestjs-libraries/ai/defaults/default-categories';
import { GuardrailViolation } from '@postmill-ai/nestjs-libraries/ai/governance/errors';
import { RefreshToken } from '@postmill-ai/nestjs-libraries/integrations/social.abstract';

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
    mockRedisGet.mockResolvedValue(null);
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
        { parentCommentRaw: raw }
      );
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
        getPostsByCommentQueueTargets: vi.fn().mockResolvedValue([]),
        getCommentsByCommentQueueReplyTargets: vi.fn().mockResolvedValue([]),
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
      syncService = new SocialCommentsService(
        syncRepository,
        syncPostsService,
        integrationManager,
        { refresh: vi.fn() },
        integrationService,
        { dispatchEvent: vi.fn().mockResolvedValue(undefined) },
        {},
        guardrails as any,
        { getBrand: vi.fn() } as any,
        undefined,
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

    it('skips providers without comment read support', async () => {
      provider.commentsCapabilities.read = false;

      await syncService.syncComments('org-1', post);

      expect(provider.fetchComments).not.toHaveBeenCalled();
      expect(syncRepository.softDeleteCommentsByIds).not.toHaveBeenCalled();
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

      const makeQueuedService = (fetchCommentUpdates: any) => {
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
          { dispatchEvent: vi.fn().mockResolvedValue(undefined) },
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
        ).toHaveBeenCalledWith('telegram', ['-1001'], ['42', '77']);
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
        ).toHaveBeenCalledWith('telegram', ['-1001', '-2002'], ['42']);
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
        ).toHaveBeenCalledWith('telegram', ['-1001'], ['100']);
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
    });
  });
});
