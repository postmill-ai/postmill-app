import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  Logger,
  Param,
  Post,
  Put,
  Query,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';

import { IntegrationManager } from '@postmill-ai/nestjs-libraries/integrations/integration.manager';
import { IntegrationService } from '@postmill-ai/nestjs-libraries/database/prisma/integrations/integration.service';
import { GetOrgFromRequest } from '@postmill-ai/nestjs-libraries/user/org.from.request';
import { isAllowedReturnUrl } from '@postmill-ai/nestjs-libraries/security/return-url.validator';
import {
  getOrgCredential,
  InvalidExternalUrlError,
} from '@postmill-ai/provider-kernel';
import { Organization, User, Integration } from '@prisma/client';
import { IntegrationFunctionDto } from '@postmill-ai/nestjs-libraries/dtos/integrations/integration.function.dto';
import { CheckPolicies } from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import { pricing } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/pricing';
import { mergeEffectiveLimits } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/effective.limits';
import { isSubscriptionLive } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.liveness';
import { SubscriptionService } from '@postmill-ai/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import { ApiQuery, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { GetUserFromRequest } from '@postmill-ai/nestjs-libraries/user/user.from.request';
import { PostsService } from '@postmill-ai/nestjs-libraries/database/prisma/posts/posts.service';
import { SocialCommentsService } from '@postmill-ai/nestjs-libraries/database/prisma/social-comments/social.comments.service';
import { CampaignsService } from '@postmill-ai/nestjs-libraries/database/prisma/campaigns/campaigns.service';
import { ConnectProviderDto } from '@postmill-ai/nestjs-libraries/dtos/integrations/connect-provider.dto';
import { PrepareChannelCredentialsDto } from '@postmill-ai/nestjs-libraries/dtos/integrations/prepare-channel-credentials.dto';
import { IntegrationTimeDto } from '@postmill-ai/nestjs-libraries/dtos/integrations/integration.time.dto';
import { PlugDto } from '@postmill-ai/nestjs-libraries/dtos/plugs/plug.dto';

import { UpdateProviderSettingsDto } from '@postmill-ai/nestjs-libraries/dtos/integrations/update-provider-settings.dto';
import { ChannelIdBodyDto } from '@postmill-ai/nestjs-libraries/dtos/integrations/channel-id-body.dto';
import { PlugActivationDto } from '@postmill-ai/nestjs-libraries/dtos/integrations/plug-activation.dto';
import { TelegramUpdatesQueryDto } from '@postmill-ai/nestjs-libraries/dtos/integrations/telegram-updates-query.dto';
import { SetNicknameDto } from '@postmill-ai/nestjs-libraries/dtos/integrations/set-nickname.dto';
import { ParseCuidPipe } from '@postmill-ai/nestjs-libraries/pipes/parse-cuid.pipe';
import { MoltbookRegisterDto } from '@postmill-ai/nestjs-libraries/dtos/integrations/moltbook-register.dto';
import { MoltbookStatusDto } from '@postmill-ai/nestjs-libraries/dtos/integrations/moltbook-status.dto';


import { isTelegramWebhookConflict, TelegramProvider } from '@postmill-ai/provider-telegram';
import { MoltbookProvider } from '@postmill-ai/provider-moltbook';
import { setCredentials } from '@postmill-ai/nestjs-libraries/integrations/credentials';
import {
  AuthorizationActions,
  Sections,
} from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';

import { RefreshIntegrationService } from '@postmill-ai/nestjs-libraries/integrations/refresh.integration.service';
import { RequirePermission } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';
import { ChannelOAuthGuard } from '@postmill-ai/backend/services/auth/rbac/channel-oauth.guard';
import { ChannelEgressService } from '@postmill-ai/nestjs-libraries/vpn/channel-egress.service';

const singleQueryString = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

@ApiTags('Integrations')
@Controller('/integrations')
export class IntegrationsController {
  private readonly _logger = new Logger(IntegrationsController.name);

