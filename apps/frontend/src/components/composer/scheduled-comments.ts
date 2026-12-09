import { SCHEDULED_COMMENT_PROVIDERS } from '@postmill-ai/provider-kernel/domains/social-capabilities';
import type { Integrations } from '@postmill-ai/frontend/components/launches/calendar.context';

const PLATFORM_LABELS: Record<string, string> = {
  devto: 'Dev.to',
  dribbble: 'Dribbble',
  gmb: 'Google My Business',
  hashnode: 'Hashnode',
  line: 'LINE',
  listmonk: 'ListMonk',
  matrix: 'Matrix',
  medium: 'Medium',
  mewe: 'MeWe',
  odysee: 'Odysee',
  pinterest: 'Pinterest',
  tiktok: 'TikTok',
  tumblr: 'Tumblr',
  wordpress: 'WordPress',
  youtube: 'YouTube',
};

export const getUnsupportedScheduledCommentPlatforms = (
  integrations: Pick<Integrations, 'identifier'>[],
) =>
  Array.from(
    new Set(
      integrations
        .filter(
          (integration) =>
            !SCHEDULED_COMMENT_PROVIDERS.has(integration.identifier),
        )
        .map(
          (integration) =>
            PLATFORM_LABELS[integration.identifier] || integration.identifier,
        ),
    ),
  );
