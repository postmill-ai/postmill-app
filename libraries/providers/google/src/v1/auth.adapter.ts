import {
  ProviderModule,
  ProviderRuntimeContext,
  AuthCapability,
  AuthUserInfo,
} from '@postmill-ai/provider-kernel';
import { google } from 'googleapis';
import { randomBytes } from 'crypto';
import {
  buildOAuthState,
  claimOAuthState,
  OAuthLoginStateError,
  OAuthStateRedis,
  parseOAuthState,
  storeOAuthState,
} from '@postmill-ai/helpers/auth/oauth.state';

import { metadata as providerMetadata } from './auth.metadata';

// S-17 / known proxy gap: the googleapis SDK creates its own Gaxios/OAuth2 HTTP
// clients and does not expose a hook that accepts an undici Dispatcher. The
// per-channel VPN dispatcher used by SocialAbstract.fetch() (via
// getVpnDispatcher()) therefore cannot be applied to Google OAuth token or
// userinfo calls. The hosts are fixed first-party Google endpoints, so SSRF risk
// is low; the gap is specifically per-channel VPN egress. Closing it would
// require a custom Gaxios adapter/fetchImplementation that translates
// GaxiosOptions into undici requests with the active dispatcher.

// Self-contained kernel auth module for Google (YouTube) OAuth login. Mirrors
// the legacy apps/backend google.provider.ts DB-first → env-fallback precedence;
// the legacy class is kept for the PROVIDER_KERNEL=legacy decorator path. DB
// config is read via the AuthProviderRepository the AuthProviderManager passes
// through ctx.extras (so this library never imports apps/backend).

interface AuthProviderConfigRow {
  enabled?: boolean | null;
  clientId?: string | null;
  clientSecret?: string | null;
}

interface AuthProviderRepoLike {
  findByProvider(
    provider: string,
    version?: string,
  ): Promise<AuthProviderConfigRow | null>;
}

const defaultRedirect = () =>
  `${process.env.FRONTEND_URL}/integrations/social/youtube`;

function redisFrom(ctx: ProviderRuntimeContext): OAuthStateRedis {
  const redis = (ctx.extras as { redis?: OAuthStateRedis })?.redis;
  if (!redis) {
    throw new Error('Google auth provider requires Redis (login state store)');
  }
  return redis;
}

async function resolveConfig(ctx: ProviderRuntimeContext): Promise<{
  clientId: string;
  clientSecret: string;
}> {
  const repo = (ctx.extras as { authProviderRepo?: AuthProviderRepoLike })
    ?.authProviderRepo;
  if (repo) {
    try {
      const db = await repo.findByProvider('GOOGLE');
      if (db?.enabled && db.clientId && db.clientSecret) {
        return {
          clientId: await ctx.encryption.decrypt(db.clientId),
          clientSecret: await ctx.encryption.decrypt(db.clientSecret),
        };
      }
    } catch {
      // fall through to env
    }
  }

  const clientId = process.env.YOUTUBE_CLIENT_ID || '';
  const clientSecret = process.env.YOUTUBE_CLIENT_SECRET || '';
  if (!clientId || !clientSecret) {
    throw new Error('Google auth provider is not configured');
  }
  return { clientId, clientSecret };
}

class GoogleAuthCapability implements AuthCapability {
  constructor(private readonly ctx: ProviderRuntimeContext) {}

  private async makeClient(redirectUri: string) {
    const { clientId, clientSecret } = await resolveConfig(this.ctx);
    return new google.auth.OAuth2({ clientId, clientSecret, redirectUri });
  }

  async generateLink(query?: { redirect_uri?: string }): Promise<string> {
    const redirectUri = query?.redirect_uri || defaultRedirect();
    const client = await this.makeClient(redirectUri);
    // Per-attempt random state, remembered server-side so only this login can
    // redeem it once. The signed-out frontend proxy treats a tagged state as a
    // login callback (vs. a channel-connect callback).
    const nonce = randomBytes(16).toString('base64url');
    await storeOAuthState(redisFrom(this.ctx), 'GOOGLE', nonce);
    return client.generateAuthUrl({
      access_type: 'online',
      prompt: 'consent',
      state: buildOAuthState('GOOGLE', nonce),
      redirect_uri: redirectUri,
      scope: [
        'https://www.googleapis.com/auth/userinfo.profile',
        'https://www.googleapis.com/auth/userinfo.email',
      ],
    });
  }

  async getToken(
    code: string,
    redirectUri?: string,
    state?: string
  ): Promise<string> {
    // Fail closed before resolving credentials or calling the token endpoint:
    // a missing, forged, reused, expired, or other-provider state is never
    // exchanged.
    const parsed = parseOAuthState(state);
    if (!parsed || parsed.provider !== 'GOOGLE') {
      throw new OAuthLoginStateError(
        'Google login state is missing or belongs to another provider — restart the login'
      );
    }
    if (
      !(await claimOAuthState(redisFrom(this.ctx), 'GOOGLE', parsed.nonce))
    ) {
      throw new OAuthLoginStateError(
        'Google login state was not issued by this server or has expired — restart the login'
      );
    }
    const client = await this.makeClient(redirectUri || defaultRedirect());
    const { tokens } = await client.getToken(code);
    return tokens.access_token!;
  }

  async getUser(providerToken: string): Promise<AuthUserInfo> {
    const client = await this.makeClient(defaultRedirect());
    client.setCredentials({ access_token: providerToken });
    const { data } = await google
      .oauth2({ version: 'v2', auth: client })
      .userinfo.get();

    return {
      id: data.id!,
      email: data.email!,
      emailVerified: data.verified_email === true,
      picture: data.picture || null,
      name: data.name || null,
    };
  }

  async postRegistration(): Promise<void> {}
}

export const googleAuthModule: ProviderModule<any, any> = {
  metadata: providerMetadata,
  manifest: {
    domain: 'auth',
    providerId: 'google',
    version: 'v1',
    displayName: 'Google',
    status: 'active',
    credentialFields: [],
    capabilities: {},
    authType: 'oauth2',
  },
  create: (ctx) => new GoogleAuthCapability(ctx),
};
