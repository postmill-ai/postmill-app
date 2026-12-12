import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { AuthService } from '@postmill-ai/helpers/auth/auth.service';
import { safeFetch } from '@postmill-ai/nestjs-libraries/dtos/webhooks/safe.fetch';
import { EncryptionService } from '@postmill-ai/nestjs-libraries/encryption/encryption.service';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';
import { acquireLockWithOwner, releaseLock } from '@postmill-ai/nestjs-libraries/redis/redis-lock';
import { FederationService } from '@postmill-ai/nestjs-libraries/database/prisma/federation/federation.service';
import { TemplateStoreRepository } from '@postmill-ai/nestjs-libraries/database/prisma/template-store/template-store.repository';
import type { Organization, User } from '@prisma/client';

export const TEMPLATE_STORE_REGISTRATION_SCOPES = [
  'profile:read',
  'library:read',
  'templates:download',
  'templates:publish',
  'orders:read',
  'wallet:read',
  'wallet:spend',
] as const;
export const TEMPLATE_STORE_PAIRING_SCOPES = ['profile:read', 'templates:publish'] as const;
export const TEMPLATE_STORE_ORG_MISMATCH_DESCRIPTION =
  'This workspace does not match the Postmill organization you are signed in for';

const STATE_TTL_SECONDS = 600;
const stateKey = (state: string) => `template-store:oauth:${state}`;

interface Discovery {
  issuer: string;
  apiBase: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  revocationEndpoint: string;
  registrationEndpoint: string;
}

interface OAuthState {
  orgId: string;
  userId: string;
  verifier: string;
  returnTo: string;
}

const requiredString = (value: unknown) =>
  typeof value === 'string' && value.length > 0 ? value : null;

const loopbackHostname = (hostname: string) =>
  ['localhost', '127.0.0.1', '::1', '[::1]', 'host.docker.internal'].includes(
    hostname.toLowerCase()
  );

type PairingRow = NonNullable<Awaited<ReturnType<TemplateStoreRepository['findPairing']>>>;

@Injectable()
export class TemplateStoreService {
  private readonly _logger = new Logger(TemplateStoreService.name);
  private _registrationPromise: Promise<Awaited<ReturnType<TemplateStoreRepository['findRegistration']>>> | null = null;
  private readonly _refreshPromises = new Map<string, Promise<{ accessToken: string; pairing: PairingRow }>>();

  constructor(
    private readonly _repository: TemplateStoreRepository,
    private readonly _encryption: EncryptionService,
    private readonly _federation: FederationService
  ) {}

