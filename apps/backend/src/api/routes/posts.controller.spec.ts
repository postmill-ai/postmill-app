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

import { PostsController } from './posts.controller';
import { PostsService } from '@postmill-ai/nestjs-libraries/database/prisma/posts/posts.service';
import { AgentGraphService } from '@postmill-ai/nestjs-libraries/agent/agent.graph.service';
import { ShortLinkService } from '@postmill-ai/nestjs-libraries/short-linking/short.link.service';

describe('PostsController', () => {
  let controller: PostsController;
  let shortLinkService: ShortLinkService;
  let postsService: {
    changeGroupDate: ReturnType<typeof vi.fn>;
    getComments: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    shortLinkService = new (ShortLinkService as any)();
    postsService = { changeGroupDate: vi.fn(), getComments: vi.fn() };
    controller = new PostsController(
      postsService as unknown as PostsService,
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
});
