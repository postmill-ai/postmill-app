import { randomBytes } from 'crypto';
import { metadata as providerMetadata } from './metadata';
import {
  ProviderModule,
  ProviderRuntimeContext,
  AuthCapability,
  AuthUserInfo,
} from '@postmill-ai/provider-kernel';
import {
  buildOAuthState,
  claimOAuthState,
  OAuthLoginStateError,
  OAuthStateRedis,
  parseOAuthState,
  storeOAuthState,
} from '@postmill-ai/helpers/auth/oauth.state';

// Self-contained kernel auth module for GitHub OAuth login.
//
// The legacy class (apps/backend/.../auth/providers/github.provider.ts) is kept
// for the PROVIDER_KERNEL=legacy decorator path; this package re-implements the
// same logic against the kernel AuthCapability contract so a library never
// imports apps/backend. DB-config precedence is preserved by reading the
// AuthProviderRepository the AuthProviderManager passes through ctx.extras.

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

function redisFrom(ctx: ProviderRuntimeContext): OAuthStateRedis {
  const redis = (ctx.extras as { redis?: OAuthStateRedis })?.redis;
  if (!redis) {
    throw new Error('GitHub auth provider requires Redis (login state store)');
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
      const db = await repo.findByProvider('GITHUB');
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

  const clientId = process.env.GITHUB_CLIENT_ID || '';
  const clientSecret = process.env.GITHUB_CLIENT_SECRET || '';
  if (!clientId || !clientSecret) {
    throw new Error('GitHub auth provider is not configured');
  }
  return { clientId, clientSecret };
}

class GithubAuthCapability implements AuthCapability {
  constructor(private readonly ctx: ProviderRuntimeContext) {}

  async generateLink(): Promise<string> {
    const { clientId } = await resolveConfig(this.ctx);
    // GitHub and generic OIDC share the /settings redirect URI, so the
    // provider otherwise has to be inferred from env flags at the callback.
    // Tag the state and remember its nonce so only GitHub can redeem it, once.
    const nonce = randomBytes(16).toString('base64url');
    await storeOAuthState(redisFrom(this.ctx), 'GITHUB', nonce);
    const state = buildOAuthState('GITHUB', nonce);
    return `https://github.com/login/oauth/authorize?client_id=${clientId}&scope=user:email&state=${encodeURIComponent(state)}&redirect_uri=${encodeURIComponent(
      `${process.env.FRONTEND_URL}/settings`,
    )}`;
  }

  async getToken(
    code: string,
    _redirectUri?: string,
    state?: string
  ): Promise<string> {
    // Fail closed before resolving credentials or calling the token endpoint:
    // a missing, untagged, forged, reused, or other-provider state is never
    // exchanged. The nonce claim is atomic (GETDEL), so a replay loses.
    const parsed = parseOAuthState(state);
    if (!parsed || parsed.provider !== 'GITHUB') {
      throw new OAuthLoginStateError(
        'GitHub login state is missing or belongs to another provider — restart the login'
      );
    }
    if (!(await claimOAuthState(redisFrom(this.ctx), 'GITHUB', parsed.nonce))) {
      throw new OAuthLoginStateError(
        'GitHub login state was not issued by this server or has expired — restart the login'
      );
    }
    const { clientId, clientSecret } = await resolveConfig(this.ctx);
    const { access_token } = await (
      await this.ctx.fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          client_id: clientId,
          client_secret: clientSecret,
          code,
          redirect_uri: `${process.env.FRONTEND_URL}/settings`,
        }),
      })
    ).json();

    return access_token;
  }

  async getUser(access_token: string): Promise<AuthUserInfo> {
    const [userData, emailsData] = await Promise.all([
      (
        await this.ctx.fetch('https://api.github.com/user', {
          headers: { Authorization: `token ${access_token}` },
        })
      ).json(),
      (
        await this.ctx.fetch('https://api.github.com/user/emails', {
          headers: { Authorization: `token ${access_token}` },
        })
      ).json(),
    ]);

    const emails = Array.isArray(emailsData)
      ? (emailsData as { email?: string; primary?: boolean; verified?: boolean }[])
      : [];
    // Prefer a verified address (and a primary one among those) so the account
    // is created on an address GitHub has actually proven. `emails[0]` is not
    // necessarily verified — it can be an unconfirmed address the user added.
    const chosen =
      emails.find((entry) => entry.primary && entry.verified) ||
      emails.find((entry) => entry.verified) ||
      emails.find((entry) => entry.primary) ||
      emails[0];

    return {
      email: chosen?.email,
      emailVerified: chosen?.verified === true,
      id: String(userData.id),
      picture: userData.avatar_url || null,
      name: userData.name || userData.login || null,
    };
  }

  async postRegistration(): Promise<void> {}
}

export const githubAuthModule: ProviderModule<any, any> = {
  metadata: providerMetadata,
  manifest: {
    domain: 'auth',
    providerId: 'github',
    version: 'v1',
    displayName: 'GitHub',
    status: 'active',
    credentialFields: [],
    capabilities: {},
    authType: 'oauth2',
  },
  create: (ctx) => new GithubAuthCapability(ctx),
};
