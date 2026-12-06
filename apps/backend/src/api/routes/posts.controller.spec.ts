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
  let postsService: { findFreeDateTime: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.clearAllMocks();
    shortLinkService = new (ShortLinkService as any)();
    postsService = { findFreeDateTime: vi.fn().mockResolvedValue('2026-06-01T01:20:00') };
    controller = new PostsController(
      postsService as unknown as PostsService,
      {} as AgentGraphService,
      shortLinkService,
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
});
