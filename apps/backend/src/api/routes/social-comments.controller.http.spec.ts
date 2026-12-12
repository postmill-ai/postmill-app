import 'reflect-metadata';
import { Controller, INestApplication } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrgRbacGuard } from '@postmill-ai/backend/services/auth/rbac/org-rbac.guard';
import { SocialCommentsController } from './social-comments.controller';

const getSavedReplies = vi.fn();
const getEffectivePermissions = vi.fn();
const record = vi.fn();

@Controller('/posts')
class TestSocialCommentsController extends SocialCommentsController {
  constructor() {
    super({ getSavedReplies } as any);
  }
}

describe('Saved replies HTTP authorization', () => {
  let app: INestApplication;
  let baseUrl: string;

  beforeAll(async () => {
    const testingModule = await Test.createTestingModule({
      controllers: [TestSocialCommentsController],
      providers: [],
    }).compile();

    app = testingModule.createNestApplication();
    app.useGlobalGuards(
      new OrgRbacGuard(
        new Reflector(),
        { getEffectivePermissions } as any,
        { record } as any
      )
    );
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
    getSavedReplies.mockResolvedValue([{ id: 'reply-1', content: 'Saved reply' }]);
    record.mockResolvedValue(undefined);
  });

  afterAll(async () => app.close());

  it('rejects a custom role without comments:read', async () => {
    const response = await fetch(`${baseUrl}/posts/inbox/saved-replies`);

    expect(response.status).toBe(403);
    expect(getSavedReplies).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ resource: 'comments:read' })
    );
  });

  it('returns saved replies when the role has comments:read', async () => {
    getEffectivePermissions.mockResolvedValue({
      role: 'custom',
      permissions: ['comments:read'],
    });

    const response = await fetch(`${baseUrl}/posts/inbox/saved-replies`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      { id: 'reply-1', content: 'Saved reply' },
    ]);
    expect(getSavedReplies).toHaveBeenCalledWith('org-1', undefined);
  });
});
