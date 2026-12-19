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
 * Approval-field reset for a campaign assignment write. Detaching clears the
 * whole approval state; assigning a draft to a different campaign (including
 * from detached) returns it to pending and clears its reviewer fields. Saving
 * the same campaign and moving/attaching a non-draft post keep the current
 * state.
 */
export function campaignAssignmentApprovalReset(
  previousCampaignId: string | null | undefined,
  nextCampaignId: string | null,
  state: State | null | undefined
): Prisma.PostUpdateManyMutationInput {
  if (nextCampaignId === null) {
    return DETACHED_CAMPAIGN_APPROVAL_RESET;
  }
  if (state === 'DRAFT' && previousCampaignId !== nextCampaignId) {
    return ATTACHED_CAMPAIGN_APPROVAL_RESET;
  }
  return {};
}
