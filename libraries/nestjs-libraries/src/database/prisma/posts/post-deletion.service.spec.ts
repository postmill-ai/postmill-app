import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  BadRequestException,
  ConflictException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PostDeletionService } from './post-deletion.service';
import { RefreshTokenError } from '@postmill-ai/nestjs-libraries/inngest/errors/refresh-token.error';
import { BadBodyError } from '@postmill-ai/nestjs-libraries/inngest/errors/bad-body.error';
import { SocialRateLimitError } from '@postmill-ai/provider-kernel';
import { getVpnDispatcher } from '@postmill-ai/nestjs-libraries/vpn/vpn.context';
import { LinkedinProvider } from '@postmill-ai/provider-kernel/domains/social-families';

const integration = (overrides: Record<string, any> = {}) => ({
  id: 'integration-1',
  organizationId: 'org-1',
  providerIdentifier: 'x',
  providerVersion: 'v1',
  internalId: 'account-1',
  name: 'X account',
  token: 'token-1',
  refreshToken: 'refresh-1',
  tokenExpiration: new Date(Date.now() + 60_000),
  providerConfigId: null,
  customInstanceDetails: null,
  refreshNeeded: false,
  disabled: false,
  deletedAt: null,
  ...overrides,
});

const post = (overrides: Record<string, any> = {}) => ({
  id: 'post-1',
  organizationId: 'org-1',
  integrationId: 'integration-1',
  integration: integration(),
  parentPostId: null,
  releaseId: 'release-1',
  releaseURL: 'https://x.com/status/1',
  settings: '{"channel":"C1"}',
  state: 'PUBLISHED',
  deletedAt: null,
  ...overrides,
});

