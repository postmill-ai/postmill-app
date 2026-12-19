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

// Attaching a detached draft (or moving one to another campaign) starts a fresh
// review for the destination campaign. Any approval state from the previous
// campaign is historical and must not satisfy the destination's approval gate.
export const ATTACHED_CAMPAIGN_APPROVAL_RESET = {
  ...DETACHED_CAMPAIGN_APPROVAL_RESET,
  approvalStatus: 'pending',
} satisfies Prisma.PostUpdateManyMutationInput;

/**
 * Approval-field reset for a campaign assignment change. Detaching clears the
 * whole approval state. Assigning a draft to a different campaign, including
 * attaching a detached draft, returns it to pending and clears its reviewer
 * fields so the destination campaign must review it. Moving a non-draft post
 * between two campaigns clears approval state to null instead: approval only
 * applies to drafts, and a published/queued/failed post must not become
 * displayable as pending approval. Attaching a detached non-draft post and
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
  if (state === 'DRAFT') {
    return previousCampaignId !== nextCampaignId
      ? ATTACHED_CAMPAIGN_APPROVAL_RESET
      : {};
  }
  if (previousCampaignId && previousCampaignId !== nextCampaignId) {
    return DETACHED_CAMPAIGN_APPROVAL_RESET;
  }
  return {};
}
