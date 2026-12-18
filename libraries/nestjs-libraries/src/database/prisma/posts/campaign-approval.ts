import type { Prisma, State } from '@prisma/client';

// Campaign draft approval state has no meaning once a post leaves its
// campaign. Every detach path clears these fields alongside campaignId so a
// detached draft cannot keep a stale pending/approved/rejected status.
export const DETACHED_CAMPAIGN_APPROVAL_RESET = {
  approvalStatus: null,
  approvedById: null,
  approvedAt: null,
  clientApprovedBy: null,
  clientApprovedAt: null,
  clientChangesRequestedBy: null,
  clientChangesRequestedAt: null,
  clientChangeNote: null,
} satisfies Prisma.PostUpdateManyMutationInput;

// Attaching a detached draft to a campaign starts a fresh review for the
// destination campaign. Any approval state from before the draft was detached
// is historical and must not satisfy the destination's approval gate.
export const ATTACHED_CAMPAIGN_APPROVAL_RESET = {
  ...DETACHED_CAMPAIGN_APPROVAL_RESET,
  approvalStatus: 'pending',
} satisfies Prisma.PostUpdateManyMutationInput;

/**
 * Approval-field reset for a campaign assignment write. Detaching clears the
 * whole approval state; attaching a detached draft (null -> campaign) returns
 * it to pending and clears its reviewer fields. Attaching a non-draft post and
 * saving the same campaign keep the current state.
 */
export function campaignAssignmentApprovalReset(
  previousCampaignId: string | null | undefined,
  nextCampaignId: string | null,
  state: State | null | undefined
): Prisma.PostUpdateManyMutationInput {
  if (nextCampaignId === null) {
    return DETACHED_CAMPAIGN_APPROVAL_RESET;
  }
  if (previousCampaignId === null && state === 'DRAFT') {
    return ATTACHED_CAMPAIGN_APPROVAL_RESET;
  }
  return {};
}
