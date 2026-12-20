import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { Redis } from 'ioredis';
import { OrgProviderConfigService } from '@postmill-ai/nestjs-libraries/database/prisma/provider-configs/org-provider-config.service';
import { replaceCredentialsMap, clearOrgCredentials, type CredentialEntry } from '@postmill-ai/nestjs-libraries/integrations/credentials';
import {
  CHANNEL_ENV_MAPPINGS,
  getEnvClientInfo,
  isIdOnlyChannel,
  isTokenOnlyChannel,
} from '@postmill-ai/nestjs-libraries/integrations/channel-env-credentials';
import { ioRedis } from '@postmill-ai/nestjs-libraries/redis/redis.service';

type DecryptedConfig = {
  id: string;
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  scopes?: string;
  additionalConfig?: string;
  setupNotes?: string;
  enabled: boolean;
  name: string;
  identifier: string;
  version?: string;
};

type OrgCache = {
  // Keyed by config id — the authoritative per-instance map.
  byId: Map<string, DecryptedConfig>;
  // Keyed by provider identifier — the "primary" config (enabled-first) used by
  // legacy by-identifier resolution / fallback for unbound integrations.
  configs: Map<string, DecryptedConfig>;
  enabledIdentifiers: string[];
  lastRefresh: number;
  refreshPromise: Promise<void> | null;
  // Bumped on invalidation. A refresh captures it before reading and commits
  // only if it still matches, so a write that lands mid-refresh cannot be
  // overwritten by the older snapshot.
  generation: number;
};

const REFRESH_INTERVAL_MS = 60_000;
const INVALIDATE_CHANNEL = 'config:invalidate:org-provider';

@Injectable()
export class OrgProviderConfigManager implements OnModuleInit, OnModuleDestroy {
  private orgCaches = new Map<string, OrgCache>();
  private readonly _logger = new Logger(OrgProviderConfigManager.name);
  private readonly _instanceId = randomUUID();
  private _subscriber: Redis | null = null;

  constructor(private _orgProviderConfigService: OrgProviderConfigService) {}

  onModuleInit() {
    const client = ioRedis as any;
    if (!client || typeof client.duplicate !== 'function' || this._subscriber) {
      return;
    }

    try {
      const subscriber: Redis = client.duplicate();
      this._subscriber = subscriber;
      subscriber.on('message', (channel: string, message: string) => {
        if (channel !== INVALIDATE_CHANNEL) return;
        try {
          const payload = JSON.parse(message);
          if (payload.instanceId === this._instanceId || typeof payload.orgId !== 'string') {
            return;
          }
          this.#invalidateLocal(payload.orgId);
        } catch {
          // Ignore malformed messages; only this deployment writes the channel.
        }
      });
      subscriber.subscribe(INVALIDATE_CHANNEL).catch((err: Error) => {
        // The duplicate opened a dedicated connection; release it when the
        // subscription is rejected (e.g. Redis ACL denies SUBSCRIBE), otherwise
        // it stays open for the life of the process.
        subscriber.disconnect();
        this._subscriber = null;
        this._logger.error(`Failed to subscribe to provider config invalidation: ${err.message}`);
      });
    } catch (err: any) {
      this._subscriber = null;
      this._logger.error(`Failed to set up provider config invalidation: ${err?.message}`);
    }
  }

  async onModuleDestroy() {
    if (!this._subscriber) return;
    try {
      await this._subscriber.unsubscribe(INVALIDATE_CHANNEL);
      await this._subscriber.quit();
    } catch {
      // Best-effort teardown.
    }
    this._subscriber = null;
  }

