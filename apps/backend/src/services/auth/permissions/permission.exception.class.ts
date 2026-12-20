import { HttpException, HttpStatus } from '@nestjs/common';

export enum Sections {
  CHANNEL = 'channel',
  POSTS_PER_MONTH = 'posts_per_month',
  TEAM_MEMBERS = 'team_members',
  BRANDS = 'brands',
  CAMPAIGNS = 'campaigns',
  API = 'api',
  MCP = 'mcp',
  COMPETITORS = 'competitors',
  ADMIN = 'admin',
  WEBHOOKS = 'webhooks',
  MEDIA = 'media',
  VIDEO_EXPORTS = 'video_exports',
  STORAGE = 'storage',
  BYO_STORAGE = 'byo_storage',
}

export enum AuthorizationActions {
  Create = 'create',
  Read = 'read',
  Update = 'update',
  Delete = 'delete',
}

/**
 * Human-readable plan-limit reason per billing section.
 *
 * The map is exhaustive (`Record<Sections, string>`) so a new section cannot
 * ship without a sentence: the payment dialog renders this text verbatim, and
 * an unmapped section used to emit `message: undefined` — the frontend then
 * interpolated the literal string "undefined" and callers fell back to their
 * translated generic warning instead of the real reason.
 */
const SECTION_MESSAGES: Record<Sections, string> = {
  [Sections.POSTS_PER_MONTH]:
    'You have reached the maximum number of posts for your subscription. Please upgrade your subscription to add more posts.',
  [Sections.CHANNEL]:
    'You have reached the maximum number of channels for your subscription. Please upgrade your subscription to add more channels.',
  [Sections.WEBHOOKS]:
    'You have reached the maximum number of webhooks for your subscription. Please upgrade your subscription to add more webhooks.',
  [Sections.TEAM_MEMBERS]:
    'Your plan does not support additional team members. Please upgrade your subscription to invite more people.',
  [Sections.BRANDS]:
    'Your plan does not support brand kits. Please upgrade your subscription to create brand kits.',
  [Sections.CAMPAIGNS]:
    'Campaigns are not included in your plan. Please upgrade your subscription to use campaigns.',
  [Sections.API]:
    'The developer API is not included in your plan. Please upgrade your subscription to enable API access.',
  [Sections.MCP]:
    'AI-assistant access is not included in your plan. Please upgrade your subscription to use the AI assistant.',
  [Sections.COMPETITORS]:
    'You have reached the maximum number of competitor tracking accounts for your subscription. Please upgrade your subscription to track more accounts.',
  [Sections.VIDEO_EXPORTS]:
    'You have reached the maximum number of video exports for this billing cycle. Buy an add-on or upgrade your subscription to export more videos.',
  [Sections.STORAGE]:
    'You have reached the hosted storage limit for your subscription. Buy a storage add-on, or upgrade your plan.',
  [Sections.BYO_STORAGE]:
    'Connecting your own storage provider is not included in your plan. Please upgrade your subscription to use external storage.',
  // ADMIN is a billing policy too (PoliciesGuard 402s a member who cannot read
  // it), even though no route decorates it today.
  [Sections.ADMIN]:
    'Only an organization administrator can perform this action.',
  // Media management is not a billed dimension today, but the section exists
  // and must never surface an empty reason.
  [Sections.MEDIA]:
    'Media tools are not included in your plan. Please upgrade your subscription to use media tools.',
};

const DEFAULT_SUBSCRIPTION_MESSAGE =
  'Your plan does not include this action. Please upgrade your subscription to continue.';

export const getSubscriptionMessage = (error: {
  section: Sections;
}): string => SECTION_MESSAGES[error.section] || DEFAULT_SUBSCRIPTION_MESSAGE;

export class SubscriptionException extends HttpException {
  constructor(context: { section: Sections; action: AuthorizationActions }) {
    // Carry the reason on the exception itself, not only in the HTTP filter:
    // every consumer (the filter, tests, any future non-HTTP caller) then has
    // a message to show. The filter still prefers it over the section map.
    super(
      { ...context, message: getSubscriptionMessage(context) },
      HttpStatus.PAYMENT_REQUIRED
    );
  }
}
