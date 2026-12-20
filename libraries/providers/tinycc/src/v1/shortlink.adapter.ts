import { ShortLinkCapability, ShortLinkCredentialField, ShortLinkCapabilities, ShortLinkContext, ShortLinkStat, ProviderModule, SafeFetchPort } from '@postmill-ai/provider-kernel';

import { metadata as providerMetadata } from './metadata';
export class TinyccAdapter implements ShortLinkCapability {
  constructor(private readonly _fetch: SafeFetchPort) {}

  readonly identifier = 'tinycc';
  readonly name = 'Tiny.cc';
  readonly authType = 'apiKey' as const;
  readonly defaultDomain = 'tiny.cc';
  readonly credentialFields: ShortLinkCredentialField[] = [
    { key: 'login', label: 'Login / Username', type: 'string', required: true, placeholder: 'Your Tiny.cc account username' },
    { key: 'apiKey', label: 'API Key', type: 'password', required: true, placeholder: 'Your Tiny.cc API key' },
  ];
  readonly capabilities: ShortLinkCapabilities = {
    create: true,
    expand: true,
    statistics: true,
    bulkStatistics: false,
    customDomain: false,
  };

  private readonly apiBase = 'https://tiny.cc/api';
  private readonly apiV3Base = 'https://tinycc.com/tiny/api/3';

  resolveDomain(ctx: ShortLinkContext): string {
    return ctx.customDomain || this.defaultDomain;
  }

  async validateCredentials(ctx: ShortLinkContext): Promise<{ ok: boolean; error?: string }> {
    try {
      // Read-only account lookup on the current v3 API. The legacy /shorten
      // probe minted a real link just to verify the credentials.
      const response = await this._fetch(`${this.apiV3Base}/account`, {
        method: 'GET',
        headers: {
          'X-Tinycc-User': ctx.credentials.login,
          'X-Tinycc-Key': ctx.credentials.apiKey,
          'Accept': 'application/json',
        },
      });
      const text = await response.text();
      let data: any = null;
      try {
        data = JSON.parse(text);
      } catch {
        // Non-JSON error page from the provider; surface the raw prefix below.
      }
      if (!response.ok) {
        const message = data?.error?.message || text.slice(0, 200) || `HTTP ${response.status}`;
        return { ok: false, error: `Tiny.cc error: ${message}` };
      }
      if (Number(data?.error?.code) === 0) {
        return { ok: true };
      }
      return { ok: false, error: `Tiny.cc error: ${data?.error?.message || 'Unknown error'} (code: ${data?.error?.code})` };
    } catch (err: any) {
      return { ok: false, error: err?.message || 'Failed to validate Tiny.cc credentials' };
    }
  }

  async createShortLink(ctx: ShortLinkContext, originalUrl: string): Promise<{ shortUrl: string; providerLinkId?: string }> {
    const params = new URLSearchParams({
      login: ctx.credentials.login,
      apiKey: ctx.credentials.apiKey,
      url: originalUrl,
    });
    const response = await this._fetch(`${this.apiBase}/shorten?${params.toString()}`, { method: 'GET' });
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Tiny.cc create failed (${response.status}): ${text}`);
    }
    const data = (await response.json()) as any;
    if (data?.error?.code !== '0') {
      throw new Error(`Tiny.cc create failed: ${data?.error?.msg || 'Unknown error'}`);
    }
    return { shortUrl: data.shortUrl || data.url?.shortLink, providerLinkId: data.hash || data.code };
  }

  async expandShortLink(ctx: ShortLinkContext, shortUrl: string): Promise<string> {
    const params = new URLSearchParams({
      login: ctx.credentials.login,
      apiKey: ctx.credentials.apiKey,
      short: shortUrl,
    });
    const response = await this._fetch(`${this.apiBase}/expand?${params.toString()}`, { method: 'GET' });
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Tiny.cc expand failed (${response.status}): ${text}`);
    }
    const data = (await response.json()) as any;
    if (data?.error?.code !== '0') {
      throw new Error(`Tiny.cc expand failed: ${data?.error?.msg || 'Unknown error'}`);
    }
    return data.url || data.long_url || '';
  }

  async linkStatistics(ctx: ShortLinkContext, links: string[]): Promise<ShortLinkStat[]> {
    const results: ShortLinkStat[] = [];
    for (const link of links) {
      try {
        const params = new URLSearchParams({
          login: ctx.credentials.login,
          apiKey: ctx.credentials.apiKey,
          short: link,
        });
        const response = await this._fetch(`${this.apiBase}/stats?${params.toString()}`, { method: 'GET' });
        if (response.ok) {
          const data = (await response.json()) as any;
          results.push({ short: link, original: data.url || data.long_url || '', clicks: String(data.clicks || data.link_clicks || '0') });
        }
      } catch {
        // Omit an unreadable link: a failure is never reported as zero clicks.
      }
    }
    return results;
  }
}

const _meta: ShortLinkCapability = new TinyccAdapter(undefined as unknown as SafeFetchPort);

export const tinyccShortlinkModule: ProviderModule<any, any> = {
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
  create: (rt) => new TinyccAdapter(rt.fetch),
};
