import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/posts/posts.service', () => ({
  PostsService: class MockPostsService {},
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/posts/post-pause.service', () => ({
  PostPauseService: class MockPostPauseService {},
}));

vi.mock('@postmill-ai/nestjs-libraries/agent/agent.graph.service', () => ({
  AgentGraphService: class MockAgentGraphService {},
}));

vi.mock('@postmill-ai/nestjs-libraries/short-linking/short.link.service', () => ({
  ShortLinkService: class MockShortLinkService {
    shouldShortlink = vi.fn();
  },
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/posts/post-deletion.service', () => ({
  PostDeletionService: class MockPostDeletionService {
    getCapabilities = vi.fn();
    deleteRemote = vi.fn();
  },
}));

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/roles/roles.service', () => ({
  RolesService: class MockRolesService {},
}));

vi.mock('@postmill-ai/nestjs-libraries/ai/governance/media.service', () => ({
  AiMediaService: class MockAiMediaService {},
}));

import { PostsController } from './posts.controller';
import { PostsService } from '@postmill-ai/nestjs-libraries/database/prisma/posts/posts.service';
import { PostPauseService } from '@postmill-ai/nestjs-libraries/database/prisma/posts/post-pause.service';
import { AgentGraphService } from '@postmill-ai/nestjs-libraries/agent/agent.graph.service';
import { ShortLinkService } from '@postmill-ai/nestjs-libraries/short-linking/short.link.service';
import { PostDeletionService } from '@postmill-ai/nestjs-libraries/database/prisma/posts/post-deletion.service';
import { REQUIRE_PERMISSION_KEY } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { CHECK_POLICIES_KEY } from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import {
  AuthorizationActions,
  Sections,
} from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';

