import {
  BadRequestException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { randomBytes, createHash } from 'crypto';
import { isAllowedReturnUrl } from '@postmill-ai/nestjs-libraries/security/return-url.validator';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import { OrgShortLinkSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/short-links/org-shortlink-settings.service';
import { shortLinkAccountFingerprint } from '@postmill-ai/nestjs-libraries/utils/account-fingerprint';

interface OAuthState {
  codeVerifier: string;
  redirectUri: string;
  identifier: string;
}

@Injectable()
export class ShortLinkOAuthService {
  constructor(
    private _orgShortLinkSettings: OrgShortLinkSettingsService,
  ) {}

  /**
   * Build an OAuth authorization URL for the given short-link provider.
   * Generates PKCE state/verifier/challenge, stores transient state in Redis,
   * and returns the URL + state.
   */
  async getOAuthUrl(
    orgId: string,
    identifier: string,
    redirectUri: string,
    version?: string,
  ): Promise<{ url: string; state: string }> {
    if (!isAllowedReturnUrl(redirectUri)) {
      throw new ForbiddenException('Invalid redirect URI');
    }

    const adapter = this._orgShortLinkSettings.requireAdapter(identifier, version);
    if (!adapter.oauth) {
      throw new ForbiddenException('Provider does not support OAuth');
    }

    // Resolve the same pinned version the org's config uses.
    const pinnedVersion =
      version ?? (await this._orgShortLinkSettings.getPinnedVersion(orgId, identifier));
    const resolvedAdapter = this._orgShortLinkSettings.requireAdapter(identifier, pinnedVersion);
    if (!resolvedAdapter.oauth) {
      throw new ForbiddenException('Provider does not support OAuth');
    }

    // B-1: load clientId/secret from extraConfig
    const cfg = await this._orgShortLinkSettings.getConfigForProvider(orgId, identifier);
    this._assertClientSettings(cfg?.extraConfig);

    // CSPRNG state + PKCE verifier
    const state = randomBytes(32).toString('base64url');
    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');

    // Store transient state in Redis, TTL 600s
    await ioRedis.set(
      `shortlink:oauth:${orgId}:${state}`,
      JSON.stringify({ codeVerifier, redirectUri, identifier }),
      'EX',
      600,
    );

    const url = resolvedAdapter.oauth.authorizeUrl(
      { orgId, credentials: {}, extraConfig: cfg?.extraConfig },
      state,
      redirectUri,
      codeChallenge,
    );

    return { url, state };
  }

  /**
   * Exchange an OAuth callback code for short-link credentials and persist them.
   * Validates state, redirect URI, and updates/creates the provider config.
   */
  async oauthCallback(
    orgId: string,
    identifier: string,
    code: string,
    state: string,
    redirectUri: string,
    version?: string,
  ): Promise<{ identifier: string; success: true }> {
    if (!isAllowedReturnUrl(redirectUri)) {
      throw new ForbiddenException('Invalid redirect URI');
    }

    const pinnedVersion =
      version ?? (await this._orgShortLinkSettings.getPinnedVersion(orgId, identifier));
    const adapter = this._orgShortLinkSettings.requireAdapter(identifier, pinnedVersion);
    if (!adapter.oauth) {
      throw new ForbiddenException('Provider does not support OAuth');
    }

    // Look up + delete the stored state (single-use)
    const key = `shortlink:oauth:${orgId}:${state}`;
    const storedRaw = await ioRedis.get(key);
    await ioRedis.del(key); // single-use
    if (!storedRaw) {
      throw new ForbiddenException('Invalid or expired OAuth state');
    }

    const stored = JSON.parse(storedRaw) as OAuthState;
    const { codeVerifier, redirectUri: storedRedirectUri, identifier: storedId } = stored;
    if (storedId !== identifier || storedRedirectUri !== redirectUri) {
      throw new ForbiddenException('OAuth state mismatch');
    }

    // B-1: load clientId/secret for exchange
    const cfg = await this._orgShortLinkSettings.getConfigForProvider(orgId, identifier);
    this._assertClientSettings(cfg?.extraConfig);

    const credentials = await adapter.oauth.exchangeCode(
      code,
      redirectUri,
      { orgId, credentials: {}, extraConfig: cfg?.extraConfig },
      codeVerifier,
    );

    // 0.3: an OAuth re-connect of an existing config is a rotation — update the
    // (active-preferred) row in place, recomputing the fingerprint for the new
    // tokens from the same inputs the manual save path uses (including the
    // row's current custom domain). `updateById` keeps the row's pinned version,
    // so re-authing a deprecated-pinned config still works (1.4 in-place
    // semantics); upsert stays for the first-ever connect.
    const existing = await this._orgShortLinkSettings.getExistingConfig(
      orgId,
      identifier,
    );
    if (existing) {
      await this._orgShortLinkSettings.updateById(
        orgId,
        existing.id,
        { credentials },
        identifier,
      );
      return { identifier, success: true };
    }

    await this._orgShortLinkSettings.upsert(orgId, identifier, {
      enabled: true,
      credentials,
      accountFingerprint: shortLinkAccountFingerprint(identifier, credentials),
      version: pinnedVersion,
    });

    return { identifier, success: true };
  }

  /**
   * OAuth authorize/token-exchange both need the saved client id and secret.
   * Never mint an authorize URL with an empty/stale client id: the pre-save
   * Connect flow used to do exactly that because the transient form values were
   * never sent to the backend.
   */
  private _assertClientSettings(
    extraConfig: Record<string, string> | undefined,
  ): void {
    const clientId =
      typeof extraConfig?.clientId === 'string'
        ? extraConfig.clientId.trim()
        : '';
    const clientSecret =
      typeof extraConfig?.clientSecret === 'string'
        ? extraConfig.clientSecret.trim()
        : '';
    if (!clientId || !clientSecret) {
      throw new BadRequestException(
        'Save the OAuth client ID and client secret before connecting',
      );
    }
  }
}
