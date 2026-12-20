import {
  BadRequestException,
  Body,
  Controller,
  HttpException,
  Logger,
  Param,
  Post,
  UseFilters,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import { ConnectIntegrationDto } from '@postmill-ai/nestjs-libraries/dtos/integrations/connect.integration.dto';
import { SaveProviderPageDto } from '@postmill-ai/nestjs-libraries/dtos/integrations/provider-page.dto';
import { ExtensionRefreshDto } from '@postmill-ai/nestjs-libraries/dtos/integrations/extension-refresh.dto';
import { IntegrationManager } from '@postmill-ai/nestjs-libraries/integrations/integration.manager';
import { IntegrationService } from '@postmill-ai/nestjs-libraries/database/prisma/integrations/integration.service';
import { CheckPolicies } from '@postmill-ai/backend/services/auth/permissions/permissions.ability';
import { ApiTags } from '@nestjs/swagger';
import { NotEnoughScopesFilter } from '@postmill-ai/nestjs-libraries/integrations/integration.missing.scopes';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { AuthTokenDetails } from '@postmill-ai/nestjs-libraries/integrations/social/social.integrations.interface';
import { NotEnoughScopes } from '@postmill-ai/nestjs-libraries/integrations/social.abstract';
import {
  AuthorizationActions,
  Sections,
} from '@postmill-ai/backend/services/auth/permissions/permission.exception.class';
import { RefreshIntegrationService } from '@postmill-ai/nestjs-libraries/integrations/refresh.integration.service';
import { OrganizationService } from '@postmill-ai/nestjs-libraries/database/prisma/organizations/organization.service';
import { CampaignTagService } from '@postmill-ai/nestjs-libraries/database/prisma/campaigns/campaign-item.service';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';
import { isAllowedReturnUrl } from '@postmill-ai/nestjs-libraries/security/return-url.validator';
import { billingEnabled } from '@postmill-ai/helpers/billing/payments.env';
import {
  instagramOAuthErrorDetail,
  redactError,
} from '@postmill-ai/provider-kernel';
import { ChannelEgressService } from '@postmill-ai/nestjs-libraries/vpn/channel-egress.service';
import { Integration } from '@prisma/client';

@ApiTags('Integrations')
@Controller('/integrations')
export class NoAuthIntegrationsController {
  private readonly _logger = new Logger(NoAuthIntegrationsController.name);
  constructor(
    private _integrationManager: IntegrationManager,
    private _integrationService: IntegrationService,
    private _refreshIntegrationService: RefreshIntegrationService,
    private _organizationService: OrganizationService,
    private _campaignTagService: CampaignTagService,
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

  @Post('/social-connect/:integration')
  @CheckPolicies([AuthorizationActions.Create, Sections.CHANNEL])
  @UseFilters(new NotEnoughScopesFilter())
  async connectSocialMedia(
    @Param('integration') integration: string,
    @Body() body: ConnectIntegrationDto
  ) {
    if (
      !this._integrationManager
        .getAllowedSocialsIntegrations()
        .includes(integration)
    ) {
      throw new BadRequestException('Integration not allowed');
    }

    // Resolve the org from the state BEFORE the provider: the enabled gate
    // inside getSocialIntegration is per-org (an enabled credential set) or
    // env (a platform app). Calling it org-less 404'd every non-env provider
    // — BYO OAuth apps and 'direct' channels like Bluesky (observed live:
    // social-connect 404 "Integration not available" with an enabled set).
    const organization = await ioRedis.get(`organization:${body.state}`);
    if (!organization) {
      throw new BadRequestException('Invalid or expired state');
    }

    const integrationProvider =
      await this._integrationManager.getSocialIntegration(
        integration,
        organization
      );

    // Direct-connect, browser-extension, and staged-code channels (Moltbook's
    // agent API key, Warpcast's Neynar signer payload) submit credentials to
    // /integrations/social/:provider/credentials (a request body) before the
    // callback. Prefer that server-side one-time blob; fall back to the legacy
    // body payload so in-flight clients and the inline settings connect keep
    // working. Credentials are never read from the callback URL itself.
    if (
      integrationProvider.customFields ||
      integrationProvider.isChromeExtension ||
      integrationProvider.usesStagedConnectCode
    ) {
      const storedCode =
        await this._integrationManager.consumeChannelCredentials(
          body.state,
          integration
        );
      if (storedCode) {
        body.code = storedCode;
      }
    }

    const getCodeVerifier = integrationProvider.customFields
      ? 'none'
      : await ioRedis.get(`login:${body.state}`);
    if (!getCodeVerifier) {
      // 400, not a bare Error (500): the frontend keys its retry-or-report
      // behavior on this message, and an expired/unknown state is a client
      // problem, not a server fault.
      throw new BadRequestException('Invalid or expired state');
    }

    const org = await this._organizationService.getOrgById(organization);

    if (!integrationProvider.customFields) {
      await ioRedis.del(`login:${body.state}`);
    }

    const details = integrationProvider.externalUrl
      ? await ioRedis.get(`external:${body.state}`)
      : undefined;

    if (details) {
      await ioRedis.del(`external:${body.state}`);
    }

    const refreshKey = await ioRedis.get(`refresh:${body.state}`);
    if (refreshKey) {
      await ioRedis.del(`refresh:${body.state}`);
    }
    const refreshRow = refreshKey
      ? await this._integrationService.getIntegrationById(org.id, refreshKey)
      : null;
    const refresh = refreshRow?.internalId ?? refreshKey;

    // F11: the OAuth state is a single-use capability key — consume it so a
    // second POST with the same state is rejected for every provider
    // (customFields providers have no `login:` key to consume). Two-step
    // (`isBetweenSteps`) providers still need `organization:${state}` for the
    // follow-up page-selection save (`saveProviderPage` re-reads it with the
    // same state); their replay is already blocked by the consumed `login:`
    // key above. On refresh no page-selection step runs, so delete there too.
    if (!integrationProvider.isBetweenSteps || refresh) {
      await ioRedis.del(`organization:${body.state}`);
    }

    const onboarding = await ioRedis.get(`onboarding:${body.state}`);
    if (onboarding) {
      await ioRedis.del(`onboarding:${body.state}`);
    }

    // The named credential config this connection was initiated from (if any).
    const providerConfigId = await ioRedis.get(`config:${body.state}`);
    if (providerConfigId) {
      await ioRedis.del(`config:${body.state}`);
    }

    const egressIntegration = {
      id: providerConfigId || integration,
      organizationId: org.id,
      providerConfigId: providerConfigId || null,
      providerIdentifier: integration,
    } as Integration;

    const clientInformation = await this._integrationManager.requireClientInformation(
      integration,
      org.id,
      providerConfigId || undefined
    ).catch(() => undefined);

    // Dynamic-registered (externalUrl) channels: the per-instance app
    // credentials captured at generate time (`external:${state}`) must win over
    // any static org/env app — the token exchange runs against the user's
    // instance, which only knows the app it just registered.
    let authClientInformation = clientInformation;
    if (details) {
      try {
        authClientInformation = { ...clientInformation, ...JSON.parse(details) };
      } catch {
        // Not parseable (shouldn't happen — we wrote it) — fall back to static.
      }
    }

    const {
      error,
      expectedAuthorizationError,
      accessToken,
      expiresIn,
      refreshToken,
      id,
      name,
      picture,
      username,
      additionalSettings,
      rootId,
    } = await new Promise<
      AuthTokenDetails & { expectedAuthorizationError?: boolean }
    >(async (res) => {
      try {
        const auth = await this._runWithChannelEgress(egressIntegration, () =>
          integrationProvider.authenticate(
            {
              code: body.code,
              codeVerifier: getCodeVerifier,
              refresh: body.refresh,
            },
            authClientInformation
          )
        );

        if (typeof auth === 'string') {
          return res({
            error: auth,
            expectedAuthorizationError: true,
            accessToken: '',
            id: '',
            name: '',
            picture: '',
            username: '',
            additionalSettings: [],
          });
        }

        if (refresh && integrationProvider.reConnect) {
          this._logger.log('reconnect');
          try {
            const newAuth = await this._runWithChannelEgress(
              egressIntegration,
              () =>
                integrationProvider.reConnect!(
                  auth.id,
                  refresh,
                  auth.accessToken
                )
            );
            return res({ ...newAuth, refreshToken: body.refresh });
          } catch (err: any) {
            return res({
              error: redactError(err?.message || String(err), 500),
              accessToken: '',
              id: '',
              name: '',
              picture: '',
              username: '',
              additionalSettings: [],
            });
          }
        }

        return res(auth);
      } catch (err) {
        if (err instanceof NotEnoughScopes) {
          return res({
            error: redactError(err.message, 500),
            expectedAuthorizationError: err.expected,
            accessToken: '',
            id: '',
            name: '',
            picture: '',
            username: '',
            additionalSettings: [],
          });
        }

        let providerMessage: string | undefined;
        const providerJson = (err as { json?: unknown })?.json;
        if (
          (integration === 'instagram-standalone' || integration === 'instagram') &&
          typeof providerJson === 'string'
        ) {
          providerMessage = instagramOAuthErrorDetail(providerJson);
        }

        this._logger.warn(
          `social-connect authentication failed: provider=${integration} organization=${org.id} providerConfig=${
            providerConfigId || 'platform'
          } expected=${Boolean(providerMessage)} detail=${
            providerMessage ||
            redactError((err as Error)?.message || String(err), 500)
          }`
        );

        return res({
          error: providerMessage || 'Authentication failed',
          expectedAuthorizationError: Boolean(providerMessage),
          accessToken: '',
          id: '',
          name: '',
          picture: '',
          username: '',
          additionalSettings: [],
        });
      }
    });

    if (error) {
      throw new NotEnoughScopes(error, expectedAuthorizationError === true);
    }

    if (!id) {
      throw new NotEnoughScopes('Invalid API key');
    }

    if (refresh && String(id) !== String(refresh)) {
      throw new NotEnoughScopes(
        'Please refresh the channel that needs to be refreshed'
      );
    }

    // A refresh or a plain re-add of the same account goes through the upsert's
    // update branch, which must keep the row's stored pin instead of repinning
    // it to the credential source's version (the env app's `v1` default in
    // particular). Only a brand-new row takes the credential source's version.
    const pinnedProviderVersion =
      await this._integrationService.getProviderVersion(org.id, String(id));

    let validName = name;
    if (!validName) {
      if (username) {
        validName = username.split('.')[0] ?? username;
      } else {
        validName = `Channel_${String(id).slice(0, 8)}`;
      }
    }

    if (
      billingEnabled() &&
      org.isTrailing &&
      (await this._integrationService.checkPreviousConnections(
        org.id,
        String(id)
      ))
    ) {
      throw new HttpException('', 412);
    }

    const createUpdate =
      await this._integrationService.createOrUpdateIntegration(
        additionalSettings,
        !!integrationProvider.oneTimeToken,
        org.id,
        validName.trim(),
        picture,
        'social',
        String(id),
        integration,
        accessToken,
        refreshToken,
        expiresIn,
        username,
        refresh ? false : integrationProvider.isBetweenSteps,
        body.refresh,
        +body.timezone,
        details
          ? AuthService.fixedEncryption(details)
          : integrationProvider.customFields
          ? AuthService.fixedEncryption(
              Buffer.from(body.code, 'base64').toString()
            )
          : integrationProvider.isChromeExtension
          ? AuthService.fixedEncryption(
              Buffer.from(body.code, 'base64').toString()
            )
          : undefined,
        providerConfigId || undefined,
        pinnedProviderVersion ?? (clientInformation as any)?.version ?? 'v1',
        rootId ? String(rootId) : undefined
      );

    if (!createUpdate) {
      throw new HttpException('Integration not found', 404);
    }

    // A new (or re-connected) channel must show up in the composer/calendar
    // immediately — otherwise the 60s list cache serves a stale list and the
    // user thinks the connect failed.
    await this._integrationManager.invalidateIntegrationListCache(org.id);

    this._refreshIntegrationService
      .startRefreshWorkflow(org.id, createUpdate.id, integrationProvider)
      .catch((err) => {
        this._logger.warn((err as Error)?.message ?? String(err));
      });

    // Campaign-scoped connect/invite: if this connection was initiated from a
    // campaign, auto-tag the new channel onto it. Non-fatal — a tagging failure
    // must never break the channel connect.
    const campaignId = await ioRedis.get(`campaign:${body.state}`);
    if (campaignId) {
      await ioRedis.del(`campaign:${body.state}`);
      try {
        await this._campaignTagService.tagItem(
          org.id,
          campaignId,
          undefined,
          'channel',
          createUpdate.id
        );
      } catch (err) {
        this._logger.warn(
          `Failed to tag channel to campaign: ${(err as Error)?.message ?? String(err)}`
        );
      }
    }

    // Fetch pages if this is a two-step provider and not a refresh
    let pages: any[] = [];
    if (integrationProvider.isBetweenSteps && !refresh) {
      try {
        // Check which method the provider uses (pages or companies)
        const fetchMethod =
          'pages' in integrationProvider
            ? 'pages'
            : 'companies' in integrationProvider
            ? 'companies'
            : null;

        if (fetchMethod) {
          pages = await this._runWithChannelEgress(createUpdate, () =>
            // @ts-ignore - dynamic method call
            integrationProvider[fetchMethod](accessToken)
          );
        }
      } catch (err) {
        this._logger.warn(
          `Failed to fetch pages: ${redactError(
            (err as Error)?.message ?? String(err),
            500
          )}`
        );
      }
    }

    const webhookUrl = await ioRedis.get(`webhookUrl:${body.state}`);
    if (webhookUrl) {
      try {
        await safeFetch(webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            params: AuthService.signJWT({
              apiKey: org.id,
            }),
          }),
        });
      } catch (err) {}

      await ioRedis.del(`webhookUrl:${body.state}`);
    }

    let returnURL = await ioRedis.get(`redirect:${body.state}`);
    if (returnURL) {
      await ioRedis.del(`redirect:${body.state}`);
      if (!isAllowedReturnUrl(returnURL)) {
        returnURL = undefined;
      }
    }

    const extensionToken = integrationProvider.isChromeExtension
      ? AuthService.signJWT({
          integrationId: createUpdate.id,
          organizationId: org.id,
          internalId: String(id),
          provider: integration,
        })
      : undefined;

    // Never leak stored credentials (signed/encrypted secrets) back to the
    // caller. These columns hold the integration access token, refresh token
    // and encrypted custom instance details and must stay server-side.
    const {
      token: _token,
      refreshToken: _refreshToken,
      customInstanceDetails: _customInstanceDetails,
      ...safeIntegration
    } = createUpdate as any;

    return {
      ...safeIntegration,
      providerName: this._integrationManager.getSocialProviderName(integration),
      onboarding: onboarding === 'true',
      pages,
      ...(returnURL ? { returnURL } : {}),
      ...(extensionToken ? { extensionToken } : {}),
    };
  }

  @Post('/public/provider/:id/connect')
  @UsePipes(new ValidationPipe({ whitelist: false }))
  async saveProviderPage(@Param('id') id: string, @Body() body: SaveProviderPageDto) {
    if (!body?.state) {
      throw new BadRequestException('Invalid or expired state');
    }

    const organization = await ioRedis.get(`organization:${body.state}`);
    if (!organization) {
      throw new BadRequestException('Invalid or expired state');
    }

    const org = await this._organizationService.getOrgById(organization);

    return this._integrationService.saveProviderPage(org.id, id, body);
  }

  @Post('/extension-refresh')
  async extensionRefreshCookies(
    @Body() body: ExtensionRefreshDto
  ) {
    let payload: any;
    try {
      payload = AuthService.verifyJWT(body.jwt);
    } catch {
      throw new HttpException('Invalid token', 401);
    }

    const { integrationId, organizationId, internalId, provider } = payload;
    if (!integrationId || !organizationId || !internalId || !provider) {
      throw new HttpException('Invalid token payload', 400);
    }

    const integration = await this._integrationService.getIntegrationById(
      organizationId,
      integrationId
    );
    if (
      !integration ||
      integration.deletedAt ||
      integration.internalId !== internalId
    ) {
      throw new HttpException('Integration not found', 404);
    }

    // This refreshes an already-connected channel: resolve the stored provider
    // version without the new-connection enablement gate, matching the other
    // token-refresh paths. Skool has no env app, so the gated lookup would 404
    // before authenticate ever ran.
    const integrationProvider =
      this._integrationManager.getSocialIntegrationUnchecked(
        integration.providerIdentifier,
        integration.providerVersion
      );
    if (!integrationProvider) {
      throw new HttpException('Integration not found', 404);
    }
    if (!integrationProvider.isChromeExtension) {
      throw new HttpException('Not a Chrome extension integration', 400);
    }

    const clientInformation = await this._integrationManager.requireClientInformation(
      provider,
      integration.organizationId
    ).catch(() => undefined);

    const authResult = await this._runWithChannelEgress(integration, () =>
      integrationProvider.authenticate(
        {
          code: body.cookies,
          codeVerifier: '',
        },
        clientInformation
      )
    );

    if (typeof authResult === 'string') {
      throw new HttpException(authResult, 400);
    }

    if (String(authResult.id) !== String(integration.internalId)) {
      await this._integrationService.refreshNeeded(
        organizationId,
        integrationId
      );
      return { success: false, reason: 'account_mismatch' };
    }

    // A channel flagged refreshNeeded is dead until re-authorized; fresh
    // extension cookies are that user re-auth. Omit the refresh-only target id
    // so the write takes the locked admission path that clears the flag, like
    // an OAuth reconnect. Live channels keep the refresh-only id so a
    // concurrent delete/rename stays a no-op.
    const updated = await this._integrationService.createOrUpdateIntegration(
      undefined,
      false,
      organizationId,
      integration.name,
      undefined,
      'social',
      integration.internalId,
      integration.providerIdentifier,
      authResult.accessToken,
      '',
      authResult.expiresIn,
      undefined,
      false,
      undefined,
      undefined,
      AuthService.fixedEncryption(
        Buffer.from(body.cookies, 'base64').toString()
      ),
      undefined,
      integration.providerVersion ?? undefined,
      undefined,
      integration.refreshNeeded ? undefined : integration.id
    );

    if (!updated) {
      return { success: false };
    }

    return { success: true };
  }
}
