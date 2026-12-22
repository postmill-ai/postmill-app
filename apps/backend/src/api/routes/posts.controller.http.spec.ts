import 'reflect-metadata';
import { Controller, INestApplication } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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
  ShortLinkService: class MockShortLinkService {},
}));
vi.mock('@postmill-ai/nestjs-libraries/database/prisma/posts/post-deletion.service', () => ({
  PostDeletionService: class MockPostDeletionService {},
}));

import { OrgRbacGuard } from '@postmill-ai/backend/services/auth/rbac/org-rbac.guard';
import { PostsController } from './posts.controller';

const getComments = vi.fn();
const getEffectivePermissions = vi.fn();
const record = vi.fn();
const postId = 'cmpz4vjqd0000ol7p9t6ofk10';

@Controller('/posts')
class TestPostsController extends PostsController {
  constructor() {
    super(
      { getComments } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );
  }
}

describe('Internal post comments HTTP authorization', () => {
  let app: INestApplication;
  let baseUrl: string;

  beforeAll(async () => {
    const testingModule = await Test.createTestingModule({
      controllers: [TestPostsController],
      providers: [],
    })
      .overrideGuard(OrgRbacGuard)
      .useValue(
        new OrgRbacGuard(
          new Reflector(),
          { getEffectivePermissions } as any,
          { record } as any
        )
      )
      .compile();

    app = testingModule.createNestApplication();
    app.use((req, _res, next) => {
      req.authSource = 'cookie';
      req.org = { id: 'org-1' };
      req.user = { id: 'user-1' };
      next();
    });
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address();
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    getEffectivePermissions.mockResolvedValue({
      role: 'custom',
      permissions: ['posts:read'],
    });
    getComments.mockResolvedValue([{ id: 'comment-1', content: 'Internal note' }]);
    record.mockResolvedValue(undefined);
  });

  afterAll(async () => app.close());

  it('rejects a custom role without comments:read', async () => {
    const response = await fetch(`${baseUrl}/posts/${postId}/comments`);

    expect(response.status).toBe(403);
    expect(getComments).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ resource: 'comments:read' })
    );
  });

  it('returns internal comments when the role has comments:read', async () => {
    getEffectivePermissions.mockResolvedValue({
      role: 'custom',
      permissions: ['comments:read'],
    });

    const response = await fetch(`${baseUrl}/posts/${postId}/comments`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      comments: [{ id: 'comment-1', content: 'Internal note' }],
    });
    expect(getComments).toHaveBeenCalledWith('org-1', postId);
  });
});
