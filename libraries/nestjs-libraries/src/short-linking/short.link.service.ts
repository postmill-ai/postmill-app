import { BadGatewayException, Injectable, Logger } from '@nestjs/common';
import { ProviderResolutionService } from '@postmill-ai/nestjs-libraries/providers/provider-resolution.service';
import { OrgShortLinkSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/short-links/org-shortlink-settings.service';
import { OrgShortLinkSettingsRepository } from '@postmill-ai/nestjs-libraries/database/prisma/short-links/org-shortlink-settings.repository';
import { type ShortLinkContext } from '@postmill-ai/nestjs-libraries/short-linking/short-link.interface';
import {
  sanitizeFailureForLog,
  sanitizeUrlForLog,
} from '@postmill-ai/nestjs-libraries/short-linking/url-log-sanitizer';
import {
  extractPermissiveLinks,
  replacePermissiveLinks,
} from '@postmill-ai/helpers/utils/strip.links';
import { uniq } from 'lodash';
import striptags from 'striptags';
import { isShortLinkUrl } from '@postmill-ai/nestjs-libraries/short-linking/short-link-url';

@Injectable()
export class ShortLinkService {
  private readonly _logger = new Logger(ShortLinkService.name);

  constructor(
    private _settingsService: OrgShortLinkSettingsService,
    private _repository: OrgShortLinkSettingsRepository,
    private _resolution: ProviderResolutionService,
  ) {}

  /**
   * Resolve the org's active short-link provider.
   *
   * Returns `null` only when no provider is configured (or the resolver hands
   * back nothing). Lifecycle failures from the kernel — a retired version
   * (410) or an unregistered provider (404), both mapped by the global
   * ProviderExceptionFilter — are swallowed for best-effort callers, but a
   * caller that answers a read endpoint with a retryable error state passes
   * `surfaceResolutionErrors` so they are not converted into an empty success.
   */
  private async _resolve(
    orgId: string,
    options: { surfaceResolutionErrors?: boolean } = {}
  ): Promise<{ adapter: any; ctx: ShortLinkContext; version: string } | null> {
    const active = await this._settingsService.getActiveProvider(orgId);
    if (!active) return null;

    const version = active.version ?? 'v1';
    try {
      const adapter = this._resolution.resolveShortLink(active.identifier, {
        version,
        credentials: active.credentials || {},
        orgId,
      });
      if (!adapter) return null;

      return {
        adapter,
        ctx: {
          orgId,
          credentials: active.credentials || {},
          customDomain: active.customDomain || undefined,
        },
        version,
      };
    } catch (err) {
      if (options.surfaceResolutionErrors) throw err;
      return null;
    }
  }

  // Member-facing provider list for the composer's short-link picker. Returns
  // only providers the org has configured + enabled, plus which one is active.
  async listSelectableProviders(orgId: string): Promise<{
    providers: {
      identifier: string;
      name: string;
      customDomain: string;
      version: string;
    }[];
    activeIdentifier: string | null;
  }> {
    const all = await this._settingsService.getProviders(orgId);
    const selectable = (all || []).filter(
      (p: any) =>
        p.enabled && p.isConfigured && p.capabilities?.create === true
    );
    return {
      providers: selectable.map((p: any) => ({
        identifier: p.identifier,
        name: p.name,
        customDomain: p.customDomain || '',
        version: p.version ?? 'v1',
      })),
      activeIdentifier:
        selectable.find((p: any) => p.isActive)?.identifier ?? null,
    };
  }

  // Sets the org's active short-link provider (used by the composer picker).
  // Delegates to the settings service, which throws if the provider is not
  // configured or is missing required credentials.
  async setActiveProvider(orgId: string, identifier: string) {
    return this._settingsService.setActive(orgId, identifier);
  }

  async shouldShortlink(
    orgId: string,
    messages: string[]
  ): Promise<{ ask: boolean; providerName?: string; domain?: string }> {
    const resolved = await this._resolve(orgId);
    if (!resolved) return { ask: false };
    if (resolved.adapter.capabilities?.create !== true) return { ask: false };

    const domain = resolved.adapter.resolveDomain(resolved.ctx);
    if (!domain || domain === 'empty') return { ask: false };

    const mergeMessages = messages.join(' ');
    const urls = extractPermissiveLinks(mergeMessages);
    const ask = urls.some((url) => !isShortLinkUrl(url, domain));

    return {
      ask,
      providerName: resolved.adapter.name || resolved.adapter.identifier,
      domain,
    };
  }

  async askShortLinkedin(orgId: string, messages: string[]): Promise<boolean> {
    return (await this.shouldShortlink(orgId, messages)).ask;
  }

  async convertTextToShortLinks(orgId: string, messagesList: string[]) {
    const resolved = await this._resolve(orgId);
    if (!resolved) return messagesList;
    const { adapter, ctx } = resolved;
    if (adapter.capabilities?.create !== true) {
      this._logger.warn(
        `Short-link provider ${adapter.identifier} does not support link creation; leaving URLs unchanged`
      );
      return messagesList;
    }
    const domain = adapter.resolveDomain(ctx);

    const messages = messagesList.map((text) => {
      return text
        .replace(/&quest;/g, '?')
        .replace(/&num;/g, '#')
        .replace(/&amp;/g, '&');
    });

    return Promise.all(
      messages.map(async (text) => {
        const urls = uniq(extractPermissiveLinks(text));
        if (!urls.length) return text;

        const replacementMap: Record<string, string> = {};
        await Promise.all(
          urls.map(async (url) => {
            if (!isShortLinkUrl(url, domain)) {
              try {
                const result = await adapter.createShortLink(ctx, url);
                replacementMap[url] = result.shortUrl;
                await this._repository.recordLink({
                  organizationId: orgId,
                  provider: adapter.identifier,
                  shortUrl: result.shortUrl,
                  originalUrl: url,
                  providerLinkId: result.providerLinkId,
                  providerVersion: resolved.version,
                  postId: undefined,
                }).catch((err) => {
                  this._logger.warn(
                    `Failed to record short link in ledger: ${sanitizeFailureForLog(err)}`
                  );
                });
              } catch (err) {
                this._logger.warn(
                  `Failed to shorten URL ${sanitizeUrlForLog(url)}: ${sanitizeFailureForLog(err)}`
                );
                replacementMap[url] = url;
              }
            } else {
              replacementMap[url] = url;
            }
          })
        );

        return replacePermissiveLinks(
          text,
          (url) => replacementMap[url] ?? url
        );
      })
    );
  }

  async convertShortLinksToLinks(orgId: string, messages: string[]) {
    const resolved = await this._resolve(orgId);
    if (!resolved) return messages;
    const { adapter, ctx } = resolved;
    const domain = adapter.resolveDomain(ctx);

    if (!adapter.expandShortLink) return messages;

    return Promise.all(
      messages.map(async (text) => {
        const urls = extractPermissiveLinks(text);
        if (!urls.length) return text;

        const replacementMap: Record<string, string> = {};
        await Promise.all(
          urls.map(async (url) => {
            if (isShortLinkUrl(url, domain)) {
              try {
                replacementMap[url] = await adapter.expandShortLink!(ctx, url);
              } catch {
                replacementMap[url] = url;
              }
            } else {
              replacementMap[url] = url;
            }
          })
        );

        return replacePermissiveLinks(
          text,
          (url) => replacementMap[url] ?? url
        );
      })
    );
  }

  async getStatistics(orgId: string, messages: string[]) {
    const resolved = await this._resolve(orgId, { surfaceResolutionErrors: true });
    if (!resolved) return [];
    const { adapter, ctx } = resolved;
    const domain = adapter.resolveDomain(ctx);

    if (!adapter.linkStatistics) return [];

    const mergeMessages = messages.join(' ');
    const domainRegex = new RegExp(`^https?://${domain.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`);
    const textWithSpaces = mergeMessages.replace(/<[^>]*>/g, ' ');
    const urls = uniq(extractPermissiveLinks(striptags(textWithSpaces)));
    if (!urls.length) return [];

    // The active domain alone is not enough: a custom-domain change rewrites
    // the config row in place, so links shortened on the previous domain stay
    // in older posts. Resolve those against the org's short-link ledger
    // instead of dropping them from the stats drawer.
    const urlsOutsideActiveDomain = urls.filter((url) => !domainRegex.test(url));
    const storedLinks = urlsOutsideActiveDomain.length
      ? await this._repository.findLinksByShortUrls(orgId, adapter.identifier, urlsOutsideActiveDomain)
      : [];
    const storedShortUrls = new Set(storedLinks.map((link) => link.shortUrl));
    const shortUrls = urls.filter(
      (url) => domainRegex.test(url) || storedShortUrls.has(url),
    );
    if (!shortUrls.length) return [];

    let statistics;
    try {
      statistics = await adapter.linkStatistics(ctx, shortUrls);
    } catch {
      this._logger.warn('Failed to get link statistics from the configured provider');
      throw new BadGatewayException({
        statusCode: 502,
        error: 'SHORT_LINK_STATISTICS_FAILED',
        message: 'Failed to fetch short-link statistics',
      });
    }

    if (!statistics?.length) {
      this._logger.warn('The short-link provider did not return readable statistics for any requested link');
      throw new BadGatewayException({
        statusCode: 502,
        error: 'SHORT_LINK_STATISTICS_FAILED',
        message: 'Failed to fetch short-link statistics',
      });
    }

    return statistics;
  }

  async getAllLinks(orgId: string) {
    const resolved = await this._resolve(orgId);
    if (!resolved) return [];
    const { adapter, ctx } = resolved;

    if (!adapter.listLinks) return [];

    try {
      const allLinks: any[] = [];
      let page = 1;
      const maxPages = 10;
      while (page <= maxPages) {
        const pageResults = await adapter.listLinks(ctx, page);
        if (!pageResults.length) break;
        allLinks.push(...pageResults);
        if (pageResults.length < 50) break;
        page++;
      }
      return allLinks;
    } catch (err) {
      this._logger.warn(`Failed to list links: ${sanitizeFailureForLog(err)}`);
      return [];
    }
  }
}
