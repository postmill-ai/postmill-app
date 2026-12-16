import { inngest } from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { CampaignActivity } from '@postmill-ai/nestjs-libraries/inngest/activities/campaign.activity';
import { InngestRunService } from '@postmill-ai/nestjs-libraries/inngest/inngest-run.service';
import { getRetentionDays } from '@postmill-ai/nestjs-libraries/analytics/analytics-aggregation';
import { trackRun } from './track-run';

export function getPurgeDays(): number {
  return getRetentionDays('CAMPAIGN_PURGE_DAYS', 30);
}

export const createCampaignTagPurge = (
  campaignActivity: CampaignActivity,
  runRepo: InngestRunService
) =>
  inngest.createFunction(
    { id: 'campaign-tag-purge', triggers: [{ cron: 'TZ=UTC 0 3 * * *' }] },
    async ({ step }) =>
      trackRun(step, runRepo, 'campaign-tag-purge', async () => {
        const days = getPurgeDays();
        const result = await step.run('purge-expired-campaign-tags', () =>
          campaignActivity.purgeExpiredItems(days)
        );
        return { ...result, days };
      })
  );
