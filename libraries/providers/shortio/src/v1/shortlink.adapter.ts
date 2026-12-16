import { ShortLinkCapability, ShortLinkCredentialField, ShortLinkCapabilities, ShortLinkContext, ShortLinkStat, ProviderModule, SafeFetchPort } from '@postmill-ai/provider-kernel';

import { metadata as providerMetadata } from './metadata';

type ShortioDomain = {
  id: number;
  hostname?: string;
  unicodeHostname?: string;
};

type ShortioLink = {
  id?: string;
  idString?: string;
  path?: string;
  shortURL?: string;
  secureShortURL?: string;
  originalURL?: string;
  clicks?: number;
  domain?: string;
};

export class ShortioAdapter implements ShortLinkCapability {
  constructor(private readonly _fetch: SafeFetchPort) {}

  readonly identifier = 'shortio';
  readonly name = 'Short.io';
  readonly authType = 'apiKey' as const;
  readonly defaultDomain = 'short.io';
  readonly credentialFields: ShortLinkCredentialField[] = [
    { key: 'secretKey', label: 'Secret Key', type: 'password', required: true, placeholder: 'Enter your Short.io secret key' },
    { key: 'domain', label: 'Short Domain', type: 'string', required: true, placeholder: 'e.g. short.io' },
  ];
  readonly capabilities: ShortLinkCapabilities = {
    create: true,
    expand: true,
    statistics: true,
    bulkStatistics: true,
    customDomain: true,
  };

  private readonly apiBase = 'https://api.short.io';
  private readonly statisticsBase = 'https://statistics.short.io/statistics';

  resolveDomain(ctx: ShortLinkContext): string {
    return ctx.customDomain || ctx.credentials.domain || this.defaultDomain;
  }

  private _headers(ctx: ShortLinkContext): Record<string, string> {
    return {
      'Authorization': ctx.credentials.secretKey,
      'Content-Type': 'application/json',
    };
  }

