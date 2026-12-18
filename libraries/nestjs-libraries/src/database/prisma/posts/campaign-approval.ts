import type { Prisma } from '@prisma/client';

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

// Moving a post between two campaigns invalidates the old campaign's review:
// the destination's reviewers have not approved it yet, so every internal and
// client reviewer field is cleared and the draft returns to pending review.
export const MOVED_CAMPAIGN_APPROVAL_RESET = {
  ...DETACHED_CAMPAIGN_APPROVAL_RESET,
  approvalStatus: 'pending',
} satisfies Prisma.PostUpdateManyMutationInput;

/**
 * Approval-field reset for a campaign assignment change. Detaching clears the
 * whole approval state; moving from one campaign to a different one returns
 * the draft to pending and clears its reviewer fields. Attaching a detached
 * post (null -> campaign) and saving the same campaign keep the current state.
 */
export function campaignChangeApprovalReset(
  previousCampaignId: string | null | undefined,
  nextCampaignId: string | null
): Prisma.PostUpdateManyMutationInput {
  if (nextCampaignId === null) {
    return DETACHED_CAMPAIGN_APPROVAL_RESET;
  }
  if (previousCampaignId && previousCampaignId !== nextCampaignId) {
    return MOVED_CAMPAIGN_APPROVAL_RESET;
  }
  return {};
}
