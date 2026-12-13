import { describe, it, expect } from 'vitest';
import 'reflect-metadata';

import { CHECK_POLICIES_KEY } from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import {
  AuthorizationActions,
  Sections,
} from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';
import { ReplicateStudioController } from './replicate-studio.controller';

// Every Replicate run persists its artifact, so the hosted storage meter is
// part of the billing gate. Without it a full org's paid prediction runs before
// the later save-url import refuses the write (KAN-1698).
describe('ReplicateStudioController — paid run storage gate', () => {
  it.each(['runSync', 'runAsync'] as const)(
    '%s checks hosted storage before the paid provider call',
    (method) => {
      const policies = Reflect.getMetadata(
        CHECK_POLICIES_KEY,
        ReplicateStudioController.prototype[method]
      );

      expect(policies).toEqual([
        [AuthorizationActions.Create, Sections.STORAGE],
        [AuthorizationActions.Create, Sections.MEDIA],
      ]);
    }
  );
});
