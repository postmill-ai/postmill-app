import { describe, expect, it } from 'vitest';
import {
  ATTACHED_CAMPAIGN_APPROVAL_RESET,
  campaignAssignmentApprovalReset,
  DETACHED_CAMPAIGN_APPROVAL_RESET,
} from './campaign-approval';

describe('campaignAssignmentApprovalReset', () => {
  it('clears approval state when detaching to no campaign', () => {
    expect(campaignAssignmentApprovalReset('campaign-1', null, 'DRAFT')).toEqual(
      DETACHED_CAMPAIGN_APPROVAL_RESET
    );
    expect(campaignAssignmentApprovalReset(null, null, 'QUEUE')).toEqual(
      DETACHED_CAMPAIGN_APPROVAL_RESET
    );
  });

  it('returns a draft attached to a campaign for fresh review', () => {
    expect(campaignAssignmentApprovalReset(null, 'campaign-1', 'DRAFT')).toEqual(
      ATTACHED_CAMPAIGN_APPROVAL_RESET
    );
  });

  it('returns a draft moved between campaigns for fresh review', () => {
    expect(
      campaignAssignmentApprovalReset('campaign-1', 'campaign-2', 'DRAFT')
    ).toEqual(ATTACHED_CAMPAIGN_APPROVAL_RESET);
  });

  it('keeps approval state when saving the same campaign', () => {
    expect(
      campaignAssignmentApprovalReset('campaign-1', 'campaign-1', 'DRAFT')
    ).toEqual({});
  });

  it('keeps state when attaching a detached non-draft post', () => {
    expect(campaignAssignmentApprovalReset(null, 'campaign-1', 'QUEUE')).toEqual(
      {}
    );
  });

  it('clears approval state without setting pending when moving a non-draft post', () => {
    expect(
      campaignAssignmentApprovalReset('campaign-1', 'campaign-2', 'PUBLISHED')
    ).toEqual(DETACHED_CAMPAIGN_APPROVAL_RESET);
    expect(
      campaignAssignmentApprovalReset('campaign-1', 'campaign-2', 'QUEUE')
    ).toEqual(DETACHED_CAMPAIGN_APPROVAL_RESET);
    expect(
      campaignAssignmentApprovalReset('campaign-1', 'campaign-2', 'ERROR')
    ).toEqual(DETACHED_CAMPAIGN_APPROVAL_RESET);
  });
});