  async ensureFresh(orgId: string) {
    let cache = this.orgCaches.get(orgId);
    if (!cache) {
      cache = {
        byId: new Map(),
        configs: new Map(),
        enabledIdentifiers: [],
        lastRefresh: 0,
        refreshPromise: null,
        generation: 0,
      };
      this.orgCaches.set(orgId, cache);
    }

    // Loop rather than refresh once: an invalidation that lands while the query
    // is in flight supersedes that refresh, so the waiters must pick up the
    // next refresh instead of reading a cache that was never populated.
    while (Date.now() - cache.lastRefresh > REFRESH_INTERVAL_MS) {
      if (!cache.refreshPromise) {
        const generation = cache.generation;
        cache.refreshPromise = this.#doRefresh(orgId, cache, generation).finally(() => {
          cache.refreshPromise = null;
        });
      }
      await cache.refreshPromise;
    }
  }

  async #doRefresh(orgId: string, cache: OrgCache, generation: number) {
    const newById = new Map<string, DecryptedConfig>();
    const newByIdentifier = new Map<string, DecryptedConfig>();
    const newEnabled = new Set<string>();
    const newCredentials = new Map<string, CredentialEntry>();

    const allConfigs = await this._orgProviderConfigService.getDecryptedConfigs(orgId);

    // The org was invalidated while the query was in flight. Drop this snapshot;
    // ensureFresh sees the stale timestamp and refetches with the new generation.
    if (cache.generation !== generation) return;

    for (const config of allConfigs) {
      const entry: DecryptedConfig = {
        id: config.id,
        identifier: config.identifier,
        name: config.name,
        enabled: config.enabled,
        version: config.version,
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        redirectUri: config.redirectUri,
        scopes: config.scopes,
        additionalConfig: config.additionalConfig,
        setupNotes: config.setupNotes,
      };
      newById.set(config.id, entry);

      // Primary per identifier: prefer an enabled config over a disabled one.
      const current = newByIdentifier.get(config.identifier);
      if (!current || (entry.enabled && !current.enabled)) {
        newByIdentifier.set(config.identifier, entry);
      }

      if (config.enabled && (config.clientId || config.clientSecret)) {
        newEnabled.add(config.identifier);
      }
    }

    // Credentials map is keyed by identifier (the publish path resolves by identifier
    // when an integration isn't bound to a specific config) — use the primary.
    for (const [identifier, entry] of newByIdentifier) {
      if (entry.enabled && (entry.clientId || entry.clientSecret)) {
        // Discord's guild channel list/posting authenticates with the bot token
        // stored in additionalConfig.botToken — surface it to getOrgCredential.
        let botToken: string | undefined;
        try {
          botToken = entry.additionalConfig
            ? JSON.parse(entry.additionalConfig)?.botToken
            : undefined;
        } catch {
          // Tolerate unparseable additionalConfig — token stays undefined.
        }
        newCredentials.set(identifier, {
          clientId: entry.clientId,
          clientSecret: entry.clientSecret,
          redirectUri: entry.redirectUri,
          scopes: entry.scopes?.split(',').map((s: string) => s.trim()),
          ...(botToken ? { token: botToken } : {}),
        });
      }
    }

    // Fill gaps from the platform env app: plug methods (e.g. Discord's guild
    // channel list) read this cache via getOrgCredential, and an org using the
    // click-connect platform app has NO org config row to draw from. Org configs
    // always win over env for the same identifier.
    for (const mapping of CHANNEL_ENV_MAPPINGS) {
      if (newCredentials.has(mapping.identifier)) continue;
      const envInfo = getEnvClientInfo(mapping.identifier);
      if (envInfo) {
        newCredentials.set(mapping.identifier, {
          clientId: envInfo.client_id,
          clientSecret: envInfo.client_secret,
          token: envInfo.token,
        });
      }
    }

    cache.byId = newById;
    cache.configs = newByIdentifier;
    cache.enabledIdentifiers = [...newEnabled];
    cache.lastRefresh = Date.now();

    replaceCredentialsMap(orgId, newCredentials);
  }

  #invalidateLocal(orgId: string) {
    const cache = this.orgCaches.get(orgId);
    if (cache) {
      // Keep the entry (and any in-flight refresh promise) alive: a refresh
      // already running for the old generation will discard its snapshot and
      // refetch, so readers never observe a missing cache.
      cache.generation += 1;
      cache.lastRefresh = 0;
    }
    clearOrgCredentials(orgId);
  }

  async invalidateOrg(orgId: string) {
    this.#invalidateLocal(orgId);

    const client = ioRedis as any;
    if (!client || typeof client.publish !== 'function') return;
    try {
      await client.publish(
        INVALIDATE_CHANNEL,
        JSON.stringify({ instanceId: this._instanceId, orgId })
      );
    } catch (err: any) {
      this._logger.error(`Failed to publish provider config invalidation: ${err?.message}`);
    }
  }

  async getConfig(orgId: string, identifier: string): Promise<DecryptedConfig | undefined> {
    await this.ensureFresh(orgId);
    return this.orgCaches.get(orgId)?.configs.get(identifier);
  }

  async getConfigById(orgId: string, configId: string): Promise<DecryptedConfig | undefined> {
    await this.ensureFresh(orgId);
    return this.orgCaches.get(orgId)?.byId.get(configId);
  }

  async getEnabledIdentifiers(orgId: string): Promise<string[]> {
    await this.ensureFresh(orgId);
    return [...(this.orgCaches.get(orgId)?.enabledIdentifiers || [])];
  }

  async getAllConfigs(orgId: string): Promise<DecryptedConfig[]> {
    await this.ensureFresh(orgId);
    return Array.from(this.orgCaches.get(orgId)?.configs.values() || []);
  }

  async isEnabled(orgId: string, identifier: string): Promise<boolean> {
    await this.ensureFresh(orgId);
    return this.orgCaches.get(orgId)?.configs.get(identifier)?.enabled === true;
  }

  #buildClientInfo(config: DecryptedConfig | undefined, requireEnabled: boolean) {
    if (!config) return undefined;
    if (requireEnabled && !config.enabled) return undefined;

    // additionalConfig arrives already decrypted (whole-blob, see
    // OrgProviderConfigService.getDecryptedConfigs) — values inside the parsed
    // JSON are plaintext, unlike the platform-level ProviderConfigManager.
    let token: string | undefined;
    let configId: string | undefined;
    if (config.additionalConfig) {
      try {
        const parsed = JSON.parse(config.additionalConfig);
        if (parsed?.botToken) {
          token = parsed.botToken;
        }
        // Meta "Facebook Login for Business" configuration id (facebook /
        // instagram channels) — switches the OAuth dialog to config_id.
        if (parsed?.configId) {
          configId = parsed.configId;
        }
      } catch {}
    }
    if (!config.clientId && !config.clientSecret) {
      if (!token) return undefined;
    } else if (
      isTokenOnlyChannel(config.identifier) ||
      isIdOnlyChannel(config.identifier)
    ) {
      // Token-only channels (Telegram, LINE, …) store their sole credential
      // (the bot token) in clientId, and id-only OAuth channels (VK, Whop) use
      // PKCE with only a clientId — neither has a clientSecret to pair with it.
      if (!config.clientId) return undefined;
    } else if (!config.clientId || !config.clientSecret) {
      return undefined;
    }
    return {
      client_id: config.clientId || '',
      client_secret: config.clientSecret || '',
      instanceUrl: config.redirectUri || '',
      ...(token ? { token } : {}),
      ...(configId ? { configId } : {}),
    };
  }

  async getClientInfo(orgId: string, identifier: string): Promise<{
    client_id: string;
    client_secret: string;
    instanceUrl: string;
    token?: string;
    configId?: string;
  } | undefined> {
    await this.ensureFresh(orgId);
    return this.#buildClientInfo(this.orgCaches.get(orgId)?.configs.get(identifier), true);
  }

  // Resolve credentials for a specific named config (each named set uses its own auth).
  async getClientInfoById(orgId: string, configId: string): Promise<{
    client_id: string;
    client_secret: string;
    instanceUrl: string;
    token?: string;
    configId?: string;
  } | undefined> {
    await this.ensureFresh(orgId);
    return this.#buildClientInfo(this.orgCaches.get(orgId)?.byId.get(configId), false);
  }
}
