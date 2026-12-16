import {
  ProviderModule,
  ProviderRuntimeContext,
  AuthCapability,
  AuthUserInfo,
} from '@postmill-ai/provider-kernel';
import { NeynarAPIClient } from '@neynar/nodejs-sdk';

import { metadata as providerMetadata } from './metadata';
// Self-contained kernel auth module for Farcaster (Neynar) login. Lives in the
// `wrapcast` package (which also ships the Farcaster social adapter) but the auth
// providerId is `farcaster` to match the Prisma Provider enum. The legacy
// apps/backend farcaster.provider.ts is kept for the PROVIDER_KERNEL=legacy
// decorator path. DB config (Neynar API key in clientId) is read via the
// AuthProviderRepository the AuthProviderManager passes through ctx.extras.

interface AuthProviderConfigRow {
  enabled?: boolean | null;
  clientId?: string | null;
}

interface AuthProviderRepoLike {
  findByProvider(
    provider: string,
    version?: string,
  ): Promise<AuthProviderConfigRow | null>;
}

/**
 * Neynar answers a lookup for an unknown or malformed `signer_uuid` with a
 * 4xx. That is an unverifiable caller, not a Postmill failure: callers fail
 * closed so the login endpoints answer 400 (KAN-1602). A rejected API key
 * (401), plan or credit limit (402/403) or rate limit (429) is Postmill's own
 * failure, so it propagates with server and network failures instead of
 * masquerading as an invalid signer.
 */
const NEYNAR_ACCOUNT_STATUSES = new Set([401, 402, 403, 429]);
function isNeynarClientError(error: unknown): boolean {
  const status = (error as { response?: { status?: unknown } })?.response
    ?.status;
  return (
    typeof status === 'number' &&
    status >= 400 &&
    status < 500 &&
    !NEYNAR_ACCOUNT_STATUSES.has(status)
  );
}

async function resolveApiKey(ctx: ProviderRuntimeContext): Promise<string> {
  const repo = (ctx.extras as { authProviderRepo?: AuthProviderRepoLike })
    ?.authProviderRepo;
  if (repo) {
    try {
      const db = await repo.findByProvider('FARCASTER');
      if (db?.enabled && db.clientId) {
        const apiKey = await ctx.encryption.decrypt(db.clientId);
        if (apiKey) {
          return apiKey;
        }
      }
    } catch {
      // fall through to env
    }
  }

  const apiKey = process.env.NEYNAR_SECRET_KEY || '';
  if (!apiKey) {
    throw new Error('Farcaster auth provider is not configured');
  }
  return apiKey;
}

class FarcasterAuthCapability implements AuthCapability {
  private _client: NeynarAPIClient | undefined;

  constructor(private readonly ctx: ProviderRuntimeContext) {}

  private async getClient(): Promise<NeynarAPIClient> {
    if (!this._client) {
      const apiKey = await resolveApiKey(this.ctx);
      this._client = new NeynarAPIClient({ apiKey });
    }
    return this._client;
  }

  generateLink(): string {
    return '';
  }

  async getToken(code: string): Promise<string> {
    // A callback payload is attacker-controlled: non-base64/non-JSON input,
    // JSON null/primitives and objects missing the callback identity fields
    // must fail closed as '' (a recoverable 400 in checkExists), never escape
    // as a SyntaxError/TypeError/500 to Sentry (KAN-1522).
    let payload: unknown;
    try {
      payload = JSON.parse(Buffer.from(code, 'base64').toString());
    } catch {
      return '';
    }

    // JSON.parse accepts `null` and primitives; reading fields off those would
    // throw a TypeError (another 500). Only an object can carry the fields.
    if (!payload || typeof payload !== 'object') {
      return '';
    }

    const { fid, signer_uuid } = payload as {
      fid?: unknown;
      signer_uuid?: unknown;
    };
    if (
      fid === undefined ||
      fid === null ||
      typeof signer_uuid !== 'string' ||
      !signer_uuid.trim()
    ) {
      return '';
    }

    const client = await this.getClient();
    let status: Awaited<ReturnType<typeof client.lookupSigner>>;
    try {
      status = await client.lookupSigner({ signerUuid: signer_uuid });
    } catch (error) {
      // An unknown/non-UUID signer is a recoverable 400, not a 500.
      if (isNeynarClientError(error)) {
        return '';
      }
      throw error;
    }
    return status.status === 'approved' ? signer_uuid : '';
  }

  async getUser(providerToken: string): Promise<AuthUserInfo | false> {
    // Fail closed: a missing or unapproved signer has no identity. Returning a
    // truthy { id: '', email: '' } here resolved to one shared account that
    // anyone could log into (KAN-1332).
    if (!providerToken) {
      return false;
    }

    const client = await this.getClient();
    let status: Awaited<ReturnType<typeof client.lookupSigner>>;
    try {
      status = await client.lookupSigner({ signerUuid: providerToken });
    } catch (error) {
      // An unknown/non-UUID signer is a recoverable 400, not a 500.
      if (isNeynarClientError(error)) {
        return false;
      }
      throw error;
    }
    // An approved signer without an fid would otherwise mint the shared
    // `farcaster_undefined` identity (Neynar types fid as optional).
    if (
      status.status !== 'approved' ||
      status.fid === undefined ||
      status.fid === null
    ) {
      return false;
    }

    const { display_name, displayName } = status as typeof status & {
      display_name?: string;
      displayName?: string;
    };

    return {
      id: String('farcaster_' + status.fid),
      email: String('farcaster_' + status.fid),
      // Farcaster identities have no inbox at all — never verified.
      emailVerified: false,
      name: display_name || displayName || null,
    };
  }

  async postRegistration(): Promise<void> {}
}

export const wrapcastAuthModule: ProviderModule<any, any> = {
  metadata: providerMetadata,
  manifest: {
    domain: 'auth',
    providerId: 'farcaster',
    version: 'v1',
    displayName: 'Farcaster',
    status: 'active',
    credentialFields: [],
    capabilities: {},
    authType: 'oauth2',
  },
  create: (ctx) => new FarcasterAuthCapability(ctx),
};
