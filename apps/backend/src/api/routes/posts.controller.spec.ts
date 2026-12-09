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

import { PostsController } from './posts.controller';
import { PostsService } from '@postmill-ai/nestjs-libraries/database/prisma/posts/posts.service';
import { PostPauseService } from '@postmill-ai/nestjs-libraries/database/prisma/posts/post-pause.service';
import { AgentGraphService } from '@postmill-ai/nestjs-libraries/agent/agent.graph.service';
import { ShortLinkService } from '@postmill-ai/nestjs-libraries/short-linking/short.link.service';

describe('PostsController', () => {
  let controller: PostsController;
  let shortLinkService: ShortLinkService;
  let postsService: {
    getComments: ReturnType<typeof vi.fn>;
    updatePostMetadata: ReturnType<typeof vi.fn>;
  };
  let postPauseService: any;

  beforeEach(() => {
    vi.clearAllMocks();
    shortLinkService = new (ShortLinkService as any)();
    postsService = { getComments: vi.fn(), updatePostMetadata: vi.fn() };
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
