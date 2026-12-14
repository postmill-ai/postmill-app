import 'reflect-metadata';
import { describe, it, expect } from 'vitest';
import { CHECK_POLICIES_KEY } from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import { REQUIRE_PERMISSION_KEY } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import {
  AuthorizationActions,
  Sections,
} from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';
import { ReplicateStudioController } from './replicate-studio.controller';

describe('ReplicateStudioController merge billing gate', () => {
  it('admits clip merges under MEDIA and VIDEO_EXPORTS create policies', () => {
    expect(
      Reflect.getMetadata(
        CHECK_POLICIES_KEY,
        ReplicateStudioController.prototype.merge,
      ),
    ).toEqual([
      [AuthorizationActions.Create, Sections.MEDIA],
      [AuthorizationActions.Create, Sections.VIDEO_EXPORTS],
    ]);
    expect(
      Reflect.getMetadata(
        REQUIRE_PERMISSION_KEY,
        ReplicateStudioController.prototype.merge,
      ),
    ).toEqual({ resource: 'media', action: 'create' });
  });
});
