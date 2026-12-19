import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { REQUIRE_PERMISSION_KEY } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { PublicIntegrationsController } from './public.integrations.controller';

const expectedPermissions = {
  uploadSimple: { resource: 'media', action: 'create' },
  uploadsFromUrl: { resource: 'media', action: 'create' },
  createPost: { resource: 'posts', action: 'create' },
  deletePost: { resource: 'posts', action: 'delete' },
  deletePostByGroup: { resource: 'posts', action: 'delete' },
  generateVideo: { resource: 'media', action: 'create' },
  videoFunction: { resource: 'media', action: 'create' },
  deleteChannel: { resource: 'channels', action: 'delete' },
  changePostStatus: { resource: 'posts', action: 'update' },
  updateReleaseId: { resource: 'posts', action: 'update' },
  triggerIntegrationTool: { resource: 'channels', action: 'update' },
} as const;

describe('PublicIntegrationsController RBAC', () => {
  it.each(Object.entries(expectedPermissions))(
    '%s requires the granting user\'s current permission',
    (method, expected) => {
      expect(
        Reflect.getMetadata(
          REQUIRE_PERMISSION_KEY,
          PublicIntegrationsController.prototype[
            method as keyof PublicIntegrationsController
          ],
        ),
      ).toEqual(expected);
    },
  );
});