  storeOrigin() {
    const raw = process.env.TEMPLATE_STORE_URL || 'https://templates.postmill.ai';
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new BadRequestException('TEMPLATE_STORE_URL must be an absolute URL');
    }
    const loopback = loopbackHostname(parsed.hostname);
    if (
      parsed.username ||
      parsed.password ||
      parsed.hash ||
      (parsed.protocol !== 'https:' &&
        !(parsed.protocol === 'http:' && loopback)) ||
      (parsed.protocol === 'http:' &&
        process.env.NODE_ENV === 'production' &&
        process.env.ALLOW_LOOPBACK_PUBLIC_URL !== 'true')
    ) {
      throw new BadRequestException('TEMPLATE_STORE_URL must be a public HTTPS origin');
    }
    return parsed.origin;
  }

  callbackUrl() {
    const frontend = requiredString(process.env.FRONTEND_URL);
    if (!frontend) throw new BadRequestException('FRONTEND_URL is not configured');
    return `${frontend.replace(/\/+$/, '')}/settings/templates/callback`;
  }

  storePostmillCallback() {
    return `${this.storeOrigin()}/auth/callback/postmill`;
  }

  private softwareVersion() {
    if (process.env.NEXT_PUBLIC_VERSION) return process.env.NEXT_PUBLIC_VERSION.replace(/^v/, '');
    try {
      return readFileSync(resolve(process.cwd(), 'version.txt'), 'utf8').trim().replace(/^v/, '');
    } catch {
      return '0.0.0';
    }
  }

  private configuration() {
    const expected = this.storePostmillCallback();
    const trustedRedirect = this._federation.trustedRedirectUris().includes(expected);
    let installOrigin = '';
    let publicInstall = false;
    try {
      const frontend = new URL(requiredString(process.env.FRONTEND_URL) || '');
      installOrigin = frontend.origin;
      publicInstall = frontend.protocol === 'https:' && !loopbackHostname(frontend.hostname);
    } catch {
      // The status response exposes the configuration problem without throwing.
    }
    const storeIsLoopback = loopbackHostname(new URL(this.storeOrigin()).hostname);
    return {
      trustedRedirect,
      expectedStoreCallback: expected,
      installOrigin,
      installDiscoveryUrl: installOrigin ? `${installOrigin}/.well-known/postmill-identity` : '',
      publicInstall,
      reachabilityRequired: !storeIsLoopback && !publicInstall,
    };
  }

  async status(org: Organization) {
    const origin = this.storeOrigin();
    const stored = await this._repository.findPairing(org.id);
    const pairing = stored?.storeOrigin === origin ? stored : null;
    return {
      storeOrigin: origin,
      organization: { id: org.id, name: org.name },
      configuration: this.configuration(),
      pairing: pairing
        ? {
            accountId: pairing.storeAccountId,
            accountName: pairing.storeAccountName,
            scopes: pairing.scopes.split(/\s+/).filter(Boolean),
            needsRepair: pairing.needsRepair,
            repairReason: pairing.repairReason,
            connectedAt: pairing.createdAt,
          }
        : null,
    };
  }

  private storeFetch(url: string, init: Parameters<typeof safeFetch>[1] = {}) {
    const configured = new URL(this.storeOrigin());
    return safeFetch(url, {
      ...init,
      allowLoopbackHttp: configured.protocol === 'http:' && loopbackHostname(configured.hostname),
    });
  }

  private async discover(): Promise<Discovery> {
    const origin = this.storeOrigin();
    const [authResponse, resourceResponse] = await Promise.all([
      this.storeFetch(`${origin}/api/.well-known/oauth-authorization-server`),
      this.storeFetch(`${origin}/api/.well-known/oauth-protected-resource`),
    ]);
    if (!authResponse.ok || !resourceResponse.ok) {
      throw new BadGatewayException('The template store discovery documents could not be loaded');
    }
    const [auth, resource] = await Promise.all([
      authResponse.json() as Promise<Record<string, unknown>>,
      resourceResponse.json() as Promise<Record<string, unknown>>,
    ]);
    const discovery = {
      issuer: requiredString(auth.issuer),
      apiBase: requiredString(resource.resource),
      authorizationEndpoint: requiredString(auth.authorization_endpoint),
      tokenEndpoint: requiredString(auth.token_endpoint),
      revocationEndpoint: requiredString(auth.revocation_endpoint),
      registrationEndpoint: requiredString(auth.registration_endpoint),
    };
    if (Object.values(discovery).some((value) => !value)) {
      throw new BadGatewayException('The template store discovery documents are incomplete');
    }
    return discovery as Discovery;
  }

  private async ensureRegistration() {
    const origin = this.storeOrigin();
    const existing = await this._repository.findRegistration(origin);
    if (existing) return this.refreshRegistration(existing);
    if (this._registrationPromise) return this._registrationPromise;
    const promise = this.register(origin);
    this._registrationPromise = promise;
    try {
      return await promise;
    } finally {
      if (this._registrationPromise === promise) this._registrationPromise = null;
    }
  }

  private async register(origin: string) {
    const lockKey = `template-store:register:${createHash('sha256').update(origin).digest('hex').slice(0, 24)}`;
    const lock = await acquireLockWithOwner(lockKey, 120);
    if (!lock) {
      for (let attempt = 0; attempt < 20; attempt++) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 250));
        const winner = await this._repository.findRegistration(origin);
        if (winner) return winner;
      }
      throw new ServiceUnavailableException('Store registration is already in progress');
    }
    try {
      const raced = await this._repository.findRegistration(origin);
      if (raced) return raced;
      const discovery = await this.discover();
      const redirectUri = this.callbackUrl();
      const frontend = process.env.FRONTEND_URL!.replace(/\/+$/, '');
      const response = await this.storeFetch(discovery.registrationEndpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: `Postmill @ ${new URL(frontend).hostname}`,
          ...(loopbackHostname(new URL(frontend).hostname) ? {} : { client_uri: frontend }),
          redirect_uris: [redirectUri],
          software_id: 'postmill-app',
          software_version: this.softwareVersion(),
          scope: TEMPLATE_STORE_REGISTRATION_SCOPES.join(' '),
        }),
      });
      if (!response.ok) throw new BadGatewayException('The install could not be registered with the store');
      const body = await response.json() as Record<string, unknown>;
      const values = {
        clientId: requiredString(body.client_id),
        clientSecret: requiredString(body.client_secret),
        registrationToken: requiredString(body.registration_access_token),
        registrationClientUri: requiredString(body.registration_client_uri),
      };
      if (Object.values(values).some((value) => !value)) {
        throw new BadGatewayException('The store returned an incomplete client registration');
      }
      return await this._repository.createRegistration({
        ...discovery,
        storeOrigin: origin,
        clientId: values.clientId!,
        clientSecretEnc: AuthService.fixedEncryption(values.clientSecret!),
        registrationTokenEnc: AuthService.fixedEncryption(values.registrationToken!),
        registrationClientUri: values.registrationClientUri!,
        redirectUri,
        scopes: TEMPLATE_STORE_REGISTRATION_SCOPES.join(' '),
        softwareVersion: this.softwareVersion(),
      });
    } finally {
      await releaseLock(lockKey, lock);
    }
  }

  private async refreshRegistration(
    registration: NonNullable<Awaited<ReturnType<TemplateStoreRepository['findRegistration']>>>
  ) {
    const redirectUri = this.callbackUrl();
    const softwareVersion = this.softwareVersion();
    if (
      registration.redirectUri === redirectUri &&
      registration.softwareVersion === softwareVersion
    ) {
      return registration;
    }
    const response = await this.storeFetch(registration.registrationClientUri, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${AuthService.fixedDecryption(registration.registrationTokenEnc)}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        client_name: `Postmill @ ${new URL(process.env.FRONTEND_URL!).hostname}`,
        ...(loopbackHostname(new URL(process.env.FRONTEND_URL!).hostname) ? {} : { client_uri: process.env.FRONTEND_URL!.replace(/\/+$/, '') }),
        redirect_uris: [redirectUri],
        software_version: softwareVersion,
      }),
    });
    if (!response.ok) throw new BadGatewayException('The store client registration could not be updated');
    return this._repository.updateRegistration(registration.id, {
      issuer: registration.issuer,
      apiBase: registration.apiBase,
      authorizationEndpoint: registration.authorizationEndpoint,
      tokenEndpoint: registration.tokenEndpoint,
      revocationEndpoint: registration.revocationEndpoint,
      registrationEndpoint: registration.registrationEndpoint,
      registrationClientUri: registration.registrationClientUri,
      redirectUri,
      softwareVersion,
    });
  }

  async start(org: Organization, user: User, returnTo = '/settings/templates') {
    const configuration = this.configuration();
    if (!configuration.trustedRedirect || configuration.reachabilityRequired) {
      throw new BadRequestException({
        error: configuration.trustedRedirect ? 'install_unreachable' : 'configuration_required',
      });
    }
    try {
      const frontend = new URL(process.env.FRONTEND_URL!);
      const destination = new URL(returnTo, frontend);
      returnTo = destination.origin === frontend.origin
        ? `${destination.pathname}${destination.search}${destination.hash}`
        : '/settings/templates';
      if (!returnTo.startsWith('/') || returnTo.startsWith('//')) returnTo = '/settings/templates';
    } catch {
      returnTo = '/settings/templates';
    }
    const registration = await this.ensureRegistration();
    if (!registration) throw new ServiceUnavailableException('Store registration is unavailable');
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(64).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    await ioRedis.set(
      stateKey(state),
      JSON.stringify({ orgId: org.id, userId: user.id, verifier, returnTo } satisfies OAuthState),
      'EX',
      STATE_TTL_SECONDS
    );
    const url = new URL(registration.authorizationEndpoint);
    url.searchParams.set('client_id', registration.clientId);
    url.searchParams.set('redirect_uri', registration.redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('scope', TEMPLATE_STORE_PAIRING_SCOPES.join(' '));
    url.searchParams.set('state', state);
    url.searchParams.set('org_id', org.id);
    url.searchParams.set('org_name', org.name);
    return { url: url.toString(), storeOrigin: registration.storeOrigin };
  }

  private async consumeState(org: Organization, user: User, state: string) {
    const raw = await ioRedis.getdel(stateKey(state));
    if (!raw) throw new BadRequestException('The connection attempt expired; start again');
    let parsed: OAuthState;
    try {
      parsed = JSON.parse(raw) as OAuthState;
    } catch {
      throw new BadRequestException('The connection attempt is invalid; start again');
    }
    if (parsed.orgId !== org.id || parsed.userId !== user.id) {
      throw new BadRequestException('The connection attempt belongs to another session');
    }
    return parsed;
  }

  async complete(
    org: Organization,
    user: User,
    input: { state: string; code?: string; error?: string; errorDescription?: string }
  ) {
    const pending = await this.consumeState(org, user, input.state);
    if (input.error) {
      return {
        paired: false,
        reason: input.errorDescription === TEMPLATE_STORE_ORG_MISMATCH_DESCRIPTION
          ? 'organization_mismatch'
          : 'access_denied',
        returnTo: pending.returnTo,
        storeOrigin: this.storeOrigin(),
      };
    }
    if (!input.code) throw new BadRequestException('The store returned no authorization code');
    const registration = await this.ensureRegistration();
    if (!registration) throw new ServiceUnavailableException('Store registration is unavailable');
    const response = await this.storeFetch(registration.tokenEndpoint, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${registration.clientId}:${AuthService.fixedDecryption(registration.clientSecretEnc)}`).toString('base64')}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code: input.code,
        redirect_uri: registration.redirectUri,
        code_verifier: pending.verifier,
      }),
    });
    if (!response.ok) throw new BadRequestException('The store authorization code could not be exchanged');
    const token = await response.json() as Record<string, unknown>;
    const accessToken = requiredString(token.access_token);
    const refreshToken = requiredString(token.refresh_token);
    const scopes = requiredString(token.scope)?.split(/\s+/).filter(Boolean) || [];
    const expiresIn = Number(token.expires_in);
    if (!accessToken || !refreshToken || !Number.isFinite(expiresIn) || !scopes.includes('templates:publish')) {
      throw new BadRequestException('The store returned an incomplete publishing grant');
    }
    const meResponse = await this.storeFetch(`${registration.apiBase}/me`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (!meResponse.ok) throw new BadGatewayException('The new store connection could not be verified');
    const me = await meResponse.json() as Record<string, unknown>;
    const accountId = requiredString(me.id);
    const accountName = requiredString(me.name);
    const pairing = (me.pairing && typeof me.pairing === 'object' ? me.pairing : {}) as Record<string, unknown>;
    if (!accountId || !accountName || pairing.orgId !== org.id) {
      throw new BadRequestException('The store connection belongs to another organization');
    }
    await this._repository.upsertPairing({
      organizationId: org.id,
      storeOrigin: registration.storeOrigin,
      storeAccountId: accountId,
      storeAccountName: accountName,
      scopes: scopes.join(' '),
      accessTokenEnc: this._encryption.encrypt(accessToken),
      refreshTokenEnc: this._encryption.encrypt(refreshToken),
      accessTokenExpiresAt: new Date(Date.now() + expiresIn * 1000),
    });
    return {
      paired: true,
      accountName,
      scopes,
      returnTo: pending.returnTo,
      storeOrigin: registration.storeOrigin,
    };
  }

  async disconnect(org: Organization) {
    const origin = this.storeOrigin();
    const [stored, registration] = await Promise.all([
      this._repository.findPairing(org.id),
      this._repository.findRegistration(origin),
    ]);
    const pairing = stored?.storeOrigin === origin ? stored : null;
    try {
      if (pairing && registration) {
        await this.storeFetch(registration.revocationEndpoint, {
          method: 'POST',
          headers: {
            authorization: `Basic ${Buffer.from(`${registration.clientId}:${AuthService.fixedDecryption(registration.clientSecretEnc)}`).toString('base64')}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ token: this._encryption.decrypt(pairing.refreshTokenEnc) }),
        });
      }
    } catch {
      this._logger.warn('Store token revocation failed; local pairing will still be removed');
    } finally {
      await this._repository.deletePairing(org.id);
    }
    return { disconnected: true };
  }

  private async validAccessToken(orgId: string) {
    const pairing = await this._repository.findPairing(orgId);
    if (!pairing || pairing.needsRepair || pairing.storeOrigin !== this.storeOrigin()) {
      throw new BadRequestException({ error: 'pairing_repair_required' });
    }
    if (pairing.accessTokenExpiresAt.getTime() > Date.now() + 60_000) {
      return { pairing, accessToken: this._encryption.decrypt(pairing.accessTokenEnc) };
    }
    const active = this._refreshPromises.get(orgId);
    if (active) return active;
    const refresh = this.refreshPairing(orgId, pairing.rotationVersion);
    this._refreshPromises.set(orgId, refresh);
    try {
      return await refresh;
    } finally {
      this._refreshPromises.delete(orgId);
    }
  }

  private async refreshPairing(
    orgId: string,
    expectedVersion: number
  ): Promise<{ accessToken: string; pairing: PairingRow }> {
    const lockKey = `template-store:refresh:${orgId}`;
    const lock = await acquireLockWithOwner(lockKey, 60);
    if (!lock) throw new ServiceUnavailableException('Store token refresh is already in progress');
    try {
      const [pairing, registration] = await Promise.all([
        this._repository.findPairing(orgId),
        this._repository.findRegistration(this.storeOrigin()),
      ]);
      if (!pairing || !registration || pairing.storeOrigin !== registration.storeOrigin) {
        throw new BadRequestException({ error: 'pairing_repair_required' });
      }
      if (pairing.rotationVersion !== expectedVersion) {
        if (!pairing.needsRepair && pairing.accessTokenExpiresAt.getTime() > Date.now() + 60_000) {
          return { accessToken: this._encryption.decrypt(pairing.accessTokenEnc), pairing };
        }
        throw new BadRequestException({ error: 'pairing_repair_required' });
      }
      let response: Awaited<ReturnType<typeof safeFetch>>;
      try {
        response = await this.storeFetch(registration.tokenEndpoint, {
          method: 'POST',
          headers: {
            authorization: `Basic ${Buffer.from(`${registration.clientId}:${AuthService.fixedDecryption(registration.clientSecretEnc)}`).toString('base64')}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            grant_type: 'refresh_token',
            refresh_token: this._encryption.decrypt(pairing.refreshTokenEnc),
          }),
        });
      } catch {
        await this._repository.markRepair(orgId, 'refresh_unknown');
        throw new ServiceUnavailableException('Store token refresh had an unknown outcome; reconnect is required');
      }
      if (!response.ok) {
        const error = await response.json().catch(() => ({})) as Record<string, unknown>;
        if (response.status === 429) {
          throw new ServiceUnavailableException('Store token refresh is throttled; retry shortly');
        }
        if (response.status >= 500) {
          await this._repository.markRepair(orgId, 'refresh_unknown');
          throw new BadGatewayException('Store token refresh had an unknown outcome; reconnect is required');
        }
        if ((response.status === 400 && error.error === 'invalid_grant') || (response.status === 401 && error.error === 'invalid_client')) {
          await this._repository.markRepair(orgId, 'invalid_grant');
          throw new BadRequestException({ error: 'pairing_repair_required' });
        }
        throw new BadGatewayException('Store token refresh failed');
      }
      const body = await response.json() as Record<string, unknown>;
      const accessToken = requiredString(body.access_token);
      const refreshToken = requiredString(body.refresh_token);
      const expiresIn = Number(body.expires_in);
      if (!accessToken || !refreshToken || !Number.isFinite(expiresIn)) {
        await this._repository.markRepair(orgId, 'refresh_unknown');
        throw new BadGatewayException('The store returned an incomplete refreshed grant');
      }
      const rotated = await this._repository.rotateTokens({
        orgId,
        expectedVersion,
        scopes: requiredString(body.scope) || pairing.scopes,
        accessTokenEnc: this._encryption.encrypt(accessToken),
        refreshTokenEnc: this._encryption.encrypt(refreshToken),
        accessTokenExpiresAt: new Date(Date.now() + expiresIn * 1000),
      });
      if (!rotated.count) {
        await this._repository.markRepair(orgId, 'refresh_race');
        throw new BadRequestException({ error: 'pairing_repair_required' });
      }
      return { accessToken, pairing };
    } finally {
      await releaseLock(lockKey, lock);
    }
  }

  async request(
    orgId: string,
    path: string,
    init: Parameters<typeof safeFetch>[1] = {},
    expectedDestination?: { storeOrigin: string; storeAccountId: string }
  ) {
    if (!path.startsWith('/') || path.startsWith('//')) throw new BadRequestException('Invalid store path');
    const [{ accessToken, pairing }, registration] = await Promise.all([
      this.validAccessToken(orgId),
      this.ensureRegistration(),
    ]);
    if (!registration) throw new ServiceUnavailableException('Store registration is unavailable');
    if (
      expectedDestination &&
      (pairing.storeOrigin !== expectedDestination.storeOrigin ||
        pairing.storeAccountId !== expectedDestination.storeAccountId ||
        registration.storeOrigin !== expectedDestination.storeOrigin)
    ) {
      throw new BadRequestException({ error: 'destination_mismatch' });
    }
    const response = await this.storeFetch(`${registration.apiBase}${path}`, {
      ...init,
      headers: { ...(init.headers || {}), authorization: `Bearer ${accessToken}` },
    });
    if (response.status === 401) await this._repository.markRepair(orgId, 'invalid_token');
    if (response.status === 403) await this._repository.markRepair(orgId, 'insufficient_scope');
    return response;
  }
}
