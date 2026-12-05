import { Injectable } from '@nestjs/common';
import { inngest } from './inngest.client';
import { PostActivity } from './activities/post.activity';
import { AnalyticsActivity } from './activities/analytics.activity';
import { CommentsActivity } from './activities/comments.activity';
import { EmailActivity } from './activities/email.activity';
import { IntegrationsActivity } from './activities/integrations.activity';
import { AutopostActivity } from './activities/autopost.activity';
import { MediaJobsActivity } from './activities/media-jobs.activity';
import { DesignExportActivity } from './activities/design-export.activity';
import { DigestActivity } from './activities/digest.activity';
import { CampaignActivity } from './activities/campaign.activity';
import { RetentionActivity } from './activities/retention.activity';
import { AgentDigestActivity } from './activities/agent-digest.activity';
import { CommsInboundService } from '@postmill-ai/nestjs-libraries/comms/comms-inbound.service';
import { PaymentsService } from '@postmill-ai/nestjs-libraries/payments/payments.service';
import { InngestRunService } from './inngest-run.service';
import { OrganizationService } from '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service';
import { OrgPortabilityService } from '@postmill-ai/nestjs-libraries/database/prisma/org-portability/org-portability.service';
import { OrgImportService } from '@postmill-ai/nestjs-libraries/database/prisma/org-portability/org-import.service';
import { TemplateStoreSubmissionService } from '@postmill-ai/nestjs-libraries/database/prisma/template-store/template-store-submission.service';
import { createFunctions } from '@postmill-ai/backend/inngest/functions';
import { InngestFunction } from 'inngest';

@Injectable()
export class InngestService {
  private readonly functions: InngestFunction.Any[];

  constructor(
    postActivity: PostActivity,
    analyticsActivity: AnalyticsActivity,
    commentsActivity: CommentsActivity,
    emailActivity: EmailActivity,
    integrationsActivity: IntegrationsActivity,
    autopostActivity: AutopostActivity,
    mediaJobsActivity: MediaJobsActivity,
    designExportActivity: DesignExportActivity,
    digestActivity: DigestActivity,
    campaignActivity: CampaignActivity,
    retentionActivity: RetentionActivity,
    agentDigestActivity: AgentDigestActivity,
    // Provided by the @Global() CommsModule.
    commsInboundService: CommsInboundService,
    // Provided by the @Global() PaymentsModule.
    paymentsService: PaymentsService,
    inngestRunService: InngestRunService,
    organizationService: OrganizationService,
    orgPortabilityService: OrgPortabilityService,
    orgImportService: OrgImportService,
    templateStoreSubmissionService: TemplateStoreSubmissionService,
  ) {
    // Built in the constructor (not onModuleInit) so consumers that read
    // getFunctions() in their own constructor — e.g. InngestController, which
    // depends on this service and is therefore instantiated after it — see the
    // populated list. Nest runs every constructor before any onModuleInit hook.
    this.functions = createFunctions({
      postActivity,
      analyticsActivity,
      commentsActivity,
      emailActivity,
      integrationsActivity,
      autopostActivity,
      mediaJobsActivity,
      designExportActivity,
      digestActivity,
      campaignActivity,
      retentionActivity,
      agentDigestActivity,
      commsInboundService,
      paymentsService,
      inngestRunService,
      organizationService,
      orgPortabilityService,
      orgImportService,
      templateStoreSubmissionService,
    });
  }

  getFunctions(): InngestFunction.Any[] {
    return this.functions;
  }

  getClient() {
    return inngest;
  }
}
