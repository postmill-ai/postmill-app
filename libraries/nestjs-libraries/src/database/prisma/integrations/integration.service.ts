import {
  forwardRef,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import { IntegrationRepository } from '@postmill-ai/nestjs-libraries/database/prisma/integrations/integration.repository';
import { IntegrationManager } from '@postmill-ai/nestjs-libraries/integrations/integration.manager';
import {
  AnalyticsData,
  AnalyticsWindowOptions,
  SocialProvider,
  isAnalyticsIncomplete,
} from '@postmill-ai/nestjs-libraries/integrations/social/social.integrations.interface';
import { Integration, Organization } from '@prisma/client';
import { randomUUID } from 'crypto';
import { NotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service';
import { redactError } from '@postmill-ai/provider-kernel';
import dayjs from 'dayjs';
import { timer } from '@postmill-ai/helpers/utils/timer';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import { RefreshToken } from '@postmill-ai/nestjs-libraries/integrations/social.abstract';
import { IntegrationTimeDto } from '@postmill-ai/nestjs-libraries/dtos/integrations/integration.time.dto';
import { PlugDto } from '@postmill-ai/nestjs-libraries/dtos/plugs/plug.dto';
import { StorageService } from '@postmill-ai/nestjs-libraries/database/prisma/storage/storage.service';
import { isStoragePathWithinPrefixes } from '@postmill-ai/nestjs-libraries/upload/storage-path';
import { uniqBy } from 'lodash';
import utc from 'dayjs/plugin/utc';
import { AutopostService } from '@postmill-ai/nestjs-libraries/database/prisma/autopost/autopost.service';
import { RefreshIntegrationService } from '@postmill-ai/nestjs-libraries/integrations/refresh.integration.service';
import {
  inngest,
  isInngestEnabled,
} from '@postmill-ai/nestjs-libraries/inngest/inngest.client';
import { AuditService } from '@postmill-ai/nestjs-libraries/database/prisma/audit/audit.service';
import {
  getVpnDispatcher,
  runWithVpnDispatcher,
} from '@postmill-ai/nestjs-libraries/vpn/vpn.context';
import { billingEnabled } from '@postmill-ai/helpers/billing/payments.env';
import { ChannelEgressService } from '@postmill-ai/nestjs-libraries/vpn/channel-egress.service';

dayjs.extend(utc);

@Injectable()
export class IntegrationService {
  private readonly _logger = new Logger(IntegrationService.name);

  constructor(
    private _integrationRepository: IntegrationRepository,
    @Inject(forwardRef(() => AutopostService))
    private _autopostsService: AutopostService,
    private _integrationManager: IntegrationManager,
    private _notificationService: NotificationService,
    @Inject(forwardRef(() => RefreshIntegrationService))
    private _refreshIntegrationService: RefreshIntegrationService,
    private _storageService: StorageService,
    private _auditService: AuditService,
    private _channelEgressService?: ChannelEgressService
  ) {}

  // Best-effort audit (B4): a logging failure must never break the channel action.
  private async _audited(entry: {
    organizationId: string;
    action: string;
    entity: string;
    entityId?: string;
    entityName?: string;
    details?: string;
  }) {
    try {
      await this._auditService.create(entry);
    } catch (err) {
      this._logger.warn(
        `Failed to audit ${entry.action}: ${(err as any)?.message}`
      );
    }
  }

  async changeActiveCron(orgId: string) {
    // POSTS-16: IntegrationService must not reach into AutopostRepository.
    // stopAll(orgId) cancels events for all active autoposts and disables them.
    await this._autopostsService.stopAll(orgId);
    return true;
  }

  getMentions(platform: string, q: string) {
    return this._integrationRepository.getMentions(platform, q);
  }

  insertMentions(
    platform: string,
    mentions: { name: string; username: string; image: string }[]
  ) {
    return this._integrationRepository.insertMentions(platform, mentions);
  }

  /**
   * Aggregate cached mentions with a live provider query. The live lookup is
   * dispatched through the whitelisted `IntegrationManager.callTool` method
   * (special `mention` function). Moved from IntegrationsController so the
   * aggregation logic is reusable and testable outside the HTTP layer.
   */
  async getMentionsForQuery(
    orgId: string,
    integrationId: string,
    query: string
  ): Promise<{ id: string; image?: string; label: string }[] | { none: true }> {
    const getIntegration = await this._integrationRepository.getIntegrationById(
      orgId,
      integrationId
    );
    if (!getIntegration) {
      throw new Error('Invalid integration');
    }

    let newList: any[] | { none: true } = [];
    try {
      newList =
        (await this._integrationManager.callTool(orgId, integrationId, 'mention', {
          query,
        })) || [];
    } catch (err) {
      this._logger.warn((err as Error)?.message ?? String(err));
    }

    if (!Array.isArray(newList) && newList?.none) {
      return newList as { none: true };
    }

    const list = await this.getMentions(
      getIntegration.providerIdentifier,
      query
    );

    if (Array.isArray(newList) && newList.length) {
      await this.insertMentions(
        getIntegration.providerIdentifier,
        newList
          .map((p: any) => ({
            name: p.label || '',
            username: p.id || '',
            image: p.image || '',
            doNotCache: p.doNotCache || false,
          }))
          .filter((f: any) => f.name && !f.doNotCache)
      );
    }

    return uniqBy(
      [
        ...list.map((p) => ({
          id: p.username,
          image: p.image,
          label: p.name,
        })),
        ...(newList as any[]),
      ],
      (p) => p.id
    ).filter((f) => f.label && f.id);
  }

  async setTimes(
    orgId: string,
    integrationId: string,
    times: IntegrationTimeDto
  ) {
    return this._integrationRepository.setTimes(orgId, integrationId, times);
  }

  async updateProviderSettings(
    org: string,
    id: string,
    additionalSettings: string
  ) {
    const result = await this._integrationRepository.updateProviderSettings(
      org,
      id,
      additionalSettings
    );
    await this._audited({
      organizationId: org,
      action: 'integration.settings.update',
      entity: 'integration',
      entityId: id,
    });
    return result;
  }

  checkPreviousConnections(org: string, id: string) {
    return this._integrationRepository.checkPreviousConnections(org, id);
  }

  async createOrUpdateIntegration(
    additionalSettings:
      | {
          title: string;
          description: string;
          type: 'checkbox' | 'text' | 'textarea';
          value: any;
          regex?: string;
        }[]
      | undefined,
    oneTimeToken: boolean,
    org: string,
    name: string,
    picture: string | undefined,
    type: 'article' | 'social',
    internalId: string,
    provider: string,
    token: string,
    refreshToken = '',
    expiresIn?: number,
    username?: string,
    isBetweenSteps = false,
    refresh?: string,
    timezone?: number,
    customInstanceDetails?: string,
    providerConfigId?: string,
    providerVersion?: string,
    rootInternalId?: string,
    refreshIntegrationId?: string
  ) {
    // Detect a brand-new social channel connect (vs a re-auth / token refresh of
    // an existing row) so we only kick off the 90-day analytics backfill once.
    const existing =
      type === 'social'
        ? await this._integrationRepository.existsByInternalId(org, internalId)
        : null;

    // Persist the rotated tokens BEFORE touching storage. A refresh re-sends the
    // channel's existing picture URL on every token rotation; uploading that URL
    // again left an orphaned copy in storage, and a failed picture fetch threw
    // before the new tokens were saved (single-use refresh tokens then left the
    // channel disconnected). The picture is a best-effort follow-up below.
    const result = await this._integrationRepository.createOrUpdateIntegration(
      additionalSettings,
      oneTimeToken,
      org,
      name,
      picture,
      type,
      internalId,
      provider,
      token,
      refreshToken,
      expiresIn,
      username,
      isBetweenSteps,
      refresh,
      timezone,
      customInstanceDetails,
      providerConfigId,
      providerVersion,
      rootInternalId,
      refreshIntegrationId
    );

    // Pictures already stored for this org are the normal refresh path — never
    // re-download/re-upload them. Remote/data URLs are imported after the token
    // write, and a failure here must not fail the connection/refresh.
    if (result?.id && picture && !(await this._isStoredPicture(org, picture))) {
      try {
        const uploadedPicture = await (
          await this._storageService.getLocalAdapterForOrg(org, true)
        ).uploadSimple(picture);
        if (uploadedPicture && uploadedPicture !== picture) {
          await this._integrationRepository.updateIntegrationPicture(
            org,
            result.id,
            uploadedPicture
          );
        }
      } catch (err) {
        this._logger.warn(
          `Failed to store picture for integration ${result.id}: ${
            (err as any)?.message
          }`
        );
      }
    }

    // Audit genuine channel connects (B4). Token-refresh / cookie-reauth callers
    // (refreshTokens, RefreshIntegrationService, the custom re-auth route) do not
    // pass a `username`, so this gate records only user-initiated OAuth connects
    // and skips periodic refreshes.
    if (username) {
      await this._audited({
        organizationId: org,
        action: 'integration.connect',
        entity: 'integration',
        entityId: result?.id,
        entityName: name,
        details: JSON.stringify({ provider, internalId }),
      });
    }

    // On a brand-new social channel connect, enqueue a 90-day analytics backfill
    // (Track A / STATS_UPGRADE 0.4). Non-fatal: a send failure must never break
    // integration creation. The consumer no-ops for no-analytics providers.
    if (type === 'social' && !existing && result?.id) {
      try {
        if (isInngestEnabled()) {
          await inngest.send({
            name: 'analytics/backfill',
            data: { integrationId: result.id, organizationId: org },
          });
        }
      } catch (err) {
        this._logger.warn(
          `Failed to enqueue analytics/backfill for integration ${result?.id}: ${
            (err as any)?.message
          }`
        );
      }
    }

    if (type === 'social' && username && result?.id) {
      try {
        if (isInngestEnabled()) {
          await inngest.send({
            name: 'post/import-published',
            data: { integrationId: result.id, organizationId: org },
            id: `post_import_${org}_${result.id}_${randomUUID()}`,
          });
        }
      } catch (err) {
        this._logger.warn(
          `Failed to enqueue post/import-published for integration ${result.id}: ${
            (err as any)?.message
          }`
        );
      }
    }

    return result;
  }

  // True when `picture` already points at one of this org's storage prefixes
  // (local /uploads, platform S3, or a BYO provider public URL). Mirrors the
  // page-selection guard so refreshes never re-import their own picture.
  private async _isStoredPicture(org: string, picture: string) {
    if (picture.startsWith('data:')) {
      return false;
    }
    const frontendUrl = (process.env.FRONTEND_URL || '').replace(/\/$/, '');
    if (frontendUrl && picture.startsWith(`${frontendUrl}/uploads/`)) {
      return true;
    }
    try {
      const prefixes = await this._storageService.getOrgStoragePublicPrefixes(org);
      return isStoragePathWithinPrefixes(picture, prefixes);
    } catch {
      // A storage lookup failure must not block saving the channel/tokens.
      return false;
    }
  }

  getIntegrationsList(org: string) {
    return this._integrationRepository.getIntegrationsList(org);
  }

  hasActiveIntegration(org: string) {
    return this._integrationRepository.hasActiveIntegration(org);
  }

  getIntegrationsHealth(org: string) {
    return this._integrationRepository.getIntegrationsHealth(org);
  }

  async getHealthSummary(org: string) {
    const list = await this.getIntegrationsHealth(org);
    return list.filter((i) => i.refreshNeeded || i.disabled);
  }

  updateNameAndUrl(org: string, id: string, name: string, url: string) {
    return this._integrationRepository.updateNameAndUrl(org, id, name, url);
  }

  getIntegrationById(org: string, id: string) {
    return this._integrationRepository.getIntegrationById(org, id);
  }

  existsByInternalId(org: string, internalId: string) {
    return this._integrationRepository.existsByInternalId(org, internalId);
  }

  getProviderVersion(org: string, internalId: string) {
    return this._integrationRepository.getProviderVersion(org, internalId);
  }

  getIntegrationsByIds(org: string, ids: string[]) {
    return this._integrationRepository.getIntegrationsByIds(org, ids);
  }

  async refreshToken(
    provider: SocialProvider,
    refresh: string,
    orgId?: string,
    providerConfigId?: string | null
  ) {
    try {
      const clientInformation = orgId
        ? await this._integrationManager.requireClientInformation(
            provider.identifier,
            orgId,
            providerConfigId
          ).catch(() => undefined)
        : undefined;
      const { refreshToken, accessToken, expiresIn, name } =
        await provider.refreshToken(refresh, clientInformation);

      if (!refreshToken || !accessToken || !expiresIn) {
        return false;
      }

      return { refreshToken, accessToken, expiresIn, name };
    } catch (e) {
      return false;
    }
  }

  async disconnectChannel(orgId: string, integration: Integration) {
    await this._integrationRepository.disconnectChannel(orgId, integration.id);
    await this.informAboutRefreshError(orgId, integration);
  }

  async informAboutRefreshError(
    orgId: string,
    integration: Integration,
    err = ''
  ) {
    // Dedup: a dead channel fires from several paths (refresh sweep, disconnect,
    // between-steps — historically 3x per minute from the comments cron alone).
    // Cap at one notification per integration per 24h; a probe failure must
    // never suppress the alert, hence the catch.
    const alreadyNotified = await this._notificationService
      .hasRecentForIntegration(orgId, 'channels', integration.id, 24 * 60 * 60 * 1000)
      .catch(() => false);
    if (alreadyNotified) return;

    // Keep any provider error detail in this failure notice credential-free;
    // NotificationService no longer blanket-redacts user-authored text.
    const safeErr = err ? redactError(String(err), 500) : err;
    await this._notificationService.notify({
      orgId,
      category: 'channels',
      // Name the channel the user knows (not the provider id), keep the error
      // detail only when there is one, and hand the reconnect URL to `link`
      // instead of pasting it into the sentence.
      title: `${integration.name} needs to be reconnected`,
      message: `We couldn't refresh ${integration.name}${safeErr ? ` (${safeErr})` : ''}. Reconnect it to keep publishing.`,
      link: `${process.env.FRONTEND_URL}/settings/channels`,
      metadata: { integrationId: integration.id, providerIdentifier: integration.providerIdentifier },
      channels: { email: true, push: true, inApp: true },
    });
  }

  async refreshNeeded(org: string, id: string) {
    return this._integrationRepository.refreshNeeded(org, id);
  }

  async commentsRefreshNeeded(org: string, id: string) {
    return this._integrationRepository.commentsRefreshNeeded(org, id);
  }

  async setBetweenRefreshSteps(id: string, orgId: string) {
    return this._integrationRepository.setBetweenRefreshSteps(orgId, id);
  }

  async refreshTokens() {
    const integrations = await this._integrationRepository.needsToBeRefreshed();
    for (const integration of integrations) {
      // Unchecked lookup: existing tokens must keep refreshing regardless of
      // whether the provider is currently enabled for new connections, and a
      // single disabled/unknown provider must not abort the whole batch.
      const provider = this._integrationManager.getSocialIntegrationUnchecked(
        integration.providerIdentifier,
        integration.providerVersion
      );
      if (!provider) {
        continue;
      }

      // The provider's refreshToken() is an outbound API call. This manual sweep
      // runs outside publish, so enter the channel's VPN dispatcher here or the
      // refresh egresses from the server IP. An existing ambient dispatcher is
      // preserved when this channel has no (resolvable) selection; resolution is
      // non-fatal and a VPN misconfig never blocks the sweep.
      const vpnDispatcher = await this._channelEgressService?.resolve(integration);
      const data = await runWithVpnDispatcher(
        vpnDispatcher ?? getVpnDispatcher(),
        () =>
          this.refreshToken(
            provider,
            integration.refreshToken!,
            integration.organizationId,
            integration.providerConfigId
          )
      );

      if (!data) {
        await this.informAboutRefreshError(
          integration.organizationId,
          integration
        );
        await this._integrationRepository.refreshNeeded(
          integration.organizationId,
          integration.id
        );
        // One dead channel must not block the rest of the sweep.
        continue;
      }

      const { refreshToken, accessToken, expiresIn, name } = data;

      await this.createOrUpdateIntegration(
        undefined,
        !!provider.oneTimeToken,
        integration.organizationId,
        integration.providerIdentifier === 'pinterest'
          ? name || integration.name
          : integration.name,
        undefined,
        'social',
        integration.internalId,
        integration.providerIdentifier,
        accessToken,
        refreshToken,
        expiresIn,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        integration.id
      );
    }
  }

  async disableChannel(org: string, id: string) {
    const result = await this._integrationRepository.disableChannel(org, id);
    await this._audited({
      organizationId: org,
      action: 'integration.disable',
      entity: 'integration',
      entityId: id,
    });
    return result;
  }

  async enableChannel(org: string, totalChannels: number, id: string) {
    // The repository owns the admission decision: it re-counts enabled channels
    // under a per-org advisory lock in the same transaction as the update, so a
    // concurrent enable for the last free slot cannot overshoot the cap.
    const result = await this._integrationRepository.enableChannel(
      org,
      id,
      totalChannels
    );
    await this._audited({
      organizationId: org,
      action: 'integration.enable',
      entity: 'integration',
      entityId: id,
    });
    return result;
  }

  async getPostsForChannel(org: string, id: string) {
    return this._integrationRepository.getPostsForChannel(org, id);
  }

  async deleteChannel(org: string, id: string) {
    const result = await this._integrationRepository.deleteChannel(org, id);
    await this._audited({
      organizationId: org,
      action: 'integration.delete',
      entity: 'integration',
      entityId: id,
    });

    // F3: kill any still-sleeping token-refresh loop for this channel.
    // Non-fatal: a send failure must never break the delete.
    try {
      if (isInngestEnabled()) {
        await inngest.send({
          name: 'integration/refresh-token/cancel',
          data: { integrationId: id },
          id: `refresh_cancel_${id}_${randomUUID()}`,
        });
      }
    } catch (err) {
      this._logger.warn(
        `Failed to emit integration/refresh-token/cancel for integration ${id}: ${
          (err as any)?.message
        }`
      );
    }

    return result;
  }

  async disableIntegrations(org: string, totalChannels: number) {
    return this._integrationRepository.disableIntegrations(org, totalChannels);
  }

  async checkForDeletedOnceAndUpdate(org: string, page: string) {
    return this._integrationRepository.checkForDeletedOnceAndUpdate(org, page);
  }

  async saveProviderPage(org: string, id: string, data: any) {
    const getIntegration = await this._integrationRepository.getIntegrationById(
      org,
      id
    );
    if (!getIntegration) {
      throw new HttpException('Integration not found', HttpStatus.NOT_FOUND);
    }
    if (!getIntegration.inBetweenSteps) {
      throw new HttpException('Invalid request', HttpStatus.BAD_REQUEST);
    }

    const provider = await this._integrationManager.getSocialIntegration(
      getIntegration.providerIdentifier,
      org
    );

    if (!provider.fetchPageInformation) {
      throw new HttpException(
        'Provider does not support page selection',
        HttpStatus.BAD_REQUEST
      );
    }

    const getIntegrationInformation = await this._runWithChannelEgress(
      getIntegration,
      () => provider.fetchPageInformation!(getIntegration.token, data)
    );

    await this.checkForDeletedOnceAndUpdate(
      org,
      String(getIntegrationInformation.id)
    );

    let picture = getIntegrationInformation.picture;
    const localBase = `${process.env.FRONTEND_URL || ''}/uploads`;
    if (picture && picture.indexOf(localBase) === -1) {
      const adapter = await this._storageService.getLocalAdapterForOrg(org, true);
      picture = await adapter.uploadSimple(picture);
    }

    await this._integrationRepository.updateIntegration(id, {
      picture,
      internalId: String(getIntegrationInformation.id),
      organizationId: org,
      name: getIntegrationInformation.name,
      inBetweenSteps: false,
      token: getIntegrationInformation.access_token,
      profile: getIntegrationInformation.username,
    });

    return { success: true };
  }

  // `forceRefresh` forces the token-refresh branch; it exists for the
  // RefreshToken retry below. `skipFailureBackoff` only bypasses the
  // integration-failed marker (used by the on-demand Refresh button so a failed
  // channel can be retried immediately). Keep them separate: forcing a token
  // refresh for a healthy static-token channel (X, Facebook, Telegram, …)
  // makes those adapters return no access token, which disconnects the channel.
  async checkAnalytics(
    org: Organization,
    integration: string,
    date: string,
    forceRefresh = false,
    skipFailureBackoff = false,
    options?: AnalyticsWindowOptions
  ): Promise<AnalyticsData[]> {
    const getIntegration = await this.getIntegrationById(org.id, integration);

    if (!getIntegration) {
      throw new Error('Invalid integration');
    }

    if (getIntegration.type !== 'social') {
      return [];
    }

    const integrationProvider =
      this._integrationManager.getSocialIntegrationUnchecked(
        getIntegration.providerIdentifier,
        getIntegration.providerVersion
      );

    // 1.3: the Unchecked lookup returns undefined for a retired-pinned version
    // (it no longer throws). A retired adapter can't serve analytics — return
    // empty instead of TypeError-ing on `integrationProvider.refreshWait` below.
    if (!integrationProvider) {
      return [];
    }

    const offsetDays = Math.max(
      0,
      Math.floor(options?.offsetDays ?? 0)
    );
    const cacheSuffix = offsetDays > 0 ? `:${offsetDays}` : '';
    const cacheKey = `integration:${org.id}:${integration}:${date}${cacheSuffix}`;
    const failureKey = `integration-failed:${org.id}:${integration}:${date}${cacheSuffix}`;
    const fail = async (err: unknown): Promise<never> => {
      await ioRedis
        .set(
          failureKey,
          '1',
          'EX',
          !process.env.NODE_ENV || process.env.NODE_ENV === 'development' ? 60 : 600
        )
        .catch(() => undefined);
      throw err;
    };
    if (
      !forceRefresh &&
      !skipFailureBackoff &&
      (await ioRedis.get(failureKey))
    ) {
      throw new Error('Analytics refresh failed recently');
    }

    if (
      dayjs(getIntegration?.tokenExpiration).isBefore(dayjs()) ||
      forceRefresh
    ) {
      const data = await this._runWithChannelEgress(getIntegration, () =>
        this._refreshIntegrationService.refresh(getIntegration)
      );
      if (!data) {
        return fail(new Error('Failed to refresh integration token'));
      }

      const { accessToken } = data;

      if (accessToken) {
        getIntegration.token = accessToken;

        if (integrationProvider.refreshWait) {
          await timer(10000);
        }
      } else {
        await this.disconnectChannel(org.id, getIntegration);
        return fail(new Error('Integration token refresh returned no access token'));
      }
    }

    const getIntegrationData = await ioRedis.get(cacheKey);
    if (getIntegrationData) {
      // A manual recovery (skipFailureBackoff) or a successful RefreshToken
      // retry can be served from the warm success entry. The marker may still
      // be set from an earlier (or concurrent) failure, so clear it here too:
      // otherwise the next ordinary read throws despite this success.
      if (forceRefresh || skipFailureBackoff) {
        await ioRedis.del(failureKey).catch(() => undefined);
      }
      return JSON.parse(getIntegrationData);
    }

    if (integrationProvider.analytics) {
      try {
        const clientInformation = this._integrationManager.mergeExternalInstanceDetails(
          getIntegration,
          await this._integrationManager.requireClientInformation(
            getIntegration.providerIdentifier,
            getIntegration.organizationId,
            getIntegration.providerConfigId
          ).catch(() => undefined)
        );

        const loadAnalytics = await this._runWithChannelEgress(
          getIntegration,
          () =>
            offsetDays > 0
              ? integrationProvider.analytics!(
                  getIntegration.internalId,
                  getIntegration.token,
                  +date,
                  clientInformation,
                  { offsetDays }
                )
              : integrationProvider.analytics!(
                  getIntegration.internalId,
                  getIntegration.token,
                  +date,
                  clientInformation
                )
        );
        if (isAnalyticsIncomplete(loadAnalytics)) {
          throw new Error(
            `Analytics result incomplete${
              loadAnalytics.incompleteReason
                ? `: ${loadAnalytics.incompleteReason}`
                : ''
            }`
          );
        }
        await ioRedis.set(
          cacheKey,
          JSON.stringify(loadAnalytics),
          'EX',
          !process.env.NODE_ENV || process.env.NODE_ENV === 'development'
            ? 1
            : 3600
        );
        await ioRedis.del(failureKey).catch(() => undefined);
        return loadAnalytics;
      } catch (e) {
        if (e instanceof RefreshToken && !forceRefresh) {
          return this.checkAnalytics(
            org,
            integration,
            date,
            true,
            true,
            options
          );
        }
        this._logger.warn(
          `checkAnalytics failed for integration ${integration}: ${
            (e as any)?.message
          }`
        );
        return fail(e);
      }
    }

    return [];
  }


  getPlugsByIntegrationId(org: string, integrationId: string) {
    return this._integrationRepository.getPlugsByIntegrationId(
      org,
      integrationId
    );
  }

  private _runWithChannelEgress<T>(
    integration: Integration,
    operation: () => Promise<T> | T
  ) {
    return this._channelEgressService
      ? this._channelEgressService.run(integration, operation)
      : operation();
  }

  async processInternalPlug(
    data: {
      post: string;
      originalIntegration: string;
      integration: string;
      plugName: string;
      orgId: string;
      delay: number;
      information: any;
    },
    forceRefresh = false
  ): Promise<any> {
    const originalIntegration =
      await this._integrationRepository.getIntegrationById(
        data.orgId,
        data.originalIntegration
      );

    const getIntegration = await this._integrationRepository.getIntegrationById(
      data.orgId,
      data.integration
    );

    if (!getIntegration || !originalIntegration) {
      return;
    }

    const getAllInternalPlugs = (
      await this._integrationManager.getInternalPlugs(
        getIntegration.providerIdentifier,
        data.orgId
      )
    ).internalPlugs.find((p: any) => p.identifier === data.plugName);

    if (!getAllInternalPlugs) {
      return;
    }

    const getSocialIntegration =
      await this._integrationManager.getSocialIntegration(
        getIntegration.providerIdentifier,
        data.orgId
      );

    // Resolve the credentials bound to the channel running the plug (the same
    // funnel posting uses). Internal plug methods such as X repostPostUsers sign
    // with the app credentials, and an org can have several named X apps — the
    // primary one is not necessarily the one this channel was connected with
    // (KAN-1556). Resolution still warms the org credential cache for any plug
    // that reads it via getOrgCredential.
    const clientInformation = await this._integrationManager
      .getClientInformation(
        getIntegration.providerIdentifier,
        data.orgId,
        getIntegration.providerConfigId
      )
      .catch(() => undefined);

    await this._runWithChannelEgress(getIntegration, () =>
      // @ts-ignore
      getSocialIntegration?.[getAllInternalPlugs.methodName]?.(
        getIntegration,
        originalIntegration,
        data.post,
        data.information,
        clientInformation
      )
    );

    return;
  }

  async processPlugs(data: {
    plugId: string;
    postId: string;
    delay: number;
    totalRuns: number;
    currentRun: number;
  }) {
    const getPlugById = await this._integrationRepository.getPlugForSystem(data.plugId);
    if (!getPlugById) {
      return true;
    }

    const integration = await this._integrationManager.getSocialIntegration(
      getPlugById.integration.providerIdentifier,
      getPlugById.integration.organizationId
    );

    // Resolve the credentials bound to the channel running the plug and hand
    // them to the plug method. Plug methods that sign with the provider's app
    // credentials (e.g. X OAuth1 auto-repost/auto-plug) must use the app this
    // channel was connected with, not the org's primary app (KAN-1556). This
    // also warms the per-org credential cache for plugs that still read it via
    // getOrgCredential; a missing config must not abort the run.
    const clientInformation = await this._integrationManager
      .getClientInformation(
        getPlugById.integration.providerIdentifier,
        getPlugById.integration.organizationId,
        getPlugById.integration.providerConfigId
      )
      .catch(() => undefined);

    const process = await this._runWithChannelEgress(
      getPlugById.integration,
      () =>
        // @ts-ignore
        integration[getPlugById.plugFunction](
          getPlugById.integration,
          data.postId,
          JSON.parse(getPlugById.data).reduce((all: any, current: any) => {
            all[current.name] = current.value;
            return all;
          }, {}),
          clientInformation
        )
    );

    if (process) {
      return true;
    }

    if (data.totalRuns === data.currentRun) {
      return true;
    }

    return false;
  }

  async createOrUpdatePlug(
    orgId: string,
    integrationId: string,
    body: PlugDto
  ) {
    const { activated } = await this._integrationRepository.createOrUpdatePlug(
      orgId,
      integrationId,
      body
    );

    return {
      activated,
    };
  }

  async changePlugActivation(orgId: string, plugId: string, status: boolean) {
    const { id, integrationId, plugFunction } =
      await this._integrationRepository.changePlugActivation(
        orgId,
        plugId,
        status
      );

    return { id };
  }

  async getPlugs(orgId: string, integrationId: string) {
    return this._integrationRepository.getPlugs(orgId, integrationId);
  }


  async findFreeDateTime(
    orgId: string,
    integrationIds?: string[]
  ): Promise<{ id: string; times: number[] }[]> {
    const findTimes = await this._integrationRepository.getPostingTimes(
      orgId,
      integrationIds
    );
    return findTimes.map((current) => ({
      id: current.id,
      times: JSON.parse(current.postingTimes).map(
        (postingTime: { time: number }) => postingTime.time
      ),
    }));
  }
}
