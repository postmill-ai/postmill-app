import { billingEnabled } from '@postmill-ai/helpers/billing/payments.env';
import { pricing } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/pricing';
import { isSubscriptionLive } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.liveness';
import { SubscriptionService } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.service';

/**
 * The fixed user-facing message when an organization's plan does not include
 * the paid AI-assistant entitlement. Shared by MCP (`402` reason) and the
 * chat-app agent (in-chat reply / refused confirmation).
 */
export const ASSISTANT_NOT_INCLUDED_REPLY =
  'AI-assistant access is not included in this plan. Please upgrade.';

/**
 * Checks the paid AI-assistant entitlement (`plan.mcp`) shared by web chat,
 * MCP, the chat-app (comms) agent, and the weekly agent digest.
 *
 * When billing is off (self-hosted / no payment provider configured) every org
 * is allowed. When billing is on, a missing or non-live subscription (soft-
 * deleted, lapsed dunning grace, or more than 24h past `cancelAt`) counts as
 * STARTER, which does not include the assistant.
 */
export async function checkAssistantAccess(
  subscriptionService: SubscriptionService,
  organizationId: string
): Promise<{ allowed: boolean; reason?: string }> {
  if (!billingEnabled()) {
    return { allowed: true };
  }
  const subscription =
    await subscriptionService.getSubscriptionByOrganizationId(organizationId);
  // Reached only when a payment provider IS configured (self-host returned
  // above), so a subscription-less hosted org must fail closed to STARTER
  // (mcp:false) — mirrors permissions.service.ts and users.controller.ts. Do NOT
  // fall back to SELF_HOST_PLAN here or every subscription-less hosted org would
  // get free AGENCY-tier assistant access.
  const effective = isSubscriptionLive(subscription) ? subscription : null;
  const tier = effective?.subscriptionTier || 'STARTER';
  const plan = pricing[tier];
  if (!plan) {
    return { allowed: false, reason: 'Unknown subscription tier' };
  }
  if (!plan.mcp) {
    return {
      allowed: false,
      reason: ASSISTANT_NOT_INCLUDED_REPLY,
    };
  }
  return { allowed: true };
}
