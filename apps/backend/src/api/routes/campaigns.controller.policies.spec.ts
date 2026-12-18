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

const managementRoutes: Array<[string, AuthorizationActions]> = [
  ['campaignsForItem', AuthorizationActions.Read],
  ['list', AuthorizationActions.Read],
  ['get', AuthorizationActions.Read],
  ['update', AuthorizationActions.Update],
  ['getEngagement', AuthorizationActions.Read],
  ['getDashboard', AuthorizationActions.Read],
  ['getAnalytics', AuthorizationActions.Read],
  ['getCampaignFiles', AuthorizationActions.Read],
  ['getReport', AuthorizationActions.Read],
  ['getDrafts', AuthorizationActions.Read],
  ['approveDraft', AuthorizationActions.Update],
  ['rejectDraft', AuthorizationActions.Update],
  ['enableShare', AuthorizationActions.Update],
  ['disableShare', AuthorizationActions.Update],
  ['delete', AuthorizationActions.Delete],
  ['listItems', AuthorizationActions.Read],
  ['tagItem', AuthorizationActions.Update],
  ['untagItem', AuthorizationActions.Update],
  ['listNotes', AuthorizationActions.Read],
  ['createNote', AuthorizationActions.Update],
  ['editNote', AuthorizationActions.Update],
  ['deleteNote', AuthorizationActions.Update],
  ['pinNote', AuthorizationActions.Update],
  ['resolveNote', AuthorizationActions.Update],
  ['reactNote', AuthorizationActions.Update],
];

describe('CampaignsController billing policies', () => {
  it('keeps campaign management on posts-per-month with its real action', () => {
    for (const [method, action] of managementRoutes) {
      expect(policiesOf(method), `${method} should carry a billing policy`).toEqual([
        [action, Sections.POSTS_PER_MONTH],
      ]);
    }
  });

  it('gates campaign creation and copy on the campaigns entitlement', () => {
    expect(policiesOf('create')).toEqual([
      [AuthorizationActions.Create, Sections.CAMPAIGNS],
    ]);
    expect(policiesOf('copy')).toEqual([
      [AuthorizationActions.Create, Sections.CAMPAIGNS],
    ]);
  });

  it('gates post creation and draft promotion on monthly post usage as create', () => {
    expect(policiesOf('createDraft')).toEqual([
      [AuthorizationActions.Create, Sections.POSTS_PER_MONTH],
    ]);
    expect(policiesOf('promoteDrafts')).toEqual([
      [AuthorizationActions.Create, Sections.POSTS_PER_MONTH],
    ]);
  });
});
