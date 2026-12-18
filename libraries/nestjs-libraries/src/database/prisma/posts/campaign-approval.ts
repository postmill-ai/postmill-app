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

// Moving a draft between two campaigns invalidates the old campaign's review:
// the destination's reviewers have not approved it yet, so every internal and
// client reviewer field is cleared and the draft returns to pending review.
export const MOVED_CAMPAIGN_APPROVAL_RESET = {
  ...DETACHED_CAMPAIGN_APPROVAL_RESET,
  approvalStatus: 'pending',
} satisfies Prisma.PostUpdateManyMutationInput;

/**
 * Approval-field reset for a campaign assignment change. Detaching clears the
 * whole approval state; moving a draft from one campaign to a different one
 * returns it to pending and clears its reviewer fields. Moving a non-draft
 * post clears approval state to null instead: approval only applies to drafts,
 * and a published/queued/failed post must not become displayable as pending
 * approval. Attaching a detached post (null -> campaign) and saving the same
 * campaign keep the current state.
 */
export function campaignChangeApprovalReset(
  previousCampaignId: string | null | undefined,
  nextCampaignId: string | null,
  state: State | null | undefined
): Prisma.PostUpdateManyMutationInput {
  if (nextCampaignId === null) {
    return DETACHED_CAMPAIGN_APPROVAL_RESET;
  }
  if (previousCampaignId && previousCampaignId !== nextCampaignId) {
    return state === 'DRAFT'
      ? MOVED_CAMPAIGN_APPROVAL_RESET
      : DETACHED_CAMPAIGN_APPROVAL_RESET;
  }
  return {};
}
