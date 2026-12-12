import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestException, UnprocessableEntityException } from '@nestjs/common';

const { mockRedisSet, mockRedisDel, mockRedisGet } = vi.hoisted(() => ({
  mockRedisSet: vi.fn(),
  mockRedisDel: vi.fn(),
  mockRedisGet: vi.fn(),
}));

vi.mock('@postmill-ai/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: { set: mockRedisSet, del: mockRedisDel, get: mockRedisGet },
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
    mockRedisDel.mockResolvedValue(1);
    mockRedisGet.mockResolvedValue(null);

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
        'hello',
        false,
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
        JSON.stringify({ result: { platformCommentId: 'c1' } }),
        'EX',
        86400
      );
    });

    it('replays the stored receipt on a same-key retry instead of dispatching again', async () => {
      mockRedisSet.mockResolvedValueOnce(null);
      mockRedisGet.mockResolvedValueOnce(
        JSON.stringify({ result: { platformCommentId: 'c1' } })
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
        expect.any(Function)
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

    it('skips providers without comment read support', async () => {
      provider.commentsCapabilities.read = false;

      await syncService.syncComments('org-1', post);

      expect(provider.fetchComments).not.toHaveBeenCalled();
      expect(syncRepository.softDeleteCommentsByIds).not.toHaveBeenCalled();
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
  let replyProvider: { replyToComment: ReturnType<typeof vi.fn> };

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

    replyService = new SocialCommentsService(
      replyRepository,
      postsService,
      integrationManager,
      { refresh: vi.fn() } as any,
      { disconnectChannel: vi.fn() } as any,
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
      JSON.stringify({ result: reply }),
      'EX',
      86400,
    );

    mockRedisSet.mockResolvedValueOnce(null);
    mockRedisGet.mockResolvedValueOnce(JSON.stringify({ result: reply }));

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
    mockRedisGet.mockResolvedValueOnce(JSON.stringify({ result: reply }));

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

  it('releases the claim when the provider fails before writing', async () => {
    replyProvider.replyToComment.mockRejectedValueOnce(new Error('provider 500'));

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
    ).rejects.toThrow('provider 500');

    expect(mockRedisDel).toHaveBeenCalledWith('idem:org-1:k');
    expect(replyRepository.upsertComment).not.toHaveBeenCalled();
  });
});