describe('PostsController', () => {
  let controller: PostsController;
  let shortLinkService: ShortLinkService;
  let postsService: {
    changeGroupDate: ReturnType<typeof vi.fn>;
    changePostStatus: ReturnType<typeof vi.fn>;
    getPostById: ReturnType<typeof vi.fn>;
    getPostRootsByGroup: ReturnType<typeof vi.fn>;
    findFreeDateTime: ReturnType<typeof vi.fn>;
    getComments: ReturnType<typeof vi.fn>;
    updatePostMetadata: ReturnType<typeof vi.fn>;
    validatePosts: ReturnType<typeof vi.fn>;
    validateAndCreatePost: ReturnType<typeof vi.fn>;
  };
  let postDeletionService: PostDeletionService;
  let postPauseService: any;
  let permissionsService: { check: ReturnType<typeof vi.fn> };
  let rolesService: { getEffectivePermissions: ReturnType<typeof vi.fn> };
  let aiMediaService: { hasHostedStorageHeadroom: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.clearAllMocks();
    permissionsService = {
      check: vi.fn().mockResolvedValue({ can: () => true }),
    };
    rolesService = {
      getEffectivePermissions: vi.fn().mockResolvedValue({
        permissions: ['posts:create', 'media:create'],
      }),
    };
    aiMediaService = {
      hasHostedStorageHeadroom: vi.fn().mockResolvedValue(true),
    };
    shortLinkService = new (ShortLinkService as any)();
    postsService = {
      changeGroupDate: vi.fn(),
      changePostStatus: vi.fn(),
      getPostById: vi.fn().mockResolvedValue(null),
      getPostRootsByGroup: vi.fn().mockResolvedValue([]),
      findFreeDateTime: vi.fn().mockResolvedValue('2026-06-01T01:20:00'),
      getComments: vi.fn(),
      updatePostMetadata: vi.fn(),
      validatePosts: vi.fn(),
      validateAndCreatePost: vi.fn(),
    };
    postDeletionService = new (PostDeletionService as any)();
    postPauseService = {
      getStatus: vi.fn().mockResolvedValue({ paused: false }),
      pause: vi.fn().mockResolvedValue({ paused: true }),
      resume: vi.fn().mockResolvedValue({ paused: false }),
    };
    controller = new PostsController(
      postsService as unknown as PostsService,
      postPauseService,
      {} as AgentGraphService,
      shortLinkService,
      postDeletionService,
      permissionsService as any,
      rolesService as any,
      aiMediaService as any,
    );
  });

  describe('findSlot', () => {
    it('passes selected channels and the user time zone to the service', async () => {
      const result = await controller.findSlot({ id: 'org-1' } as any, {
        integrations: 'int-1, int-2',
        tz: 'Asia/Manila',
      });

      expect(postsService.findFreeDateTime).toHaveBeenCalledWith('org-1', {
        integrationIds: ['int-1', 'int-2'],
        timezone: 'Asia/Manila',
      });
      expect(result).toEqual({ date: '2026-06-01T01:20:00' });
    });

    it('keeps omitted channel filters distinct from an empty selection', async () => {
      await controller.findSlot({ id: 'org-1' } as any, {});
      await controller.findSlot({ id: 'org-1' } as any, { integrations: '' });

      expect(postsService.findFreeDateTime).toHaveBeenNthCalledWith(1, 'org-1', {
        integrationIds: undefined,
        timezone: undefined,
      });
      expect(postsService.findFreeDateTime).toHaveBeenNthCalledWith(2, 'org-1', {
        integrationIds: [],
        timezone: undefined,
      });
    });

    it('adds the time zone to the single-channel route', async () => {
      await controller.findSlotIntegration(
        { id: 'org-1' } as any,
        'int-1',
        'Asia/Manila'
      );

      expect(postsService.findFreeDateTime).toHaveBeenCalledWith('org-1', {
        integrationIds: ['int-1'],
        timezone: 'Asia/Manila',
      });
    });
  });

  describe('validatePosts', () => {
    it('passes the outer draft type to nested post validation', async () => {
      const body = {
        type: 'draft',
        posts: [{ value: [{ content: 'Draft text', image: [] }] }],
      };

      await controller.validatePosts({ id: 'org-1' } as any, body as any);

      expect(postsService.validatePosts).toHaveBeenCalledWith(
        'org-1',
        body.posts,
        'draft'
      );
    });
  });

  describe('createPost idempotency', () => {
    it('forwards the x-idempotency-key header to the service', async () => {
      const body = { type: 'schedule', posts: [] } as any;
      postsService.validateAndCreatePost.mockResolvedValue([
        { postId: 'post-1', integration: 'int-1' },
      ]);

      const result = await controller.createPost(
        { id: 'org-1' } as any,
        { id: 'user-1' } as any,
        body,
        'key-1'
      );

      expect(postsService.validateAndCreatePost).toHaveBeenCalledWith(
        'org-1',
        body,
        'WEB',
        false,
        'user-1',
        'key-1'
      );
      expect(result).toEqual([{ postId: 'post-1', integration: 'int-1' }]);
    });

    it('passes undefined when the header is absent (unchanged behaviour)', async () => {
      const body = { type: 'schedule', posts: [] } as any;
      postsService.validateAndCreatePost.mockResolvedValue([]);

      await controller.createPost(
        { id: 'org-1' } as any,
        { id: 'user-1' } as any,
        body
      );

      expect(postsService.validateAndCreatePost).toHaveBeenCalledWith(
        'org-1',
        body,
        'WEB',
        false,
        'user-1',
        undefined
      );
    });
  });

  describe('getComments', () => {
    it('returns internal comments for a post in the current org', async () => {
      const comments = [{ id: 'comment-1', content: 'Internal note' }];
      postsService.getComments.mockResolvedValue(comments);

      const result = await controller.getComments({ id: 'org-1' } as any, 'post-1');

      expect(postsService.getComments).toHaveBeenCalledWith('org-1', 'post-1');
      expect(result).toEqual({ comments });
    });
  });

  describe('updatePostMetadata', () => {
    it('delegates org-scoped campaign and tag metadata updates', async () => {
      const body = { campaignId: 'campaign-1', tags: [{ value: 'Launch', label: 'Launch' }] };
      postsService.updatePostMetadata.mockResolvedValue({ success: true });

      await controller.updatePostMetadata({ id: 'org-1' } as any, 'post-1', body);

      expect(postsService.updatePostMetadata).toHaveBeenCalledWith('org-1', 'post-1', body);
    });
  });

  describe('shouldShortlink', () => {
    it('returns enriched response including provider name and domain', async () => {
      const org = { id: 'org-1' } as any;
      const body = { messages: ['check https://example.com'] };
      vi.mocked(shortLinkService.shouldShortlink).mockResolvedValue({
        ask: true,
        providerName: 'Bitly',
        domain: 'bit.ly',
      });

      const result = await controller.shouldShortlink(org, body);

      expect(shortLinkService.shouldShortlink).toHaveBeenCalledWith('org-1', body.messages);
      expect(result).toEqual({
        ask: true,
        providerName: 'Bitly',
        domain: 'bit.ly',
      });
    });

    it('returns ask:false when no provider or urls', async () => {
      const org = { id: 'org-1' } as any;
      const body = { messages: ['no urls here'] };
      vi.mocked(shortLinkService.shouldShortlink).mockResolvedValue({ ask: false });

      const result = await controller.shouldShortlink(org, body);

      expect(result).toEqual({ ask: false });
    });
  });

  describe('remote deletion', () => {
    it('delegates the capability preview to PostDeletionService', async () => {
      vi.mocked(postDeletionService.getCapabilities).mockResolvedValue({} as any);

      await controller.getDeletionCapabilities({ id: 'org-1' } as any, 'group-1');

      expect(postDeletionService.getCapabilities).toHaveBeenCalledWith('org-1', 'group-1');
      expect(Reflect.getMetadata(REQUIRE_PERMISSION_KEY, PostsController.prototype.getDeletionCapabilities)).toEqual({
        resource: 'posts',
        action: 'delete',
      });
    });

    it('delegates remote deletion with org and user ids', async () => {
      vi.mocked(postDeletionService.deleteRemote).mockResolvedValue({} as any);

      await controller.deletePostFromPlatforms(
        { id: 'org-1' } as any,
        { id: 'user-1' } as any,
        'group-1'
      );

      expect(postDeletionService.deleteRemote).toHaveBeenCalledWith(
        'org-1',
        'group-1',
        'user-1'
      );
      expect(Reflect.getMetadata(REQUIRE_PERMISSION_KEY, PostsController.prototype.deletePostFromPlatforms)).toEqual({
        resource: 'posts',
        action: 'delete',
      });
    });

    it('rejects recurring series before deleting only their latest occurrence', async () => {
      const { PostDeletionService: ActualPostDeletionService } = await vi.importActual<
        typeof import('@postmill-ai/nestjs-libraries/database/prisma/posts/post-deletion.service')
      >('@postmill-ai/nestjs-libraries/database/prisma/posts/post-deletion.service');
      const provider = { deletePost: vi.fn() };
      const repository = {
        getPostsByGroupIncludingDeleted: vi.fn().mockResolvedValue([
          {
            id: 'post-1',
            organizationId: 'org-1',
            integrationId: 'integration-1',
            integration: {
              id: 'integration-1',
              organizationId: 'org-1',
              providerIdentifier: 'x',
              providerVersion: 'v1',
              name: 'X account',
            },
            state: 'PUBLISHED',
            creationMethod: 'UNKNOWN',
            releaseId: 'latest-release',
            intervalInDays: 7,
            deletedAt: null,
          },
        ]),
      };
      const localPostsService = { deletePost: vi.fn() };
      const auditService = { record: vi.fn() };
      const actualDeletionService = new ActualPostDeletionService(
        repository as any,
        localPostsService as any,
        {
          getSocialIntegrationUnchecked: vi.fn().mockReturnValue(provider),
        } as any,
        {} as any,
        {} as any,
        { resolve: vi.fn() } as any,
        auditService as any
      );
      const actualController = new PostsController(
        postsService as unknown as PostsService,
        postPauseService,
        {} as AgentGraphService,
        shortLinkService,
        actualDeletionService,
        permissionsService as any,
        rolesService as any,
        aiMediaService as any
      );

      const capabilities = await actualController.getDeletionCapabilities(
        { id: 'org-1' } as any,
        'group-1'
      );
      expect(capabilities).toMatchObject({
        canDelete: false,
        channels: [{ supported: false, reasonCode: 'recurring_series' }],
      });
      await expect(
        actualController.deletePostFromPlatforms(
          { id: 'org-1' } as any,
          { id: 'user-1' } as any,
          'group-1'
        )
      ).rejects.toMatchObject({ response: { code: 'REMOTE_DELETE_UNSUPPORTED' } });
      expect(provider.deletePost).not.toHaveBeenCalled();
      expect(localPostsService.deletePost).not.toHaveBeenCalled();
      expect(auditService.record).not.toHaveBeenCalled();
    });
  });

  describe('changeGroupDate', () => {
    it('delegates the org, group, date, and explicit action', async () => {
      const org = { id: 'org-1' } as any;
      await controller.changeGroupDate(org, 'group-1', {
        date: '2030-01-01T10:00:00.000Z',
        action: 'update',
      });

      expect(postsService.changeGroupDate).toHaveBeenCalledWith(
        'org-1',
        'group-1',
        '2030-01-01T10:00:00.000Z',
        'update'
      );
    });

    it('defaults to the schedule action', async () => {
      await controller.changeGroupDate({ id: 'org-1' } as any, 'group-1', {
        date: '2030-01-01T10:00:00.000Z',
      });

      expect(postsService.changeGroupDate).toHaveBeenCalledWith(
        'org-1',
        'group-1',
        '2030-01-01T10:00:00.000Z',
        'schedule'
      );
    });
  });

  describe('changePostStatus', () => {
    it('delegates status changes through the internal session route', async () => {
      postsService.changePostStatus.mockResolvedValue({
        id: 'post-1',
        state: 'QUEUE',
      });

      const result = await controller.changePostStatus(
        { id: 'org-1' } as any,
        'post-1',
        { status: 'schedule' }
      );

      expect(postsService.changePostStatus).toHaveBeenCalledWith(
        'org-1',
        'post-1',
        'schedule'
      );
      expect(result).toEqual({ id: 'post-1', state: 'QUEUE' });
    });

    it('keeps the route on RBAC and the non-blocking monthly post action, not the API plan', () => {
      expect(
        Reflect.getMetadata(
          REQUIRE_PERMISSION_KEY,
          PostsController.prototype.changePostStatus
        )
      ).toEqual({ resource: 'posts', action: 'update' });
      expect(
        Reflect.getMetadata(
          CHECK_POLICIES_KEY,
          PostsController.prototype.changePostStatus
        )
      ).toEqual([[AuthorizationActions.Update, Sections.POSTS_PER_MONTH]]);
    });

    it('does not re-check schedule capacity when moving a post to draft', async () => {
      postsService.changePostStatus.mockResolvedValue({
        id: 'post-1',
        state: 'DRAFT',
      });

      await controller.changePostStatus(
        { id: 'org-1', createdAt: new Date() } as any,
        'post-1',
        { status: 'draft' }
      );

      expect(permissionsService.check).not.toHaveBeenCalled();
      expect(postsService.changePostStatus).toHaveBeenCalledWith(
        'org-1',
        'post-1',
        'draft'
      );
    });
  });

  describe('generatePosts', () => {
    const body = {
      research: 'Write about AI trends',
      isPicture: true,
      format: 'one_short',
      tone: 'company',
    } as any;

    const runGenerator = async () => {
      const stream = (async function* () {
        yield { event: 'post-time', data: { output: { content: [] } } };
      })();
      const agentGraphService = {
        start: vi.fn().mockResolvedValue(stream),
      };
      const localController = new PostsController(
        postsService as unknown as PostsService,
        postPauseService,
        agentGraphService as unknown as AgentGraphService,
        shortLinkService,
        postDeletionService,
        permissionsService as any,
        rolesService as any,
        aiMediaService as any
      );
      const writes: string[] = [];
      const req = { on: vi.fn() } as any;
      const res = {
        writableEnded: false,
        destroyed: false,
        setHeader: vi.fn(),
        write: vi.fn((chunk: string) => writes.push(chunk)),
        end: vi.fn(),
      } as any;

      await localController.generatePosts(
        { id: 'org-1' } as any,
        { id: 'user-1', isSuperAdmin: false } as any,
        body,
        req,
        res
      );

      return { agentGraphService, writes, res };
    };

    it('passes the requesting user id and storage eligibility to the graph', async () => {
      const { agentGraphService, writes, res } = await runGenerator();

      expect(agentGraphService.start).toHaveBeenCalledWith(
        'org-1',
        body,
        'user-1',
        { storeArtifact: true }
      );
      expect(writes).toHaveLength(1);
      expect(res.end).toHaveBeenCalled();
    });

    it('still generates text without media:create but disables picture storage', async () => {
      rolesService.getEffectivePermissions.mockResolvedValue({
        permissions: ['posts:create'],
      });

      const { agentGraphService, writes, res } = await runGenerator();

      expect(agentGraphService.start).toHaveBeenCalledWith(
        'org-1',
        body,
        'user-1',
        { storeArtifact: false, skipReason: 'media-permission' }
      );
      expect(permissionsService.check).not.toHaveBeenCalled();
      expect(aiMediaService.hasHostedStorageHeadroom).not.toHaveBeenCalled();
      expect(writes).toHaveLength(1);
      expect(res.end).toHaveBeenCalled();
    });

    it('disables picture storage when the STORAGE plan is unavailable', async () => {
      permissionsService.check.mockResolvedValue({ can: () => false });

      const { agentGraphService } = await runGenerator();

      expect(agentGraphService.start).toHaveBeenCalledWith(
        'org-1',
        body,
        'user-1',
        { storeArtifact: false, skipReason: 'storage-plan' }
      );
      expect(aiMediaService.hasHostedStorageHeadroom).not.toHaveBeenCalled();
    });

    it('disables picture storage when hosted headroom is exhausted', async () => {
      aiMediaService.hasHostedStorageHeadroom.mockResolvedValue(false);

      const { agentGraphService } = await runGenerator();

      expect(agentGraphService.start).toHaveBeenCalledWith(
        'org-1',
        body,
        'user-1',
        { storeArtifact: false, skipReason: 'storage-quota' }
      );
    });
  });

  describe('pause routes', () => {
    it('delegates status, pause, and resume with org and user scope', async () => {
      const org = { id: 'org-1' } as any;
      const user = { id: 'user-1' } as any;

      await controller.getPauseStatus(org);
      await controller.pausePosts(org, user);
      await controller.resumePosts(org, user);

      expect(postPauseService.getStatus).toHaveBeenCalledWith('org-1');
      expect(postPauseService.pause).toHaveBeenCalledWith('org-1', 'user-1');
      expect(postPauseService.resume).toHaveBeenCalledWith('org-1', 'user-1');
    });
  });
});