describe('PostDeletionService', () => {
  let service: PostDeletionService;
  let postsRepository: Record<string, ReturnType<typeof vi.fn>>;
  let postsService: Record<string, ReturnType<typeof vi.fn>>;
  let provider: Record<string, ReturnType<typeof vi.fn>>;
  let integrationManager: Record<string, ReturnType<typeof vi.fn>>;
  let refreshIntegrationService: Record<string, ReturnType<typeof vi.fn>>;
  let integrationService: Record<string, ReturnType<typeof vi.fn>>;
  let channelEgressService: Record<string, ReturnType<typeof vi.fn>>;
  let auditService: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    provider = { deletePost: vi.fn().mockResolvedValue({ status: 'deleted' }) };
    postsRepository = {
      getPostsByGroupIncludingDeleted: vi.fn().mockResolvedValue([post()]),
    };
    postsService = { deletePost: vi.fn().mockResolvedValue({ error: false }) };
    integrationManager = {
      getSocialIntegrationUnchecked: vi.fn().mockReturnValue(provider),
      requireClientInformation: vi.fn().mockResolvedValue({ client_id: 'client' }),
      mergeExternalInstanceDetails: vi.fn((_integration, information) => information),
    };
    refreshIntegrationService = {
      refresh: vi.fn().mockResolvedValue({ accessToken: 'new-token' }),
    };
    integrationService = { disconnectChannel: vi.fn() };
    channelEgressService = { resolve: vi.fn().mockResolvedValue(undefined) };
    auditService = { record: vi.fn().mockResolvedValue(undefined) };
    service = new PostDeletionService(
      postsRepository as any,
      postsService as any,
      integrationManager as any,
      refreshIntegrationService as any,
      integrationService as any,
      channelEgressService as any,
      auditService as any
    );
  });

  it('builds a supported preview using the integration pinned provider version', async () => {
    const result = await service.getCapabilities('org-1', 'group-1');

    expect(integrationManager.getSocialIntegrationUnchecked).toHaveBeenCalledWith('x', 'v1');
    expect(result).toMatchObject({
      group: 'group-1',
      canDelete: true,
      releaseCount: 1,
      channels: [
        {
          integrationId: 'integration-1',
          providerIdentifier: 'x',
          providerVersion: 'v1',
          releaseCount: 1,
          supported: true,
        },
      ],
    });
  });

  it('rejects imported groups in preview before resolving providers', async () => {
    postsRepository.getPostsByGroupIncludingDeleted.mockResolvedValue([
      post({ creationMethod: 'IMPORT' }),
    ]);

    await expect(service.getCapabilities('org-1', 'group-1')).rejects.toThrow(
      'Imported posts are read-only'
    );
    expect(integrationManager.getSocialIntegrationUnchecked).not.toHaveBeenCalled();
  });

  it('returns an unsupported preview for channelless drafts without resolving a provider', async () => {
    postsRepository.getPostsByGroupIncludingDeleted.mockResolvedValue([
      post({ integrationId: null, integration: null, releaseId: null, state: 'DRAFT' }),
    ]);

    const result = await service.getCapabilities('org-1', 'group-1');

    expect(result).toEqual({
      group: 'group-1',
      canDelete: false,
      releaseCount: 0,
      channels: [],
    });
    expect(integrationManager.getSocialIntegrationUnchecked).not.toHaveBeenCalled();
  });

  it('rejects remote deletion for channelless drafts without resolving a provider', async () => {
    postsRepository.getPostsByGroupIncludingDeleted.mockResolvedValue([
      post({ integrationId: null, integration: null, releaseId: null, state: 'DRAFT' }),
    ]);

    await expect(service.deleteRemote('org-1', 'group-1', 'user-1')).rejects.toMatchObject({
      response: { code: 'REMOTE_DELETE_UNSUPPORTED', channels: [] },
    });
    expect(integrationManager.getSocialIntegrationUnchecked).not.toHaveBeenCalled();
    expect(provider.deletePost).not.toHaveBeenCalled();
    expect(postsService.deletePost).not.toHaveBeenCalled();
  });

  it('reports unsupported adapters and published rows without release ids', async () => {
    provider.deletePost = undefined as any;
    postsRepository.getPostsByGroupIncludingDeleted.mockResolvedValue([
      post({ releaseId: null }),
    ]);

    const result = await service.getCapabilities('org-1', 'group-1');

    expect(result.canDelete).toBe(false);
    expect(result.releaseCount).toBe(0);
    expect(result.channels[0].reasonCode).toBe('missing_release_id');
    expect(result.channels[0].reason).toBe('A published release has no platform ID');
  });

  it('reports a missing release id with a reason code', async () => {
    provider.deletePost = undefined as any;
    postsRepository.getPostsByGroupIncludingDeleted.mockResolvedValue([
      post({ releaseId: null, state: 'PUBLISHED' }),
    ]);

    const result = await service.getCapabilities('org-1', 'group-1');

    expect(result.canDelete).toBe(false);
    expect(result.channels[0].reasonCode).toBe('missing_release_id');
    expect(result.channels[0].reason).toBe('A published release has no platform ID');
  });

  it('ignores queued channels while deleting every published channel', async () => {
    const queued = post({
      id: 'post-queued',
      integrationId: 'integration-queued',
      integration: integration({ id: 'integration-queued', name: 'Queued account' }),
      releaseId: null,
      state: 'QUEUE',
    });
    postsRepository.getPostsByGroupIncludingDeleted.mockResolvedValue([post(), queued]);

    const result = await service.deleteRemote('org-1', 'group-1', 'user-1');

    expect(result.outcome).toBe('deleted');
    expect(result.channels).toHaveLength(1);
    expect(result.channels[0].integrationId).toBe('integration-1');
    expect(provider.deletePost).toHaveBeenCalledTimes(1);
  });

  it('deletes roots and replies, passes parent context, then soft-deletes locally', async () => {
    const reply = post({
      id: 'post-2',
      parentPostId: 'post-1',
      releaseId: 'release-2',
    });
    postsRepository.getPostsByGroupIncludingDeleted.mockResolvedValue([post(), reply]);
    provider.deletePost
      .mockResolvedValueOnce({ status: 'deleted' })
      .mockResolvedValueOnce({ status: 'already_deleted' });

    const result = await service.deleteRemote('org-1', 'group-1', 'user-1');

    expect(provider.deletePost).toHaveBeenCalledTimes(2);
    expect(provider.deletePost).toHaveBeenNthCalledWith(
      2,
      'account-1',
      'token-1',
      expect.objectContaining({
        id: 'post-2',
        releaseId: 'release-2',
        parentReleaseId: 'release-1',
        settings: { channel: 'C1' },
      }),
      expect.any(Object),
      { client_id: 'client' }
    );
    expect(postsService.deletePost).toHaveBeenCalledWith('org-1', 'group-1');
    expect(result).toMatchObject({ outcome: 'deleted', localDeleted: true });
    expect(result.channels[0].status).toBe('deleted');
    expect(auditService.record).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'org-1',
        userId: 'user-1',
        action: 'post.remote-delete',
        resourceId: 'group-1',
        metadata: expect.objectContaining({
          releaseCount: 2,
          deletedCount: 1,
          alreadyDeletedCount: 1,
          failedCount: 0,
        }),
      })
    );
  });

  it('deletes a nested LinkedIn comment against the thread root URN', async () => {
    const linkedinProvider = new LinkedinProvider();
    const fetchMock = vi.spyOn(linkedinProvider, 'fetch').mockResolvedValue(
      new Response(null, { status: 204 })
    );
    provider.deletePost.mockImplementation((...args: any[]) =>
      (linkedinProvider.deletePost as any)(...args)
    );
    const root = post({
      integration: integration({ providerIdentifier: 'linkedin' }),
      releaseId: 'urn:li:share:parent',
    });
    const firstComment = post({
      id: 'post-2',
      integration: integration({ providerIdentifier: 'linkedin' }),
      parentPostId: 'post-1',
      releaseId: 'comment-1',
    });
    const secondComment = post({
      id: 'post-3',
      integration: integration({ providerIdentifier: 'linkedin' }),
      parentPostId: 'post-2',
      releaseId: 'comment-2',
    });
    postsRepository.getPostsByGroupIncludingDeleted.mockResolvedValue([
      root,
      firstComment,
      secondComment,
    ]);

    const result = await service.deleteRemote('org-1', 'group-1', 'user-1');

    expect(result.outcome).toBe('deleted');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      'https://api.linkedin.com/rest/socialActions/urn%3Ali%3Ashare%3Aparent/comments/comment-2',
      expect.objectContaining({ method: 'DELETE' })
    );
  });

  it('deletes a LinkedIn root and other channels while skipping the legacy comment row', async () => {
    const linkedin = integration({ providerIdentifier: 'linkedin' });
    const root = post({
      integration: linkedin,
      releaseId: 'urn:li:share:parent',
    });
    const legacyComment = post({
      id: 'post-2',
      integration: linkedin,
      parentPostId: 'post-1',
      releaseId: 'urn:li:share:parent',
    });
    const otherChannel = post({
      id: 'post-3',
      integrationId: 'integration-2',
      integration: integration({ id: 'integration-2', name: 'Other account' }),
      releaseId: 'release-2',
    });
    postsRepository.getPostsByGroupIncludingDeleted.mockResolvedValue([
      root,
      legacyComment,
      otherChannel,
    ]);
    provider.deletePost
      .mockResolvedValueOnce({ status: 'deleted' })
      .mockResolvedValueOnce({ status: 'deleted' });

    const capabilities = await service.getCapabilities('org-1', 'group-1');

    expect(capabilities.canDelete).toBe(true);
    expect(capabilities.channels[0].supported).toBe(true);

    const result = await service.deleteRemote('org-1', 'group-1', 'user-1');

    expect(provider.deletePost).toHaveBeenCalledTimes(2);
    expect(provider.deletePost).toHaveBeenNthCalledWith(
      1,
      'account-1',
      'token-1',
      expect.objectContaining({ id: 'post-1', releaseId: 'urn:li:share:parent' }),
      expect.any(Object),
      { client_id: 'client' }
    );
    expect(provider.deletePost).toHaveBeenNthCalledWith(
      2,
      'account-1',
      'token-1',
      expect.objectContaining({ id: 'post-3', releaseId: 'release-2' }),
      expect.any(Object),
      { client_id: 'client' }
    );
    expect(result.outcome).toBe('deleted');
    expect(result.localDeleted).toBe(true);
    expect(
      result.channels.find((channel) => channel.integrationId === 'integration-1')
    ).toMatchObject({
      releases: [
        { postId: 'post-1', status: 'deleted' },
        { postId: 'post-2', status: 'already_deleted' },
      ],
    });
    expect(postsService.deletePost).toHaveBeenCalledWith('org-1', 'group-1');
  });

  it('rejects remote deletion when only a legacy LinkedIn comment is left', async () => {
    const linkedin = integration({ providerIdentifier: 'linkedin' });
    const root = post({
      integration: linkedin,
      releaseId: 'urn:li:share:parent',
      deletedAt: new Date(),
    });
    const legacyComment = post({
      id: 'post-2',
      integration: linkedin,
      parentPostId: 'post-1',
      releaseId: 'urn:li:share:parent',
    });
    postsRepository.getPostsByGroupIncludingDeleted.mockResolvedValue([
      root,
      legacyComment,
    ]);

    const result = await service.getCapabilities('org-1', 'group-1');

    expect(result.canDelete).toBe(false);
    expect(result.channels[0]).toMatchObject({
      supported: false,
      reasonCode: 'legacy_comment_id',
    });
    expect(result.channels[0].reason).toContain("can't be deleted on LinkedIn");

    await expect(
      service.deleteRemote('org-1', 'group-1', 'user-1')
    ).rejects.toMatchObject({
      response: { code: 'REMOTE_DELETE_UNSUPPORTED' },
    });
    expect(provider.deletePost).not.toHaveBeenCalled();
    expect(postsService.deletePost).not.toHaveBeenCalled();
  });

  it('keeps LinkedIn root-post URNs deletable', async () => {
    postsRepository.getPostsByGroupIncludingDeleted.mockResolvedValue([
      post({
        integration: integration({ providerIdentifier: 'linkedin' }),
        releaseId: 'urn:li:share:root',
      }),
    ]);

    const result = await service.getCapabilities('org-1', 'group-1');

    expect(result.canDelete).toBe(true);
    expect(result.channels[0].supported).toBe(true);
  });

  it('deletes every stored additional release before soft-deleting locally', async () => {
    postsRepository.getPostsByGroupIncludingDeleted.mockResolvedValue([
      post({
        integration: integration({ providerIdentifier: 'facebook' }),
        settings: JSON.stringify({ post_type: 'story' }),
        image: JSON.stringify([
          { path: 'one.jpg' },
          { path: 'two.jpg' },
          { path: 'three.jpg' },
        ]),
        releaseId: 'final-story',
        releaseURL: 'https://facebook.com/stories/final-story',
        additionalReleases: [
          {
            postId: 'earlier-story-1',
            releaseURL: 'https://facebook.com/stories/earlier-story-1',
          },
          {
            postId: 'earlier-story-2',
            releaseURL: 'https://facebook.com/stories/earlier-story-2',
          },
        ],
      }),
    ]);

    const preview = await service.getCapabilities('org-1', 'group-1');
    expect(preview.releaseCount).toBe(3);
    expect(preview.channels[0].releaseCount).toBe(3);
    expect(preview.canDelete).toBe(true);

    const result = await service.deleteRemote('org-1', 'group-1', 'user-1');

    expect(provider.deletePost).toHaveBeenCalledTimes(3);
    expect(
      provider.deletePost.mock.calls.map((call) => call[2].releaseId)
    ).toEqual(['final-story', 'earlier-story-1', 'earlier-story-2']);
    expect(provider.deletePost).toHaveBeenNthCalledWith(
      2,
      'account-1',
      'token-1',
      expect.objectContaining({
        releaseId: 'earlier-story-1',
        releaseURL: 'https://facebook.com/stories/earlier-story-1',
      }),
      expect.any(Object),
      { client_id: 'client' }
    );
    expect(postsService.deletePost).toHaveBeenCalledWith('org-1', 'group-1');
    expect(result).toMatchObject({ outcome: 'deleted', localDeleted: true });
    expect(result.channels[0].status).toBe('deleted');
    expect(auditService.record).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          releaseCount: 3,
          deletedCount: 3,
          failedCount: 0,
        }),
      })
    );
  });

  it('reports manual cleanup for a legacy multi-story post that only stored the final id', async () => {
    postsRepository.getPostsByGroupIncludingDeleted.mockResolvedValue([
      post({
        integration: integration({ providerIdentifier: 'facebook' }),
        settings: JSON.stringify({ post_type: 'story' }),
        image: JSON.stringify([
          { path: 'one.jpg' },
          { path: 'two.jpg' },
          { path: 'three.jpg' },
        ]),
        releaseId: 'fb-3',
        releaseURL: 'https://facebook.com/stories/fb-3',
        additionalReleases: null,
      }),
    ]);

    const result = await service.deleteRemote('org-1', 'group-1', 'user-1');

    expect(provider.deletePost).toHaveBeenCalledTimes(1);
    expect(provider.deletePost).toHaveBeenCalledWith(
      'account-1',
      'token-1',
      expect.objectContaining({ releaseId: 'fb-3' }),
      expect.any(Object),
      { client_id: 'client' }
    );
    expect(postsService.deletePost).not.toHaveBeenCalled();
    expect(result).toMatchObject({ outcome: 'partial', localDeleted: false });
    expect(result.channels[0].status).toBe('partial');
    expect(result.channels[0].releases[0]).toMatchObject({
      releaseId: 'fb-3',
      status: 'deleted',
    });
    expect(result.channels[0].releases[1]).toMatchObject({
      postId: 'post-1',
      releaseId: 'fb-3',
      status: 'failed',
      code: 'manual_cleanup_required',
      message:
        'Earlier stories from this post were published before Postmill kept their IDs. Remove them in Facebook.',
    });
  });

  it('reports manual cleanup for a legacy Telegram album that only stored the first message', async () => {
    postsRepository.getPostsByGroupIncludingDeleted.mockResolvedValue([
      post({
        integration: integration({ providerIdentifier: 'telegram' }),
        image: JSON.stringify([{ path: 'one.jpg' }, { path: 'two.jpg' }]),
        releaseId: '41',
        releaseURL: 'https://t.me/channel/41',
        additionalReleases: null,
      }),
    ]);

    const result = await service.deleteRemote('org-1', 'group-1', 'user-1');

    expect(provider.deletePost).toHaveBeenCalledTimes(1);
    expect(provider.deletePost).toHaveBeenCalledWith(
      'account-1',
      'token-1',
      expect.objectContaining({ releaseId: '41' }),
      expect.any(Object),
      { client_id: 'client' }
    );
    expect(postsService.deletePost).not.toHaveBeenCalled();
    expect(result).toMatchObject({ outcome: 'partial', localDeleted: false });
    expect(result.channels[0].status).toBe('partial');
    expect(result.channels[0].releases[0]).toMatchObject({
      releaseId: '41',
      status: 'deleted',
    });
    expect(result.channels[0].releases[1]).toMatchObject({
      postId: 'post-1',
      releaseId: '41',
      status: 'failed',
      code: 'manual_cleanup_required_telegram',
      message:
        'This Telegram album was published before Postmill kept every message ID. Remove the remaining photos or videos in Telegram.',
    });
  });

  it('does not ask for manual cleanup when a Telegram album stored every message id', async () => {
    postsRepository.getPostsByGroupIncludingDeleted.mockResolvedValue([
      post({
        integration: integration({ providerIdentifier: 'telegram' }),
        image: JSON.stringify([{ path: 'one.jpg' }, { path: 'two.jpg' }]),
        releaseId: '41,42',
        releaseURL: 'https://t.me/channel/41',
        additionalReleases: null,
      }),
    ]);

    const result = await service.deleteRemote('org-1', 'group-1', 'user-1');

    expect(provider.deletePost).toHaveBeenCalledTimes(1);
    expect(provider.deletePost).toHaveBeenCalledWith(
      'account-1',
      'token-1',
      expect.objectContaining({ releaseId: '41,42' }),
      expect.any(Object),
      { client_id: 'client' }
    );
    expect(postsService.deletePost).toHaveBeenCalledWith('org-1', 'group-1');
    expect(result).toMatchObject({ outcome: 'deleted', localDeleted: true });
    expect(result.channels[0].status).toBe('deleted');
    expect(result.channels[0].releases).toHaveLength(1);
  });

  it('leaves a single-media Telegram post unchanged', async () => {
    postsRepository.getPostsByGroupIncludingDeleted.mockResolvedValue([
      post({
        integration: integration({ providerIdentifier: 'telegram' }),
        image: JSON.stringify([{ path: 'one.jpg' }]),
        releaseId: '41',
        releaseURL: 'https://t.me/channel/41',
        additionalReleases: null,
      }),
    ]);

    const result = await service.deleteRemote('org-1', 'group-1', 'user-1');

    expect(provider.deletePost).toHaveBeenCalledTimes(1);
    expect(postsService.deletePost).toHaveBeenCalledWith('org-1', 'group-1');
    expect(result).toMatchObject({ outcome: 'deleted', localDeleted: true });
    expect(result.channels[0].status).toBe('deleted');
    expect(result.channels[0].releases).toHaveLength(1);
  });

  it('leaves a legacy single-media Facebook story unchanged', async () => {
    postsRepository.getPostsByGroupIncludingDeleted.mockResolvedValue([
      post({
        integration: integration({ providerIdentifier: 'facebook' }),
        settings: JSON.stringify({ post_type: 'story' }),
        image: JSON.stringify([{ path: 'one.jpg' }]),
        releaseId: 'fb-1',
        releaseURL: 'https://facebook.com/stories/fb-1',
        additionalReleases: null,
      }),
    ]);

    const result = await service.deleteRemote('org-1', 'group-1', 'user-1');

    expect(provider.deletePost).toHaveBeenCalledTimes(1);
    expect(postsService.deletePost).toHaveBeenCalledWith('org-1', 'group-1');
    expect(result).toMatchObject({ outcome: 'deleted', localDeleted: true });
    expect(result.channels[0].status).toBe('deleted');
  });

  it('keeps the local group when an earlier story cannot be deleted', async () => {
    postsRepository.getPostsByGroupIncludingDeleted.mockResolvedValue([
      post({
        releaseId: 'final-story',
        additionalReleases: [
          { postId: 'earlier-story', releaseURL: 'https://facebook.com/stories/earlier-story' },
        ],
      }),
    ]);
    provider.deletePost
      .mockResolvedValueOnce({ status: 'deleted' })
      .mockRejectedValueOnce(new BadBodyError('x', '{}', '{}', 'denied', 403));

    const result = await service.deleteRemote('org-1', 'group-1', 'user-1');

    expect(provider.deletePost).toHaveBeenCalledTimes(2);
    expect(postsService.deletePost).not.toHaveBeenCalled();
    expect(result).toMatchObject({ outcome: 'partial', localDeleted: false });
    expect(result.channels[0].status).toBe('partial');
    expect(result.channels[0].releases[1]).toMatchObject({
      postId: 'post-1',
      releaseId: 'earlier-story',
      status: 'failed',
      code: 'permission_denied',
    });
  });

  it('continues after failures, preserves local posts, and returns sanitized errors', async () => {
    const other = post({
      id: 'post-2',
      integrationId: 'integration-2',
      integration: integration({ id: 'integration-2', name: 'Other account' }),
      releaseId: 'release-2',
    });
    postsRepository.getPostsByGroupIncludingDeleted.mockResolvedValue([post(), other]);
    provider.deletePost
      .mockRejectedValueOnce(
        new BadBodyError('x', '{"secret":"raw-upstream"}', '{}', 'raw-upstream', 403)
      )
      .mockResolvedValueOnce({ status: 'deleted' });

    const result = await service.deleteRemote('org-1', 'group-1', 'user-1');

    expect(provider.deletePost).toHaveBeenCalledTimes(2);
    expect(postsService.deletePost).not.toHaveBeenCalled();
    expect(result).toMatchObject({ outcome: 'partial', localDeleted: false });
    expect(result.channels.map((channel) => channel.status)).toEqual(['failed', 'deleted']);
    expect(result.channels[0].releases[0]).toMatchObject({
      status: 'failed',
      code: 'permission_denied',
      message: 'The connected account does not have permission to delete this content',
    });
    expect(JSON.stringify(result)).not.toContain('raw-upstream');
  });

  it('returns failed when every provider call fails', async () => {
    provider.deletePost.mockRejectedValue(new Error('network details'));

    const result = await service.deleteRemote('org-1', 'group-1', 'user-1');

    expect(result).toMatchObject({ outcome: 'failed', localDeleted: false });
    expect(result.channels[0].releases[0].code).toBe('unknown');
    expect(postsService.deletePost).not.toHaveBeenCalled();
  });

  it('keeps the rate_limited code for a persistent throttle', async () => {
    provider.deletePost.mockRejectedValue(
      new SocialRateLimitError('x', 429, 'x is rate-limiting requests')
    );

    const result = await service.deleteRemote('org-1', 'group-1', 'user-1');

    expect(result).toMatchObject({ outcome: 'failed', localDeleted: false });
    expect(result.channels[0].releases[0]).toMatchObject({
      status: 'failed',
      code: 'rate_limited',
    });
    expect(postsService.deletePost).not.toHaveBeenCalled();
  });

  it.each([
    ['X', { code: 401 }],
    ['YouTube', { status: 401 }],
    ['Telegram', { code: 'ETELEGRAM', response: { statusCode: 401 } }],
  ])('refreshes and retries after a %s SDK auth failure', async (_name, shape) => {
    provider.deletePost
      .mockRejectedValueOnce(Object.assign(new Error('unauthorized'), shape))
      .mockResolvedValueOnce({ status: 'deleted' });

    const result = await service.deleteRemote('org-1', 'group-1', 'user-1');

    expect(refreshIntegrationService.refresh).toHaveBeenCalledTimes(1);
    expect(provider.deletePost).toHaveBeenCalledTimes(2);
    expect(provider.deletePost).toHaveBeenLastCalledWith(
      'account-1',
      'new-token',
      expect.any(Object),
      expect.any(Object),
      { client_id: 'client' }
    );
    expect(result.outcome).toBe('deleted');
  });

  it.each([
    ['X', { code: 403 }, 'permission_denied'],
    ['YouTube', { status: 429 }, 'rate_limited'],
    ['Telegram', { code: 'ETELEGRAM', response: { statusCode: 503 } }, 'provider_unavailable'],
  ])('classifies a %s SDK HTTP failure', async (_name, shape, code) => {
    provider.deletePost.mockRejectedValue(Object.assign(new Error('upstream'), shape));

    const result = await service.deleteRemote('org-1', 'group-1', 'user-1');

    expect(result.channels[0].releases[0]).toMatchObject({ status: 'failed', code });
    expect(refreshIntegrationService.refresh).not.toHaveBeenCalled();
    expect(postsService.deletePost).not.toHaveBeenCalled();
  });

  it('does not refresh twice when an SDK auth failure persists', async () => {
    provider.deletePost.mockRejectedValue(Object.assign(new Error('unauthorized'), { code: 401 }));

    const result = await service.deleteRemote('org-1', 'group-1', 'user-1');

    expect(refreshIntegrationService.refresh).toHaveBeenCalledTimes(1);
    expect(provider.deletePost).toHaveBeenCalledTimes(2);
    expect(result.channels[0].releases[0].code).toBe('reconnect_required');
    expect(postsService.deletePost).not.toHaveBeenCalled();
  });

  it('does not refresh a Telegram SDK auth failure without a refresh token', async () => {
    postsRepository.getPostsByGroupIncludingDeleted.mockResolvedValue([
      post({
        integration: integration({ providerIdentifier: 'telegram', refreshToken: '' }),
      }),
    ]);
    provider.deletePost.mockRejectedValue(
      Object.assign(new Error('unauthorized'), {
        code: 'ETELEGRAM',
        response: { statusCode: 401 },
      })
    );

    const result = await service.deleteRemote('org-1', 'group-1', 'user-1');

    expect(refreshIntegrationService.refresh).not.toHaveBeenCalled();
    expect(integrationService.disconnectChannel).not.toHaveBeenCalled();
    expect(provider.deletePost).toHaveBeenCalledTimes(1);
    expect(result.channels[0].releases[0].code).toBe('reconnect_required');
    expect(postsService.deletePost).not.toHaveBeenCalled();
  });

  it.each([
    [
      'a native TimeoutError',
      Object.assign(new Error('The operation was aborted'), {
        name: 'TimeoutError',
      }),
    ],
    [
      'a transport error carrying a timeout code',
      Object.assign(new Error('fetch failed'), {
        code: 'UND_ERR_CONNECT_TIMEOUT',
      }),
    ],
    [
      'a timeout wrapped by SocialAbstract.fetchRaw',
      new Error('Outbound request to x timed out after 30000ms'),
    ],
  ])(
    'classifies %s as provider_unavailable without deleting locally',
    async (_label, error) => {
      provider.deletePost.mockRejectedValue(error);

      const result = await service.deleteRemote('org-1', 'group-1', 'user-1');

      expect(result).toMatchObject({ outcome: 'failed', localDeleted: false });
      expect(result.channels[0].releases[0]).toMatchObject({
        status: 'failed',
        code: 'provider_unavailable',
        message: 'The platform is temporarily unavailable; retry later',
      });
      expect(postsService.deletePost).not.toHaveBeenCalled();
    }
  );

  it('refreshes once after an auth failure and retries with the new token', async () => {
    provider.deletePost
      .mockRejectedValueOnce(new RefreshTokenError('x', '{}', '{}', 'expired'))
      .mockResolvedValueOnce({ status: 'deleted' });

    const result = await service.deleteRemote('org-1', 'group-1', 'user-1');

    expect(refreshIntegrationService.refresh).toHaveBeenCalledTimes(1);
    expect(provider.deletePost).toHaveBeenCalledTimes(2);
    expect(provider.deletePost).toHaveBeenLastCalledWith(
      'account-1',
      'new-token',
      expect.any(Object),
      expect.any(Object),
      { client_id: 'client' }
    );
    expect(result.outcome).toBe('deleted');
  });

  it('refreshes an expired channel token once for every release in the group', async () => {
    const expired = () =>
      integration({ tokenExpiration: new Date(Date.now() - 60_000) });
    const reply = post({
      id: 'post-2',
      parentPostId: 'post-1',
      releaseId: 'release-2',
      integration: expired(),
    });
    postsRepository.getPostsByGroupIncludingDeleted.mockResolvedValue([
      post({ integration: expired() }),
      reply,
    ]);
    refreshIntegrationService.refresh.mockResolvedValue({ accessToken: 'new-token' });

    const result = await service.deleteRemote('org-1', 'group-1', 'user-1');

    expect(result.outcome).toBe('deleted');
    expect(refreshIntegrationService.refresh).toHaveBeenCalledTimes(1);
    expect(provider.deletePost).toHaveBeenCalledTimes(2);
    for (const call of provider.deletePost.mock.calls) {
      expect(call[1]).toBe('new-token');
    }
  });

  it('reuses one refresh across releases after a RefreshTokenError', async () => {
    const reply = post({
      id: 'post-2',
      parentPostId: 'post-1',
      releaseId: 'release-2',
    });
    postsRepository.getPostsByGroupIncludingDeleted.mockResolvedValue([post(), reply]);
    provider.deletePost.mockImplementation((_id, accessToken) =>
      accessToken === 'token-1'
        ? Promise.reject(new RefreshTokenError('x', '{}', '{}', 'expired'))
        : Promise.resolve({ status: 'deleted' })
    );

    const result = await service.deleteRemote('org-1', 'group-1', 'user-1');

    expect(result.outcome).toBe('deleted');
    expect(refreshIntegrationService.refresh).toHaveBeenCalledTimes(1);
    expect(provider.deletePost).toHaveBeenCalledTimes(3);
    expect(
      provider.deletePost.mock.calls.filter((call) => call[1] === 'new-token')
    ).toHaveLength(2);
  });

  it('maps a failed refresh to reconnect_required without a local delete', async () => {
    refreshIntegrationService.refresh.mockResolvedValue(false);
    provider.deletePost.mockRejectedValue(new RefreshTokenError('x', '{}', '{}', 'expired'));

    const result = await service.deleteRemote('org-1', 'group-1', 'user-1');

    expect(result).toMatchObject({ outcome: 'failed', localDeleted: false });
    expect(result.channels[0].releases[0].code).toBe('reconnect_required');
    expect(postsService.deletePost).not.toHaveBeenCalled();
  });

  it('returns already_deleted without resolving providers for a soft-deleted group', async () => {
    postsRepository.getPostsByGroupIncludingDeleted.mockResolvedValue([
      post({ deletedAt: new Date() }),
    ]);

    const result = await service.deleteRemote('org-1', 'group-1', 'user-1');

    expect(result).toEqual({ outcome: 'already_deleted', localDeleted: true, channels: [] });
    expect(integrationManager.getSocialIntegrationUnchecked).not.toHaveBeenCalled();
    expect(provider.deletePost).not.toHaveBeenCalled();
    expect(postsService.deletePost).not.toHaveBeenCalled();
  });

  it('rejects unsupported groups before any remote call', async () => {
    provider.deletePost = undefined as any;

    await expect(service.deleteRemote('org-1', 'group-1', 'user-1')).rejects.toBeInstanceOf(
      ConflictException
    );
    expect(postsService.deletePost).not.toHaveBeenCalled();
  });

  it('rejects imported groups before any remote deletion side effects', async () => {
    postsRepository.getPostsByGroupIncludingDeleted.mockResolvedValue([
      post({ creationMethod: 'IMPORT' }),
    ]);
    postsService.deletePost.mockRejectedValue(
      new BadRequestException('Imported posts are read-only')
    );

    await expect(
      service.deleteRemote('org-1', 'group-1', 'user-1')
    ).rejects.toThrow('Imported posts are read-only');
    expect(integrationManager.getSocialIntegrationUnchecked).not.toHaveBeenCalled();
    expect(channelEgressService.resolve).not.toHaveBeenCalled();
    expect(refreshIntegrationService.refresh).not.toHaveBeenCalled();
    expect(provider.deletePost).not.toHaveBeenCalled();
    expect(postsService.deletePost).not.toHaveBeenCalled();
    expect(auditService.record).not.toHaveBeenCalled();
  });

  it('returns 404 semantics for an unknown or foreign group', async () => {
    postsRepository.getPostsByGroupIncludingDeleted.mockResolvedValue([]);

    await expect(service.getCapabilities('org-1', 'foreign-group')).rejects.toBeInstanceOf(
      NotFoundException
    );
  });

  it('resolves the channel VPN dispatcher before provider deletion', async () => {
    const dispatcher = { id: 'vpn' };
    channelEgressService.resolve.mockResolvedValue(dispatcher);
    provider.deletePost.mockImplementation(() => {
      expect(getVpnDispatcher()).toBe(dispatcher);
      return Promise.resolve({ status: 'deleted' });
    });

    await service.deleteRemote('org-1', 'group-1', 'user-1');

    expect(channelEgressService.resolve).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'integration-1' })
    );
    expect(provider.deletePost).toHaveBeenCalledTimes(1);
  });
});
