import 'reflect-metadata';
import { describe, it, expect, vi } from 'vitest';
import { CHECK_POLICIES_KEY } from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import { REQUIRE_PERMISSION_KEY } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import {
  AuthorizationActions,
  Sections,
} from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';
import { ReplicateStudioController } from './replicate-studio.controller';

const ORG = { id: 'org-1' } as any;
const USER = { id: 'user-1' } as any;

function build() {
  const runner = {
    runAsync: vi.fn().mockResolvedValue({ jobId: 'job-1' }),
  };
  const controller = new ReplicateStudioController(
    runner as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
  return { controller, runner };
}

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

describe('ReplicateStudioController runAsync', () => {
  // KAN-1622: a caller-supplied versionId is a dispatch version, not a model
  // selector — forwarding it let any allowlisted modelId run a different
  // (billable) Replicate model while the estimate/spend row kept the cheap one.
  it.each(['video', 'audio'] as const)(
    'does not forward a client-supplied versionId to the runner (%s)',
    async (operation) => {
      const { controller, runner } = build();

      await controller.runAsync(
        {
          modelId: 'meta/musicgen',
          versionId: 'foreign-expensive-model-hash',
          input: { prompt: 'lofi' },
          folderId: null,
          operation,
        } as any,
        ORG,
        USER,
      );

      const params = runner.runAsync.mock.calls[0][2];
      expect(params).toEqual({
        modelId: 'meta/musicgen',
        input: { prompt: 'lofi' },
        folderId: null,
        operation,
      });
      expect(params).not.toHaveProperty('versionId');
    },
  );
});