  private _normalizeHostname(hostname: string): string {
    return hostname
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/\/.*$/, '')
      .replace(/\.$/, '');
  }

  // Short.io's list endpoint requires a numeric domain_id, not the domain
  // hostname the credentials store. Resolve it from the authenticated account.
  private async _domain(ctx: ShortLinkContext): Promise<ShortioDomain> {
    const wanted = this._normalizeHostname(this.resolveDomain(ctx));
    const response = await this._fetch(`${this.apiBase}/api/domains?limit=300`, {
      method: 'GET',
      headers: this._headers(ctx),
    });
    if (!response.ok) {
      const body = await response.text();
      throw new Error(`Short.io domain list failed (${response.status}): ${body}`);
    }
    const data = (await response.json()) as any;
    const domains: ShortioDomain[] = Array.isArray(data) ? data : data?.domains || [];
    const match = domains.find((domain) =>
      [domain.hostname, domain.unicodeHostname]
        .filter((name): name is string => typeof name === 'string')
        .some((name) => this._normalizeHostname(name) === wanted)
    );
    if (!match) {
      throw new Error(`Short.io domain "${wanted}" was not found on this account`);
    }
    return match;
  }

  // Resolve a short URL to the provider's own link record. The statistics
  // contract is keyed by the link id returned here, not by the short URL path.
  private async _linkByPath(ctx: ShortLinkContext, shortUrl: string): Promise<ShortioLink> {
    let domain = this.resolveDomain(ctx);
    let path = shortUrl.replace(/^https?:\/\//, '').replace(/^\/+/, '');
    try {
      const parsed = new URL(shortUrl);
      domain = parsed.hostname;
      path = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
    } catch {
      // Not an absolute URL — fall back to the configured domain and treat the
      // whole value as the path.
    }
    const response = await this._fetch(
      `${this.apiBase}/links/expand?domain=${encodeURIComponent(domain)}&path=${encodeURIComponent(path)}`,
      {
        method: 'GET',
        headers: this._headers(ctx),
      },
    );
    if (!response.ok) {
      const body = await response.text();
      throw new Error(`Short.io link lookup failed (${response.status}): ${body}`);
    }
    return (await response.json()) as ShortioLink;
  }

  async validateCredentials(ctx: ShortLinkContext): Promise<{ ok: boolean; error?: string }> {
    try {
      const domain = await this._domain(ctx);
      const response = await this._fetch(`${this.apiBase}/api/links?domain_id=${domain.id}&limit=1`, {
        method: 'GET',
        headers: this._headers(ctx),
      });
      if (!response.ok) {
        const body = await response.text();
        return { ok: false, error: `Short.io API error (${response.status}): ${body}` };
      }
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err?.message || 'Failed to validate Short.io credentials' };
    }
  }

  async createShortLink(ctx: ShortLinkContext, originalUrl: string): Promise<{ shortUrl: string; providerLinkId?: string }> {
    // Honour the org's configured customDomain (capabilities.customDomain: true) — was ignored.
    const domain = this.resolveDomain(ctx);
    const body: Record<string, any> = {
      originalURL: originalUrl,
      domain,
    };
    const response = await this._fetch(`${this.apiBase}/links`, {
      method: 'POST',
      headers: this._headers(ctx),
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Short.io create failed (${response.status}): ${text}`);
    }
    const data = (await response.json()) as any;
    // Short.io returns the canonical short URL. Only compose one when a provider
    // response omits it.
    const shortUrl =
      typeof data.shortURL === 'string' && /^https?:\/\//.test(data.shortURL)
        ? data.shortURL
        : `https://${domain}/${data.path || data.idString}`;
    return { shortUrl, providerLinkId: data.idString || data.id };
  }

  async expandShortLink(ctx: ShortLinkContext, shortUrl: string): Promise<string> {
    const path = shortUrl.replace(/https?:\/\//, '');
    const response = await this._fetch(`${this.apiBase}/api/links/expand`, {
      method: 'POST',
      headers: this._headers(ctx),
      body: JSON.stringify({ shortURL: path }),
    });
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Short.io expand failed (${response.status}): ${text}`);
    }
    const data = (await response.json()) as any;
    return data.originalURL || data.long_url || '';
  }

  async linkStatistics(ctx: ShortLinkContext, links: string[]): Promise<ShortLinkStat[]> {
    const results: ShortLinkStat[] = [];
    for (const link of links) {
      try {
        const info = await this._linkByPath(ctx, link);
        const linkId = info.idString || info.id;
        if (!linkId) {
          throw new Error('Short.io link lookup did not return a link id');
        }
        const response = await this._fetch(
          `${this.statisticsBase}/link/${encodeURIComponent(linkId)}?period=total`,
          {
            method: 'GET',
            headers: this._headers(ctx),
          },
        );
        if (!response.ok) {
          // Omit an unreadable link: a failure is never reported as zero clicks.
          continue;
        }
        const data = (await response.json()) as any;
        results.push({
          // Echo the input URL: snapshot matching uses `l.shortUrl === stat.short`,
          // including links created before a custom-domain change.
          short: link,
          original: info.originalURL || '',
          clicks: String(data.totalClicks ?? 0),
        });
      } catch {
        // Omit an unreadable link: a failure is never reported as zero clicks.
      }
    }
    return results;
  }

  async listLinks(ctx: ShortLinkContext, page: number): Promise<ShortLinkStat[]> {
    const domain = await this._domain(ctx);
    const response = await this._fetch(
      `${this.apiBase}/api/links?domain_id=${domain.id}&page=${page}&limit=50`,
      {
        method: 'GET',
        headers: this._headers(ctx),
      },
    );
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Short.io list failed (${response.status}): ${text}`);
    }
    const data = (await response.json()) as any;
    const links = Array.isArray(data) ? data : data.links || [];
    return links.map((link: any) => {
      const canonical = link.secureShortURL || link.shortURL;
      const short = typeof canonical === 'string' && /^https?:\/\//.test(canonical)
        ? canonical
        : `https://${this.resolveDomain(ctx)}/${link.path || link.idString}`;
      return {
        short,
        original: link.originalURL || '',
        clicks: String(link.clicks || '0'),
      };
    });
  }
}

const _meta: ShortLinkCapability = new ShortioAdapter(undefined as unknown as SafeFetchPort);

export const shortioShortlinkModule: ProviderModule<any, any> = {
  metadata: providerMetadata,
  manifest: {
    domain: 'shortlink',
    providerId: _meta.identifier,
    version: 'v1',
    displayName: _meta.name,
    status: 'active',
    credentialFields: _meta.credentialFields as any,
    capabilities: _meta.capabilities,
    authType: _meta.authType,
    defaultDomain: _meta.defaultDomain,
    setupNotes: _meta.setupNotes,
  },
  create: (rt) => new ShortioAdapter(rt.fetch),
};