  constructor(
    private _integrationManager: IntegrationManager,
    private _integrationService: IntegrationService,
    private _postService: PostsService,
    private _campaignsService: CampaignsService,
    private _subscriptionService: SubscriptionService,
    private _socialCommentsService: SocialCommentsService,
    private _channelEgressService?: ChannelEgressService
  ) {}

  private _runWithChannelEgress<T>(
    integration: Integration,
    operation: () => Promise<T> | T
  ) {
    return this._channelEgressService
      ? this._channelEgressService.run(integration, operation)
      : operation();
  }

  @Get('/')
  // The composer's "New Channel" dialog source. Authenticated so the org's own
  // (BYO) provider configs are merged with the platform-global enabled set —
  // the pre-move no-auth variant served only the global scope.
  getIntegrations(@GetOrgFromRequest() org: Organization) {
    return this._integrationManager.getAllIntegrations(org.id);
  }

  @Post('/provider/:id/connect')
  @RequirePermission('channels', 'create')
  @CheckPolicies([AuthorizationActions.Create, Sections.CHANNEL])
  // The frontend spreads the OAuth-callback query params (provider-specific —
  // `code`, `refresh`, `device_id`, …) into this body alongside the validated
  // page-selection fields. Strip (don't reject) those extras so the global
  // `forbidNonWhitelisted: true` pipe can't 400 a legitimate connect, while
  // still bounding/validating the fields `saveProviderPage` actually reads.
  @UsePipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: false }))
  async saveProviderPage(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: ConnectProviderDto
  ) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error('Invalid body');
    }
    const result = await this._integrationService.saveProviderPage(
      org.id,
      id,
      body
    );
    await this._integrationManager.invalidateIntegrationListCache(org.id);
    return result;
  }

  @Get('/:identifier/internal-plugs')
  async getInternalPlugs(
    @Param('identifier') identifier: string,
    @GetOrgFromRequest() org: Organization
  ) {
    return this._integrationManager.getInternalPlugs(identifier, org.id);
  }

  @Get('/list')
  async getIntegrationList(@GetOrgFromRequest() org: Organization) {
    return this._integrationManager.getIntegrationListResponse(org.id);
  }

  @Post('/:id/settings')
  @RequirePermission('channels', 'update')
  async updateProviderSettings(
    @GetOrgFromRequest() org: Organization,
    @Param('id', ParseCuidPipe) id: string,
    @Body() body: UpdateProviderSettingsDto
  ) {
    await this._integrationService.updateProviderSettings(
      org.id,
      id,
      body.additionalSettings
    );
    await this._integrationManager.invalidateIntegrationListCache(org.id);
  }
  @Post('/:id/nickname')
  @RequirePermission('channels', 'update')
  async setNickname(
    @GetOrgFromRequest() org: Organization,
    @Param('id', ParseCuidPipe) id: string,
    @Body() body: SetNicknameDto
  ) {
    const integration = await this._integrationService.getIntegrationById(
      org.id,
      id
    );
    if (!integration) {
      throw new Error('Invalid integration');
    }

    const manager = await this._integrationManager.getSocialIntegration(
      integration.providerIdentifier,
      org.id
    );
    if (!manager.changeProfilePicture && !manager.changeNickname) {
      throw new Error('Invalid integration');
    }

    const { url, name } = await this._runWithChannelEgress(
      integration,
      async () => {
        const { url } = manager.changeProfilePicture
          ? await manager.changeProfilePicture(
              integration.internalId,
              integration.token,
              body.picture
            )
          : { url: '' };

        // Resolve the bot token from the channel's bound config, the same way
        // posting does — the org's primary Discord app may be a different bot.
        // A failed lookup must abort the rename: continuing with no token would
        // let the provider reject the call while the local row is still updated.
        const clientInformation = manager.changeNickname
          ? await this._integrationManager.requireClientInformation(
              integration.providerIdentifier,
              org.id,
              integration.providerConfigId
            )
          : undefined;

        const { name } = manager.changeNickname
          ? await manager.changeNickname(
              integration.internalId,
              integration.token,
              body.name,
              integration,
              clientInformation
            )
          : { name: '' };

        return { url, name };
      }
    );

    const result = await this._integrationService.updateNameAndUrl(
      org.id,
      id,
      name,
      url
    );
    await this._integrationManager.invalidateIntegrationListCache(org.id);
    return result;
  }

  @Post('/social/:integration/credentials')
  @RequirePermission('channels', 'create')
  @CheckPolicies([AuthorizationActions.Create, Sections.CHANNEL])
  async prepareChannelCredentials(
    @Param('integration') integration: string,
    @Body() body: PrepareChannelCredentialsDto,
    @GetOrgFromRequest() org: Organization
  ) {
    if (
      !this._integrationManager
        .getAllowedSocialsIntegrations()
        .includes(integration)
    ) {
      throw new BadRequestException('Integration not allowed');
    }

    await this._integrationManager.prepareChannelCredentials(
      integration,
      org.id,
      body.state,
      body.credentials
    );

    return { ok: true };
  }

  @Get('/social/:integration')
  @UseGuards(ChannelOAuthGuard)
  @CheckPolicies([AuthorizationActions.Create, Sections.CHANNEL])
  @ApiQuery({
    name: 'refresh',
    required: false,
    type: String,
    description:
      'Optional id of an existing channel to reconnect. Omit it for a fresh connection.',
  })
  @ApiQuery({
    name: 'externalUrl',
    required: false,
    type: String,
    description:
      'Instance URL for providers that register a per-instance app (e.g. Mastodon). Required only for those providers.',
  })
  @ApiQuery({
    name: 'redirectUrl',
    required: false,
    type: String,
    description: 'Optional return URL after the OAuth flow.',
  })
  @ApiQuery({
    name: 'onboarding',
    required: false,
    type: String,
    description: 'Set to "true" to start the connect flow from onboarding.',
  })
  @ApiQuery({
    name: 'config',
    required: false,
    type: String,
    description: 'Optional id of the channel credential set to connect with.',
  })
  @ApiQuery({
    name: 'campaign',
    required: false,
    type: String,
    description: 'Optional campaign id to scope the connect flow to.',
  })
  async getIntegrationUrl(
    @Param('integration') integration: string,
    @Query('refresh') refreshParam: string | undefined,
    @Query('externalUrl') externalUrlParam: string | undefined,
    @Query('redirectUrl') redirectUrlParam: string | undefined,
    @Query('onboarding') onboardingParam: string | undefined,
    @Query('config') configParam: string | undefined,
    @Query('campaign') campaignParam: string | undefined,
    @GetOrgFromRequest() org: Organization
  ) {
    const refresh = singleQueryString(refreshParam);
    const externalUrl = singleQueryString(externalUrlParam);
    const redirectUrl = singleQueryString(redirectUrlParam);
    const onboarding = singleQueryString(onboardingParam);
    const config = singleQueryString(configParam);
    const campaign = singleQueryString(campaignParam);
    if (
      !this._integrationManager
        .getAllowedSocialsIntegrations()
        .includes(integration)
    ) {
      throw new BadRequestException('Integration not allowed');
    }

    const integrationProvider =
      await this._integrationManager.getSocialIntegration(integration, org.id);

    // A reconnect (`refresh=<channel id>`) targets a channel that already has
    // its instance URL stored, encrypted, on `Integration.customInstanceDetails`.
    // Callers like the Dashboard/Analytics Reconnect buttons only know the row
    // id, not the user-chosen host, so resolve it here rather than requiring an
    // `externalUrl` the UI cannot supply. The row is org-scoped by the lookup,
    // and only its own provider's stored details are trusted.
    let resolvedExternalUrl = externalUrl;
    if (integrationProvider.externalUrl && !resolvedExternalUrl && refresh) {
      const existing = await this._integrationService.getIntegrationById(
        org.id,
        refresh
      );
      if (existing?.providerIdentifier === integration) {
        const stored = this._integrationManager.mergeExternalInstanceDetails<{
          instanceUrl?: string;
        }>(existing, {});
        resolvedExternalUrl = stored?.instanceUrl;
      }
    }

    if (integrationProvider.externalUrl && !resolvedExternalUrl) {
      throw new BadRequestException('Missing external url');
    }

    try {
      // externalUrl providers register a per-instance app dynamically, so
      // static org/env credentials are optional for them — requiring them
      // would make the dynamic flow unstartable on keyless deployments.
      // 'direct' channels (Bluesky & co.) connect with ACCOUNT credentials
      // entered in the connect form — there is no developer app, so requiring
      // org credentials would make them unconnectable (observed live: Bluesky
      // connect 500s after generateAuthUrl returns { err: true }).
      const needsAppCredentials =
        !integrationProvider.externalUrl &&
        integrationProvider.setupDescriptor?.authType !== 'direct';
      const clientInformation = needsAppCredentials
        ? await this._integrationManager.requireClientInformation(
            integration,
            org.id,
            config || undefined,
            !refresh
          )
        : await this._integrationManager.getClientInformation(
            integration,
            org.id,
            config || undefined,
            !refresh
          );

      // Campaign-scoped connect/invite: verify ownership before trusting the id.
      const validatedCampaign =
        campaign && (await this._campaignsService.get(campaign, org.id))
          ? campaign
          : undefined;

      if (redirectUrl && !isAllowedReturnUrl(redirectUrl)) {
        throw new Error('Invalid redirect URL');
      }

      // `await` matters: without it a rejected promise from generateAuthUrl
      // bypasses this try/catch entirely (observed as a bare 500 on an invalid
      // externalUrl).
      return await this._integrationManager.generateAuthUrl(integration, org.id, clientInformation, {
        externalUrl: resolvedExternalUrl,
        configId: config || undefined,
        refresh,
        onboarding: onboarding === 'true',
        campaign: validatedCampaign,
        redirectUrl,
      });
    } catch (err) {
      // User-supplied instance URL failed request-shape validation → 400.
      if (err instanceof InvalidExternalUrlError) {
        throw new BadRequestException(err.message);
      }
      // A missing external URL must stay a 400 instead of being degraded to the
      // generic `{ err: true }` envelope below.
      if (err instanceof BadRequestException) {
        throw err;
      }
      // Was a silent `{ err: true }` — a provider misconfig (e.g. disabled org
      // channel config, X app without a whitelisted callback) was invisible in
      // logs and undebuggable in prod. Log the cause; the response shape stays.
      this._logger.warn(
        `generateAuthUrl failed for ${integration}: ${(err as Error)?.message || err}`
      );
      return { err: true };
    }
  }

  @Post('/:id/time')
  @RequirePermission('channels', 'update')
  async setTime(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: IntegrationTimeDto
  ) {
    return this._integrationService.setTimes(org.id, id, body);
  }

  @Post('/mentions')
  @RequirePermission('channels', 'update')
  async mentions(
    @GetOrgFromRequest() org: Organization,
    @Body() body: IntegrationFunctionDto
  ) {
    return this._integrationService.getMentionsForQuery(
      org.id,
      body.id,
      body?.data?.query
    );
  }

  @Post('/function')
  @RequirePermission('channels', 'update')
  async functionIntegration(
    @GetOrgFromRequest() org: Organization,
    @Body() body: IntegrationFunctionDto
  ): Promise<any> {
    return this._integrationManager.callTool(
      org.id,
      body.id,
      body.name,
      body.data
    );
  }

  @Post('/disable')
  @RequirePermission('channels', 'update')
  async disableChannel(
    @GetOrgFromRequest() org: Organization,
    @Body() body: ChannelIdBodyDto
  ) {
    const result = await this._integrationService.disableChannel(org.id, body.id);
    await this._integrationManager.invalidateIntegrationListCache(org.id);
    return result;
  }

  @Post('/enable')
  @RequirePermission('channels', 'update')
  async enableChannel(
    @GetOrgFromRequest() org: Organization,
    @Body() body: ChannelIdBodyDto
  ) {
    // Effective channel cap: plan + channel add-ons + limitOverrides. The
    // request-scoped org.subscription select is intentionally narrow (no
    // extra*/limitOverrides), so fetch the full row; with no live subscription
    // the merge returns the STARTER plan's base channel limit. A row whose
    // dunning grace (or period-end cancellation) has lapsed must not keep the
    // old paid-tier cap.
    const subscription =
      await this._subscriptionService.getSubscriptionByOrganizationId(org.id);
    const effectiveSubscription = isSubscriptionLive(subscription)
      ? subscription
      : null;
    const plan =
      pricing[effectiveSubscription?.subscriptionTier || 'STARTER'] ??
      pricing.STARTER;
    const channelLimit = mergeEffectiveLimits(plan, effectiveSubscription).channel;
    const result = await this._integrationService.enableChannel(
      org.id,
      channelLimit,
      body.id
    );
    await this._integrationManager.invalidateIntegrationListCache(org.id);
    return result;
  }

  @Delete('/')
  @RequirePermission('channels', 'delete')
  async deleteChannel(
    @GetOrgFromRequest() org: Organization,
    @Body() body: ChannelIdBodyDto
  ) {
    await this._postService.deletePostsForChannel(org.id, body.id);

    const result = await this._integrationService.deleteChannel(org.id, body.id);
    await this._integrationManager.invalidateIntegrationListCache(org.id);
    return result;
  }

  @Get('/plug/list')
  async getPlugList() {
    return { plugs: this._integrationManager.getAllPlugs() };
  }

  @Get('/:id/plugs')
  async getPlugsByIntegrationId(
    @Param('id') id: string,
    @GetOrgFromRequest() org: Organization
  ) {
    return this._integrationService.getPlugsByIntegrationId(org.id, id);
  }

  @Post('/:id/plugs')
  @RequirePermission('channels', 'create')
  async postPlugsByIntegrationId(
    @Param('id') id: string,
    @GetOrgFromRequest() org: Organization,
    @Body() body: PlugDto
  ) {
    return this._integrationService.createOrUpdatePlug(org.id, id, body);
  }

  @Put('/plugs/:id/activate')
  @RequirePermission('channels', 'update')
  async changePlugActivation(
    @Param('id', ParseCuidPipe) id: string,
    @GetOrgFromRequest() org: Organization,
    @Body() body: PlugActivationDto
  ) {
    return this._integrationService.changePlugActivation(org.id, id, body.status);
  }

  @Get('/telegram/updates')
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  async getUpdates(
    @Query() query: TelegramUpdatesQueryDto,
    @GetOrgFromRequest() org: Organization
  ) {
    try {
      // Resolve the bot token through the standard channel-credential path (org
      // BYO token wins, the platform env app is the fallback) and warm the
      // per-org credential cache the provider reads from. Telegram is
      // token-only: the bot token arrives as `token` (env app) or `client_id`
      // (org config).
      const info = await this._integrationManager.getClientInformation(
        'telegram',
        org.id
      );
      const botToken = info?.token || info?.client_id;
      if (botToken) {
        setCredentials(org.id, 'telegram', { clientId: botToken });
      }
      // For an org BYO bot there is no env `info`; the warmed per-org cache
      // holds the same bot token the comment drain resolves through
      // `requireClientInformation`. Use it as the shared identity so the
      // cursor/lease keys are per bot for both consumers instead of a generic
      // missing-credential bucket.
      const resolvedBotToken =
        botToken ||
        getOrgCredential(org.id, 'telegram', 'clientId') ||
        undefined;
      const provider = new TelegramProvider();
      const boundOrg = { organizationId: org.id } as Integration;
      const poll = async () => {
        // Resume from the cursor the comment drain stored: the connect poll
        // reads the same bot-wide queue, and acknowledging updates the drain
        // already recognised is safe only when it starts where the drain
        // stopped.
        const cursor = resolvedBotToken
          ? await this._socialCommentsService.getQueuedCommentCursor(
              'telegram',
              info ?? undefined,
              resolvedBotToken
            )
          : undefined;
        // Pass the resolved credential so the connect poll and the comment
        // drain key the same per-bot update reader even if the org credential
        // cache was not warmed for this request. `persistReplies` is the same
        // comment-sync write path: a `/connect` behind a full page of replies
        // can only be reached by acknowledging them, which must persist them
        // first.
        return provider.getBotId(query, boundOrg, info ?? undefined, {
          cursor,
          persistReplies: (batch) =>
            this._socialCommentsService.persistQueuedCommentReplies(
              'telegram',
              batch.updates,
              batch.nextCursor,
              info ?? undefined,
              // `getClientInformation('telegram', org.id)` only returns
              // credentials when it resolved the platform env bot, which every
              // unbound Telegram integration shares (`providerConfigId: null`).
              // When it returns undefined, `getBotId` falls back to the warmed
              // per-org BYO credential, whose bound integrations are not
              // identifiable here — keep target resolution unscoped rather
              // than dropping those replies.
              info ? null : undefined,
              resolvedBotToken
            ),
        });
      };
      // Serialize the connect poll with comment drains and other replicas: the
      // same bot-wide queue must have one consumer cluster-wide. A busy lease
      // degrades to an empty poll; the dialog retries.
      const pollExclusive = () =>
        typeof this._socialCommentsService.runQueuedCommentExclusive ===
        'function'
          ? this._socialCommentsService.runQueuedCommentExclusive(
              'telegram',
              info ?? undefined,
              poll,
              resolvedBotToken
            )
          : poll();
      const [updates, me] = await Promise.all([
        pollExclusive().then((result) => result ?? {}),
        // Bot identity is best-effort display copy for the connect dialog.
        provider.getBotMe(org.id).catch(() => undefined),
      ]);
      return { ...updates, ...(me ? { bot: me } : {}) };
    } catch (err) {
      // A webhook on the bot (another workspace/deployment's comms route, or a
      // BYO app) is not ours to detach: stop the poll loop with a visible 409
      // so the connect dialog can tell the user to use a separate bot instead
      // of polling forever with no feedback.
      if (isTelegramWebhookConflict(err)) {
        throw new ConflictException({
          code: 'telegram_webhook_conflict',
          message:
            'This bot already receives chat messages in another workspace or deployment. Telegram allows a bot to either receive chat updates or post to a channel, not both. Create a separate bot with @BotFather for this channel.',
        });
      }
      // Telegram bot not configured for this org (no org token and no platform
      // env app) or a transient getUpdates error. The frontend polls this while
      // waiting for the user's /connect message, so a 500 here just spams
      // errors — return empty so the connect flow degrades gracefully (#10).
      // The message stays in the log: an empty response is invisible
      // otherwise (observed live: repeated polls failing with zero detail).
      this._logger.warn(
        `telegram getUpdates failed; returning empty: ${(err as Error)?.message || err}`
      );
      return {};
    }
  }

  @Post('/moltbook/register')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async moltbookRegister(@Body() body: MoltbookRegisterDto) {
    try {
      const provider = new MoltbookProvider();
      const result = await provider.registerAgent(body.name, body.description);
      return {
        apiKey: result.api_key,
        claimUrl: result.claim_url,
        verificationCode: result.verification_code,
      };
    } catch (err: any) {
      return { error: err.message || 'Registration failed' };
    }
  }

  @Post('/moltbook/status')
  @RequirePermission('channels', 'create')
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  async moltbookStatus(@Body() body: MoltbookStatusDto) {
    try {
      const provider = new MoltbookProvider();
      const result = await provider.checkAgentStatus(body.apiKey);
      return { claimed: result?.status === 'claimed' };
    } catch (err) {
      return { claimed: false };
    }
  }
}
