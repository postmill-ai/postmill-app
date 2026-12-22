import { PostActivity } from '@postmill-ai/nestjs-libraries/inngest/activities/post.activity';
import { AnalyticsActivity } from '@postmill-ai/nestjs-libraries/inngest/activities/analytics.activity';
import { CommentsActivity } from '@postmill-ai/nestjs-libraries/inngest/activities/comments.activity';
import { EmailActivity } from '@postmill-ai/nestjs-libraries/inngest/activities/email.activity';
import { IntegrationsActivity } from '@postmill-ai/nestjs-libraries/inngest/activities/integrations.activity';
import { AutopostActivity } from '@postmill-ai/nestjs-libraries/inngest/activities/autopost.activity';
import { MediaJobsActivity } from '@postmill-ai/nestjs-libraries/inngest/activities/media-jobs.activity';
import { DesignExportActivity } from '@postmill-ai/nestjs-libraries/inngest/activities/design-export.activity';
import { DigestActivity } from '@postmill-ai/nestjs-libraries/inngest/activities/digest.activity';
import { CampaignActivity } from '@postmill-ai/nestjs-libraries/inngest/activities/campaign.activity';
import { RetentionActivity } from '@postmill-ai/nestjs-libraries/inngest/activities/retention.activity';
import { AgentDigestActivity } from '@postmill-ai/nestjs-libraries/inngest/activities/agent-digest.activity';
import { CommsInboundService } from '@postmill-ai/nestjs-libraries/comms/comms-inbound.service';
import { PaymentsService } from '@postmill-ai/nestjs-libraries/payments/payments.service';
import { InngestRunService } from '@postmill-ai/nestjs-libraries/inngest/inngest-run.service';
import { OrganizationService } from '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service';
import { OrgPortabilityService } from '@postmill-ai/nestjs-libraries/database/prisma/org-portability/org-portability.service';
import { OrgImportService } from '@postmill-ai/nestjs-libraries/database/prisma/org-portability/org-import.service';
import { createOrgPortabilityImport } from './org-portability-import';
import { createTemplateStoreSubmission } from './template-store-submission';
import { TemplateStoreSubmissionService } from '@postmill-ai/nestjs-libraries/database/prisma/template-store/template-store-submission.service';
import {
  createOrgPortabilityExpiry,
  createOrgPortabilityExport,
} from './org-portability-export';
import { InngestFunction } from 'inngest';
import {
  createAnalyticsCollection,
  createAnalyticsSyncOrg,
  createAnalyticsSyncIntegration,
} from './analytics-collection';
import { createCommentsCollection, createCommentsSyncOrg } from './comments-collection';
import { createMissingPostFinder } from './missing-post-finder';
import { createMediaJobsPoll } from './media-jobs-poll';
import { createMediaJobsPollJob } from './media-jobs-poll-job';
import { createMediaRender } from './media-render';
import { createVideoThumbnail } from './video-thumbnail';
import { createDesignExport } from './design-export';
import { createSendEmail } from './send-email';
import {
  createDigestEmailDaily,
  createDigestSendOne,
} from './digest-email-daily';
import { createDigestEmailWeekly } from './digest-email-weekly';
import { createAgentDigest, createAgentDigestOrg } from './agent-digest';
import { createCampaignTagPurge } from './campaign-tag-purge';
import { createRetentionPurge } from './retention-purge';
import { createMediaQueueArtifactPurge } from './media-queue-artifact-purge';
import { createPaymentsExpiry } from './payments-expiry';
import { createPaymentsReminders } from './payments-reminders';
import { createAutopostProcess } from './autopost-process';
import { createRefreshToken } from './refresh-token';
import { createStreakTracker } from './streak-tracker';
import { createAnalyticsBackfill } from './analytics-backfill';
import { createPostImportPublished } from './post-import-published';
import { createPostPublishFunctions } from './post-publish';
import { createCommsInbound } from './comms-inbound';
import {
  createCommsMatrixSync,
  createCommsMatrixSyncOne,
} from './comms-matrix-sync';

export interface InngestActivities {
  postActivity: PostActivity;
  analyticsActivity: AnalyticsActivity;
  commentsActivity: CommentsActivity;
  emailActivity: EmailActivity;
  integrationsActivity: IntegrationsActivity;
  autopostActivity: AutopostActivity;
  mediaJobsActivity: MediaJobsActivity;
  designExportActivity: DesignExportActivity;
  digestActivity: DigestActivity;
  campaignActivity: CampaignActivity;
  retentionActivity: RetentionActivity;
  agentDigestActivity: AgentDigestActivity;
  commsInboundService: CommsInboundService;
  paymentsService: PaymentsService;
  inngestRunService: InngestRunService;
  organizationService: OrganizationService;
  orgPortabilityService: OrgPortabilityService;
  orgImportService: OrgImportService;
  templateStoreSubmissionService: TemplateStoreSubmissionService;
}

export const createFunctions = (activities: InngestActivities): InngestFunction.Any[] => [
  createAnalyticsCollection(activities.analyticsActivity, activities.inngestRunService),
  createAnalyticsSyncOrg(activities.analyticsActivity),
  createAnalyticsSyncIntegration(activities.analyticsActivity),
  createCommentsCollection(activities.commentsActivity, activities.inngestRunService),
  createCommentsSyncOrg(activities.commentsActivity),
  createMissingPostFinder(activities.postActivity, activities.inngestRunService),
  createMediaJobsPoll(activities.mediaJobsActivity, activities.inngestRunService),
  createMediaJobsPollJob(activities.mediaJobsActivity),
  createMediaRender(activities.mediaJobsActivity),
  createVideoThumbnail(activities.mediaJobsActivity),
  createDesignExport(activities.designExportActivity),
  createOrgPortabilityExport(activities.orgPortabilityService),
  createOrgPortabilityImport(activities.orgImportService),
  createTemplateStoreSubmission(activities.templateStoreSubmissionService),
  createOrgPortabilityExpiry(activities.orgPortabilityService),
  createSendEmail(activities.emailActivity),
  createDigestEmailDaily(activities.digestActivity),
  createDigestEmailWeekly(activities.digestActivity),
  createDigestSendOne(activities.digestActivity),
  createAgentDigest(activities.agentDigestActivity, activities.organizationService),
  createAgentDigestOrg(activities.agentDigestActivity),
  createCampaignTagPurge(activities.campaignActivity, activities.inngestRunService),
  createRetentionPurge(activities.retentionActivity, activities.inngestRunService),
  createMediaQueueArtifactPurge(activities.retentionActivity, activities.inngestRunService),
  createPaymentsExpiry(activities.paymentsService, activities.inngestRunService),
  createPaymentsReminders(activities.paymentsService, activities.inngestRunService),
  createAutopostProcess(activities.autopostActivity),
  createRefreshToken(activities.integrationsActivity),
  createStreakTracker(activities.emailActivity, activities.postActivity),
  createAnalyticsBackfill(activities.analyticsActivity),
  createPostImportPublished(activities.postActivity),
  createCommsInbound(activities.commsInboundService),
  createCommsMatrixSync(activities.commsInboundService),
  createCommsMatrixSyncOne(activities.commsInboundService),
  ...createPostPublishFunctions(activities.postActivity),
];
