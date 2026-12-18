import { Inject, Injectable } from '@nestjs/common';
import { AuthProviderAbstract } from '@postmill-ai/backend/services/auth/providers.interface';
import {
  ProviderKernel,
  DEFAULT_VERSION,
} from '@postmill-ai/provider-kernel';
import { PROVIDER_KERNEL } from '@postmill-ai/nestjs-libraries/providers/providers.module';
import { RuntimeContextFactory } from '@postmill-ai/nestjs-libraries/providers/runtime-context.factory';
import { AuthProviderRepository } from '@postmill-ai/nestjs-libraries/database/prisma/auth-providers/auth-provider.repository';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import { billingEnabled } from '@postmill-ai/helpers/billing/payments.env';

@Injectable()
export class AuthProviderManager {
  constructor(
    @Inject(PROVIDER_KERNEL) private _kernel: ProviderKernel,
    private _runtimeContext: RuntimeContextFactory,
    private _authProviderRepo: AuthProviderRepository
  ) {}

  // Latest-active kernel version + status for an auth provider. Degrades to
  // v1/active when the auth domain has no kernel module registered for this
  // provider yet.
  private _versionInfo(provider: string): {
    version: string;
    status: string;
  } {
    const providerId = provider.toLowerCase();
    const latest = this._kernel.latestActive('auth', providerId);
    if (latest) {
      return {
        version: latest.manifest.version,
        status: latest.manifest.status,
      };
    }
    const manifests = this._kernel.versions('auth', providerId);
    if (manifests.length > 0) {
      const manifest = manifests[manifests.length - 1];
      return { version: manifest.version, status: manifest.status };
    }
    return { version: DEFAULT_VERSION, status: 'active' };
  }

  /**
   * The providers a deployment can actually authenticate with from env alone.
   *
   * Mirrors the adapters' env resolution
   * (libraries/providers/<id>/src/v1/auth.adapter.ts): a provider is offered
   * only when the complete env credential set its resolver requires is
   * present. Never key on IS_GENERAL — that flag marks the hosted build, not
   * whether a provider is configured at the platform level.
   *
   * Shared by `getProviders` (advertising) and `isConfigured` (request
   * admission) so the two can never drift.
   */
  private _envProviders(): { provider: string; displayName: string }[] {
    const providers: { provider: string; displayName: string }[] = [];

    if (
      process.env.POSTMILL_GENERIC_OAUTH === 'true' &&
      process.env.POSTMILL_OAUTH_CLIENT_ID &&
      process.env.POSTMILL_OAUTH_CLIENT_SECRET &&
      process.env.POSTMILL_OAUTH_AUTH_URL &&
      process.env.POSTMILL_OAUTH_TOKEN_URL &&
      process.env.POSTMILL_OAUTH_USERINFO_URL
    ) {
      providers.push({
        provider: 'GENERIC',
        displayName:
          process.env.NEXT_PUBLIC_POSTMILL_OAUTH_DISPLAY_NAME || 'OIDC',
      });
    }

    if (process.env.YOUTUBE_CLIENT_ID && process.env.YOUTUBE_CLIENT_SECRET) {
      providers.push({ provider: 'GOOGLE', displayName: 'Google' });
    }

    if (process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET) {
      providers.push({ provider: 'GITHUB', displayName: 'GitHub' });
    }

    // Farcaster login needs both halves: NEYNAR_CLIENT_ID drives the
    // frontend Neynar widget, NEYNAR_SECRET_KEY lets the backend adapter
    // resolve signer status. NEYNAR_CLIENT_ID alone is the channel-posting
    // client id and cannot verify a login (KAN-1499).
    if (process.env.NEYNAR_CLIENT_ID && process.env.NEYNAR_SECRET_KEY) {
      providers.push({ provider: 'FARCASTER', displayName: 'Farcaster' });
    }

    // NOTE: Wallet's env gate is a billing var, not a wallet-auth config —
    // known misalignment, out of scope for the phantom-provider fix.
    if (billingEnabled()) {
      providers.push({ provider: 'WALLET', displayName: 'Wallet' });
    }

    // Dual-use channel OAuth apps: a platform's social-channel env credentials
    // double as SSO login when its <CHANNEL>_SSO_ENABLED flag is set.
    if (
      process.env.FACEBOOK_SSO_ENABLED === 'true' &&
      process.env.FACEBOOK_APP_ID &&
      process.env.FACEBOOK_APP_SECRET
    ) {
      providers.push({ provider: 'FACEBOOK', displayName: 'Facebook' });
    }

    // X is the exception to dual-use: OAuth 2.0 login needs the app's separate
    // "OAuth 2.0 Client ID and Client Secret" (X_CLIENT_ID / X_CLIENT_SECRET),
    // not the OAuth 1.0a consumer key pair the channel adapter posts with.
    if (
      process.env.X_SSO_ENABLED === 'true' &&
      process.env.X_CLIENT_ID &&
      process.env.X_CLIENT_SECRET
    ) {
      providers.push({ provider: 'X', displayName: 'X' });
    }

    if (
      process.env.LINKEDIN_SSO_ENABLED === 'true' &&
      process.env.LINKEDIN_CLIENT_ID &&
      process.env.LINKEDIN_CLIENT_SECRET
    ) {
      providers.push({ provider: 'LINKEDIN', displayName: 'LinkedIn' });
    }

    // Apple is a standalone login-only provider (no channel app dual-use).
    // Apple has no static client secret — the adapter mints an ES256 JWT from
    // the Team ID / Key ID / .p8 private key, so the gate needs all four.
    if (
      process.env.APPLE_SSO_ENABLED === 'true' &&
      process.env.APPLE_CLIENT_ID &&
      process.env.APPLE_TEAM_ID &&
      process.env.APPLE_KEY_ID &&
      process.env.APPLE_PRIVATE_KEY
    ) {
      providers.push({ provider: 'APPLE', displayName: 'Apple' });
    }

    return providers;
  }

