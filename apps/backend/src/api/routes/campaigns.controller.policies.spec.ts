import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { CampaignsController } from './campaigns.controller';
import { CHECK_POLICIES_KEY } from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import {
  AuthorizationActions,
  Sections,
} from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';

const policiesOf = (method: string) =>
  Reflect.getMetadata(CHECK_POLICIES_KEY, CampaignsController.prototype[method]);

const managementRoutes = [
  'campaignsForItem',
  'list',
  'get',
  'update',
  'getEngagement',
  'getDashboard',
  'getAnalytics',
  'getCampaignFiles',
  'getReport',
  'copy',
  'getDrafts',
  'createDraft',
  'approveDraft',
  'rejectDraft',
  'enableShare',
  'disableShare',
  'delete',
  'listItems',
  'tagItem',
  'untagItem',
  'listNotes',
  'createNote',
  'editNote',
  'deleteNote',
  'pinNote',
  'resolveNote',
  'reactNote',
];

describe('CampaignsController billing policies', () => {
  it('gates campaign management on the campaigns entitlement, not post usage', () => {
    for (const method of managementRoutes) {
      const policies = policiesOf(method);
      expect(policies, `${method} should carry a billing policy`).toBeTruthy();
      expect(
        policies.map(([, section]: [AuthorizationActions, Sections]) => section),
        `${method} should only use the CAMPAIGNS entitlement`
      ).toEqual(policies.map(() => Sections.CAMPAIGNS));
    }
  });

  it('keeps creation on the campaigns entitlement', () => {
    expect(policiesOf('create')).toEqual([
      [AuthorizationActions.Create, Sections.CAMPAIGNS],
    ]);
  });

  it('gates only draft promotion on monthly post usage', () => {
    expect(policiesOf('promoteDrafts')).toEqual([
      [AuthorizationActions.Update, Sections.CAMPAIGNS],
      [AuthorizationActions.Create, Sections.POSTS_PER_MONTH],
    ]);
  });
});
