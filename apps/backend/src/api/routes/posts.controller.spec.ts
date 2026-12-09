import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/posts/posts.service', () => ({
  PostsService: class MockPostsService {},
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

import { PostsController } from './posts.controller';
import { PostsService } from '@postmill-ai/nestjs-libraries/database/prisma/posts/posts.service';
import { AgentGraphService } from '@postmill-ai/nestjs-libraries/agent/agent.graph.service';
import { ShortLinkService } from '@postmill-ai/nestjs-libraries/short-linking/short.link.service';
import { PostDeletionService } from '@postmill-ai/nestjs-libraries/database/prisma/posts/post-deletion.service';
import { REQUIRE_PERMISSION_KEY } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';

describe('PostsController', () => {
  let controller: PostsController;
  let shortLinkService: ShortLinkService;
  let postsService: { getComments: ReturnType<typeof vi.fn> };
  let postDeletionService: PostDeletionService;

  beforeEach(() => {
    vi.clearAllMocks();
    shortLinkService = new (ShortLinkService as any)();
    postsService = { getComments: vi.fn() };
    postDeletionService = new (PostDeletionService as any)();
    controller = new PostsController(
      postsService as unknown as PostsService,
      {} as AgentGraphService,
      shortLinkService,
      postDeletionService,
    );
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
  });
});