  /**
   * Compose the public list of enabled login providers.
   *
   * LOCAL is always present. The env-derived list advertises a provider only
   * when its full env credential set is actually present, so the login page
   * never advertises a provider whose adapter cannot resolve. Enabled
   * DB-backed configs (AuthProviderConfig) are then overlaid: DB wins per
   * provider key (DB displayName preferred), while env-only providers stay
   * listed.
   */
  async getProviders() {
    const dbProviders = await this._authProviderRepo.list();
    const enabledFromDb = dbProviders.filter((p) => p.enabled);

    const providers: {
      provider: string;
      displayName: string;
      version: string;
      status: string;
    }[] = [
      { provider: 'LOCAL', displayName: 'Email', ...this._versionInfo('LOCAL') },
      ...this._envProviders().map((p) => ({
        ...p,
        ...this._versionInfo(p.provider),
      })),
    ];

    // Overlay enabled DB-backed configs: DB wins per provider key (DB
    // displayName preferred), env-only providers stay listed.
    for (const p of enabledFromDb) {
      const entry = {
        provider: p.provider,
        displayName:
          p.displayName ||
          (p.provider === 'GENERIC'
            ? process.env.NEXT_PUBLIC_POSTMILL_OAUTH_DISPLAY_NAME || 'OIDC'
            : p.provider.charAt(0) + p.provider.slice(1).toLowerCase()),
        ...this._versionInfo(p.provider),
      };
      const existing = providers.findIndex((e) => e.provider === p.provider);
      if (existing > -1) {
        providers[existing] = entry;
      } else {
        providers.push(entry);
      }
    }

    return { providers };
  }

  /**
   * Whether this deployment can actually authenticate with `provider`.
   *
   * Kernel resolution alone is not admission: every auth module is registered
   * regardless of config, so without this check an unadvertised provider
   * (e.g. Farcaster on a deployment with no Neynar credentials) is reachable
   * through /auth/register and /auth/oauth/:provider/exists. A provider counts
   * as configured when it is LOCAL, when its env credential gate is satisfied,
   * or when an enabled DB config row exists — exactly the set `getProviders`
   * advertises, kept in lockstep via `_envProviders`.
   */
  async isConfigured(provider: string): Promise<boolean> {
    const providerId = String(provider).toUpperCase();
    if (providerId === 'LOCAL') {
      return true;
    }
    if (this._envProviders().some((p) => p.provider === providerId)) {
      return true;
    }
    const dbProviders = await this._authProviderRepo.list();
    return dbProviders.some((p) => p.provider === providerId && p.enabled);
  }

  /**
   * Resolve an auth provider adapter from the kernel.
   *
   * The AuthProviderRepository is forwarded via ctx.extras so package adapters
   * can preserve the DB-config-first -> env-fallback credential precedence;
   * ioRedis is forwarded for adapters that need it (e.g. the wallet nonce store).
   */
  getProvider(provider: string, version?: string): AuthProviderAbstract {
    const resolvedVersion = version ?? DEFAULT_VERSION;
    // Kernel provider ids are lowercase; callers pass the uppercase Prisma
    // Provider enum (e.g. GITHUB), so normalise before kernel lookups.
    const providerId = provider.toLowerCase();

    const mod = this._kernel.resolveForRead(
      'auth',
      providerId,
      resolvedVersion
    );
    const ctx = this._runtimeContext.build({
      extras: { authProviderRepo: this._authProviderRepo, redis: ioRedis },
    });
    return mod.create(ctx) as unknown as AuthProviderAbstract;
  }
}
