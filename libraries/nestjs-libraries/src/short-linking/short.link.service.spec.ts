import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadGatewayException } from '@nestjs/common';
import { ProviderNotFoundError, ProviderVersionRetiredError } from '@postmill-ai/provider-kernel';
import { ShortLinkService } from './short.link.service';
import { ProviderResolutionService } from '@postmill-ai/nestjs-libraries/providers/provider-resolution.service';
import { OrgShortLinkSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/short-links/org-shortlink-settings.service';
import { OrgShortLinkSettingsRepository } from '@postmill-ai/nestjs-libraries/database/prisma/short-links/org-shortlink-settings.repository';
import type { ShortLinkAdapter, ShortLinkCapabilities, ShortLinkContext, ShortLinkStat } from './short-link.interface';

const mockCapabilities: ShortLinkCapabilities = {
  create: true,
  expand: true,
  statistics: true,
  bulkStatistics: true,
  customDomain: true,
};

const createMockAdapter = (
  id: string,
  opts?: {
    caps?: Partial<ShortLinkCapabilities>;
    domain?: string;
    createResult?: { shortUrl: string; providerLinkId?: string };
    statsResult?: ShortLinkStat[];
    listResult?: ShortLinkStat[];
    expandImpl?: (ctx: ShortLinkContext, shortUrl: string) => Promise<string>;
  },
): ShortLinkAdapter => ({
  identifier: id,
  name: `Adapter ${id}`,
  credentialFields: [],
  capabilities: { ...mockCapabilities, ...opts?.caps },
  authType: 'apiKey',
  resolveDomain: () => opts?.domain ?? id,
  validateCredentials: vi.fn().mockResolvedValue({ ok: true }),
  createShortLink: vi.fn().mockResolvedValue(opts?.createResult ?? { shortUrl: `https://${id}/abc` }),
  expandShortLink: vi.fn().mockImplementation(
    opts?.expandImpl ?? (async (_ctx, shortUrl) => shortUrl.replace(/short/, 'long')),
  ),
  linkStatistics: vi.fn().mockResolvedValue(opts?.statsResult ?? []),
  listLinks: vi.fn().mockResolvedValue(opts?.listResult ?? []),
});

const makeActiveProvider = (
  id: string,
  creds = { apiKey: 'key' },
  caps?: Partial<ShortLinkCapabilities>,
) => ({
  identifier: id,
  name: `Adapter ${id}`,
  capabilities: { ...mockCapabilities, ...caps },
  customDomain: undefined as string | undefined,
  credentials: creds,
  version: 'v1',
});

const registerAdapter = (map: Map<string, ShortLinkAdapter>, adapter: ShortLinkAdapter) => {
  map.set(adapter.identifier, adapter);
};

describe('ShortLinkService', () => {
  let service: ShortLinkService;
  let resolution: ProviderResolutionService;
  let settingsService: OrgShortLinkSettingsService;
  let repository: OrgShortLinkSettingsRepository;
  let adapterMap: Map<string, ShortLinkAdapter>;

  const orgId = 'org-1';

  beforeEach(() => {
    adapterMap = new Map();
    resolution = {
      resolveShortLink: vi.fn((identifier: string, options: { version?: string; credentials?: Record<string, string>; orgId?: string }) => {
        const adapter = adapterMap.get(identifier);
        if (!adapter) {
          throw new Error(`Short-link provider ${identifier} not found`);
        }
        return adapter;
      }),
    } as unknown as ProviderResolutionService;
    settingsService = {
      getActiveProvider: vi.fn(),
      getProviders: vi.fn(),
      upsert: vi.fn(),
      setActive: vi.fn(),
      delete: vi.fn(),
      testConnection: vi.fn(),
    } as any;
    repository = {
      recordLink: vi.fn().mockResolvedValue(undefined),
      getByOrg: vi.fn(),
      getByIdentifier: vi.fn(),
      getActive: vi.fn(),
      upsert: vi.fn(),
      delete: vi.fn(),
      setActive: vi.fn(),
      findLinkByShortUrl: vi.fn(),
      findLinksByShortUrls: vi.fn().mockResolvedValue([]),
      getLinksForOrg: vi.fn(),
      upsertSnapshotFull: vi.fn(),
      getSnapshotsForLinks: vi.fn(),
      pruneSnapshots: vi.fn(),
      getAggregatedClicks: vi.fn(),
    } as any;

    service = new ShortLinkService(settingsService as OrgShortLinkSettingsService, repository as OrgShortLinkSettingsRepository, resolution);
  });

  describe('listSelectableProviders', () => {
    it('omits configured providers that cannot create short links', async () => {
      (settingsService.getProviders as any).mockResolvedValue([
        {
          identifier: 'bitly',
          name: 'Bitly',
          enabled: true,
          isConfigured: true,
          isActive: false,
          customDomain: '',
          version: 'v1',
          capabilities: { ...mockCapabilities },
        },
        {
          identifier: 'owly',
          name: 'Ow.ly',
          enabled: true,
          isConfigured: true,
          isActive: true,
          customDomain: '',
          version: 'v1',
          capabilities: { ...mockCapabilities, create: false, expand: false, statistics: false, bulkStatistics: false },
        },
      ]);

      const result = await service.listSelectableProviders(orgId);

      expect(result.providers.map((p) => p.identifier)).toEqual(['bitly']);
      // An unsupported provider left active by an older config must not surface
      // as the composer's active shortening provider.
      expect(result.activeIdentifier).toBeNull();
    });

    it('returns the active provider when it supports link creation', async () => {
      (settingsService.getProviders as any).mockResolvedValue([
        {
          identifier: 'bitly',
          name: 'Bitly',
          enabled: true,
          isConfigured: true,
          isActive: true,
          customDomain: 'bit.ly',
          version: 'v1',
          capabilities: { ...mockCapabilities },
        },
      ]);

      const result = await service.listSelectableProviders(orgId);

      expect(result.providers).toEqual([
        { identifier: 'bitly', name: 'Bitly', customDomain: 'bit.ly', version: 'v1' },
      ]);
      expect(result.activeIdentifier).toBe('bitly');
    });
  });

  describe('askShortLinkedin', () => {
    it('returns false when no active provider', async () => {
      (settingsService.getActiveProvider as any).mockResolvedValue(null);
      const result = await service.askShortLinkedin(orgId, ['check https://example.com']);
      expect(result).toBe(false);
    });

    it('returns false when active provider adapter is not in registry', async () => {
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('unknown'));
      const result = await service.askShortLinkedin(orgId, ['check https://example.com']);
      expect(result).toBe(false);
    });

    it('returns false when domain is empty', async () => {
      registerAdapter(adapterMap, createMockAdapter('bitly', { domain: 'empty' }));
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));
      const result = await service.askShortLinkedin(orgId, ['check https://example.com']);
      expect(result).toBe(false);
    });

    it('returns false when messages contain no URLs', async () => {
      registerAdapter(adapterMap, createMockAdapter('bitly', { domain: 'bit.ly' }));
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));
      const result = await service.askShortLinkedin(orgId, ['hello world']);
      expect(result).toBe(false);
    });

    it('returns false when all URLs are already short links', async () => {
      registerAdapter(adapterMap, createMockAdapter('bitly', { domain: 'bit.ly' }));
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));
      const result = await service.askShortLinkedin(orgId, ['check https://bit.ly/abc']);
      expect(result).toBe(false);
    });

    it('returns true when there is a URL not pointing to the short-link domain', async () => {
      registerAdapter(adapterMap, createMockAdapter('bitly', { domain: 'bit.ly' }));
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));
      const result = await service.askShortLinkedin(orgId, ['check https://example.com/page']);
      expect(result).toBe(true);
    });

    it.each([
      'https://example.com/redirect?target=https://bit.ly/example',
      'https://bit.ly.evil.com/example',
      'https://notbit.ly/example',
    ])('returns true when the provider domain is not the URL hostname: %s', async (url) => {
      registerAdapter(adapterMap, createMockAdapter('bitly', { domain: 'bit.ly' }));
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.askShortLinkedin(orgId, [`check ${url}`]);

      expect(result).toBe(true);
    });

    it('returns true for URLs with top-level domains longer than six characters', async () => {
      registerAdapter(adapterMap, createMockAdapter('bitly', { domain: 'bit.ly' }));
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));
      const result = await service.askShortLinkedin(orgId, ['check https://example.technology/page']);
      expect(result).toBe(true);
    });

    it('returns false when the active provider cannot create short links', async () => {
      registerAdapter(adapterMap, createMockAdapter('owly', { domain: 'ow.ly', caps: { create: false } }));
      (settingsService.getActiveProvider as any).mockResolvedValue(
        makeActiveProvider('owly', undefined, { create: false }),
      );
      const result = await service.askShortLinkedin(orgId, ['check https://example.com/page']);
      expect(result).toBe(false);
    });

    it('passes orgId to getActiveProvider', async () => {
      (settingsService.getActiveProvider as any).mockResolvedValue(null);
      await service.askShortLinkedin(orgId, ['']);
      expect(settingsService.getActiveProvider).toHaveBeenCalledWith(orgId);
    });
  });

  describe('convertTextToShortLinks', () => {
    it('returns original messages when no active provider (passthrough)', async () => {
      (settingsService.getActiveProvider as any).mockResolvedValue(null);
      const messages = ['check https://example.com/long'];
      const result = await service.convertTextToShortLinks(orgId, messages);
      expect(result).toEqual(messages);
    });

    it('does not resolve or call an adapter for a disabled-but-isActive row', async () => {
      const adapter = createMockAdapter('bitly', { domain: 'bit.ly' });
      adapterMap.set(adapter.identifier, adapter);
      const realSettings = new OrgShortLinkSettingsService(
        {
          getActive: vi.fn().mockResolvedValue({
            organizationId: orgId,
            identifier: 'bitly',
            version: 'v1',
            enabled: false,
            isActive: true,
            credentials: null,
          }),
        } as any,
        { decrypt: vi.fn(), encrypt: vi.fn() } as any,
        resolution,
        { listManifests: vi.fn().mockReturnValue([]) } as any,
      );
      const shortLink = new ShortLinkService(realSettings, repository, resolution);
      const messages = ['check https://example.com/long'];

      const result = await shortLink.convertTextToShortLinks(orgId, messages);

      expect(result).toEqual(messages);
      expect(resolution.resolveShortLink).not.toHaveBeenCalled();
      expect(adapter.createShortLink).not.toHaveBeenCalled();
      expect(repository.recordLink).not.toHaveBeenCalled();
    });

    it('returns original messages when adapter not in registry', async () => {
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('missing'));
      const messages = ['check https://example.com/long'];
      const result = await service.convertTextToShortLinks(orgId, messages);
      expect(result).toEqual(messages);
    });

    it('shortens URLs and records links in the ledger', async () => {
      const adapter = createMockAdapter('bitly', {
        domain: 'bit.ly',
        createResult: { shortUrl: 'https://bit.ly/short1', providerLinkId: 'lnk_1' },
      });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.convertTextToShortLinks(orgId, ['check https://example.com/long']);
      expect(result[0]).toContain('https://bit.ly/short1');
      expect(repository.recordLink).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: orgId,
          provider: 'bitly',
          shortUrl: 'https://bit.ly/short1',
          originalUrl: 'https://example.com/long',
          providerLinkId: 'lnk_1',
        }),
      );
    });

    it('shortens URLs in HTML without swallowing surrounding punctuation', async () => {
      const adapter = createMockAdapter('bitly', {
        domain: 'bit.ly',
        createResult: { shortUrl: 'https://bit.ly/short1' },
      });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.convertTextToShortLinks(orgId, [
        '<p>Go (https://example.com/long).</p><p>Next</p>',
      ]);

      expect(result).toEqual(['<p>Go (https://bit.ly/short1).</p><p>Next</p>']);
      expect(adapter.createShortLink).toHaveBeenCalledWith(
        expect.any(Object),
        'https://example.com/long',
      );
    });

    it('shortens an autolinked anchor without corrupting it', async () => {
      const adapter = createMockAdapter('bitly', {
        domain: 'bit.ly',
        createResult: { shortUrl: 'https://bit.ly/short1' },
      });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.convertTextToShortLinks(orgId, [
        '<p>Visit <a target="_blank" rel="noopener noreferrer nofollow" href="https://example.com/long">https://example.com/long</a></p>',
      ]);

      expect(adapter.createShortLink).toHaveBeenCalledTimes(1);
      expect(adapter.createShortLink).toHaveBeenCalledWith(
        expect.any(Object),
        'https://example.com/long',
      );
      expect(result).toEqual([
        '<p>Visit <a target="_blank" rel="noopener noreferrer nofollow" href="https://bit.ly/short1">https://bit.ly/short1</a></p>',
      ]);
    });

    it('keeps balanced parentheses that belong to a URL', async () => {
      const adapter = createMockAdapter('bitly', {
        domain: 'bit.ly',
        createResult: { shortUrl: 'https://bit.ly/short1' },
      });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.convertTextToShortLinks(orgId, [
        'See https://en.wikipedia.org/wiki/Mercury_(planet) and (https://en.wikipedia.org/wiki/Mercury_(planet)).',
      ]);

      expect(adapter.createShortLink).toHaveBeenCalledTimes(1);
      expect(adapter.createShortLink).toHaveBeenCalledWith(
        expect.any(Object),
        'https://en.wikipedia.org/wiki/Mercury_(planet)',
      );
      expect(result).toEqual([
        'See https://bit.ly/short1 and (https://bit.ly/short1).',
      ]);
    });

    it('preserves query parameters while trimming trailing punctuation', async () => {
      const adapter = createMockAdapter('bitly', {
        domain: 'bit.ly',
        createResult: { shortUrl: 'https://bit.ly/short1' },
      });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      await service.convertTextToShortLinks(orgId, [
        '(https://example.com/long?foo=bar&baz=qux).',
      ]);

      expect(adapter.createShortLink).toHaveBeenCalledWith(
        expect.any(Object),
        'https://example.com/long?foo=bar&baz=qux',
      );
    });

    it.each([
      ['comma', 'https://example.com/items?ids=1,2'],
      ['semicolon', 'https://example.com/path;jsessionid=abc'],
      ['exclamation mark', 'https://example.com/wow!great'],
    ])('shortens a URL with an internal %s without truncating it', async (_label, url) => {
      const adapter = createMockAdapter('bitly', {
        domain: 'bit.ly',
        createResult: { shortUrl: 'https://bit.ly/short1' },
      });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.convertTextToShortLinks(orgId, [`check ${url}`]);

      expect(adapter.createShortLink).toHaveBeenCalledWith(expect.any(Object), url);
      expect(result).toEqual(['check https://bit.ly/short1']);
    });

    it('keeps internal punctuation while trimming trailing sentence punctuation', async () => {
      const adapter = createMockAdapter('bitly', {
        domain: 'bit.ly',
        createResult: { shortUrl: 'https://bit.ly/short1' },
      });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.convertTextToShortLinks(orgId, [
        'Check (https://example.com/items?ids=1,2;sort=asc!fast).',
      ]);

      expect(adapter.createShortLink).toHaveBeenCalledWith(
        expect.any(Object),
        'https://example.com/items?ids=1,2;sort=asc!fast',
      );
      expect(result).toEqual(['Check (https://bit.ly/short1).']);
    });

    it.each([
      ['non-ASCII Latin letters', 'https://de.wikipedia.org/wiki/München'],
      ['a CJK slug', 'https://zh.wikipedia.org/wiki/中文'],
      ['a hiragana slug', 'https://ja.wikipedia.org/wiki/お知らせ'],
      ['a hiragana query value', 'https://example.com/search?q=こんにちは'],
      ['a Katakana slug', 'https://ja.wikipedia.org/wiki/ラーメン'],
      ['a Katakana query value', 'https://example.com/search?q=ラーメン'],
      [
        'a mixed Han/Katakana slug',
        'https://ja.wikipedia.org/wiki/東京タワー',
      ],
      ['a halfwidth Katakana slug', 'https://ja.wikipedia.org/wiki/ﾗｰﾒﾝ'],
      ['a Cyrillic hostname and path', 'https://пример.рф/путь'],
      ['a mixed Latin/Cyrillic hostname', 'https://example.рф/path'],
      ['a CJK hostname', 'https://例え.jp/path'],
      ['a non-ASCII fragment', 'https://ru.wikipedia.org/wiki/Москва#История'],
      ['a non-ASCII fragment after an ASCII path', 'https://example.com/page#раздел'],
      ['a non-ASCII namespace segment', 'https://example.com/wiki/Category:Пример'],
      ['a non-ASCII handle', 'https://example.com/@пользователь'],
      ['a bare non-ASCII query value', 'https://example.com/search?запрос'],
    ])('shortens a URL with %s as one destination', async (_label, url) => {
      const adapter = createMockAdapter('bitly', {
        domain: 'bit.ly',
        createResult: { shortUrl: 'https://bit.ly/short1' },
      });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.convertTextToShortLinks(orgId, [`check ${url}`]);

      expect(adapter.createShortLink).toHaveBeenCalledTimes(1);
      expect(adapter.createShortLink).toHaveBeenCalledWith(expect.any(Object), url);
      expect(repository.recordLink).toHaveBeenCalledWith(
        expect.objectContaining({
          originalUrl: url,
          shortUrl: 'https://bit.ly/short1',
        }),
      );
      expect(result).toEqual(['check https://bit.ly/short1']);
    });

    it('leaves non-ASCII text glued after a URL outside the shortened destination', async () => {
      const adapter = createMockAdapter('bitly', {
        domain: 'bit.ly',
        createResult: { shortUrl: 'https://bit.ly/short1' },
      });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.convertTextToShortLinks(orgId, [
        '詳細はhttps://example.com/pageをご覧ください',
      ]);

      expect(adapter.createShortLink).toHaveBeenCalledWith(
        expect.any(Object),
        'https://example.com/page',
      );
      expect(result).toEqual(['詳細はhttps://bit.ly/short1をご覧ください']);
    });

    it('leaves glued CJK prose after a trailing URL delimiter outside the shortened destination', async () => {
      const adapter = createMockAdapter('bitly', {
        domain: 'bit.ly',
        createResult: { shortUrl: 'https://bit.ly/short1' },
      });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.convertTextToShortLinks(orgId, [
        '詳細はhttps://example.com/をご覧ください',
      ]);

      expect(adapter.createShortLink).toHaveBeenCalledWith(
        expect.any(Object),
        'https://example.com/',
      );
      expect(result).toEqual(['詳細はhttps://bit.ly/short1をご覧ください']);
    });

    it.each([
      [
        'Han prose after a root slash',
        '请看https://example.com/查看详情',
        'https://example.com/',
        '请看https://bit.ly/short1查看详情',
      ],
      [
        'Han prose after a root query',
        '请看https://example.com/?查看详情',
        'https://example.com/',
        '请看https://bit.ly/short1?查看详情',
      ],
      [
        'Hangul prose after a root slash',
        '자세한 내용 https://example.com/자세히',
        'https://example.com/',
        '자세한 내용 https://bit.ly/short1자세히',
      ],
      [
        'Han prose after a Unicode hostname path',
        '请看https://пример.рф/путь查看详情',
        'https://пример.рф/путь',
        '请看https://bit.ly/short1查看详情',
      ],
    ])('leaves %s outside the shortened destination', async (_label, input, destination, expected) => {
      const adapter = createMockAdapter('bitly', {
        domain: 'bit.ly',
        createResult: { shortUrl: 'https://bit.ly/short1' },
      });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.convertTextToShortLinks(orgId, [input]);

      expect(adapter.createShortLink).toHaveBeenCalledWith(
        expect.any(Object),
        destination,
      );
      expect(result).toEqual([expected]);
    });

    it('shortens and records URLs with top-level domains longer than six characters', async () => {
      const adapter = createMockAdapter('bitly', {
        domain: 'bit.ly',
        createResult: { shortUrl: 'https://bit.ly/longtld', providerLinkId: 'lnk_tld' },
      });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.convertTextToShortLinks(orgId, [
        'check https://example.technology/path',
      ]);

      expect(result[0]).toBe('check https://bit.ly/longtld');
      expect(adapter.createShortLink).toHaveBeenCalledWith(
        expect.anything(),
        'https://example.technology/path',
      );
      expect(repository.recordLink).toHaveBeenCalledWith(
        expect.objectContaining({
          originalUrl: 'https://example.technology/path',
          shortUrl: 'https://bit.ly/longtld',
        }),
      );
    });

    it('skips URLs that are already short links on the same domain', async () => {
      const adapter = createMockAdapter('bitly', { domain: 'bit.ly' });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.convertTextToShortLinks(orgId, ['check https://bit.ly/already-short']);
      expect(result[0]).toBe('check https://bit.ly/already-short');
      expect(repository.recordLink).not.toHaveBeenCalled();
      expect(adapter.createShortLink).not.toHaveBeenCalled();
    });

    it('shortens a URL when the provider domain appears only in its query string', async () => {
      const adapter = createMockAdapter('bitly', {
        domain: 'bit.ly',
        createResult: { shortUrl: 'https://bit.ly/abc' },
      });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));
      const url = 'https://example.com/redirect?target=https://bit.ly/example';

      const result = await service.convertTextToShortLinks(orgId, [`check ${url}`]);

      expect(adapter.createShortLink).toHaveBeenCalledWith(expect.any(Object), url);
      expect(result[0]).toBe('check https://bit.ly/abc');
      expect(repository.recordLink).toHaveBeenCalledWith(
        expect.objectContaining({ originalUrl: url }),
      );
    });

    it('shortens adjacent comma-separated URLs without swallowing the comma', async () => {
      const adapter = createMockAdapter('bitly', { domain: 'bit.ly' });
      adapter.createShortLink = vi.fn(async (_ctx, url) => ({
        shortUrl: url === 'https://example.com' ? 'https://bit.ly/one' : 'https://bit.ly/two',
      }));
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.convertTextToShortLinks(orgId, [
        'A https://example.com,https://example.org B',
      ]);

      expect(adapter.createShortLink).toHaveBeenCalledTimes(2);
      expect(adapter.createShortLink).toHaveBeenCalledWith(
        expect.any(Object),
        'https://example.com',
      );
      expect(adapter.createShortLink).toHaveBeenCalledWith(
        expect.any(Object),
        'https://example.org',
      );
      expect(result).toEqual(['A https://bit.ly/one,https://bit.ly/two B']);
    });

    it('handles multiple URLs in a single message', async () => {
      const shortCount = { a: false, b: false };
      const adapter = createMockAdapter('bitly', { domain: 'bit.ly' });
      adapter.createShortLink = async (_ctx, url) => {
        if (url === 'https://a.com') { shortCount.a = true; return { shortUrl: 'https://bit.ly/a' }; }
        if (url === 'https://b.com') { shortCount.b = true; return { shortUrl: 'https://bit.ly/b' }; }
        return { shortUrl: `https://bit.ly/other` };
      };
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.convertTextToShortLinks(orgId, ['see https://a.com and https://b.com']);
      expect(shortCount.a).toBe(true);
      expect(shortCount.b).toBe(true);
      expect(result[0]).toContain('https://bit.ly/a');
      expect(result[0]).toContain('https://bit.ly/b');
    });

    it('falls back to original URL on shorten failure', async () => {
      const adapter = createMockAdapter('bitly', { domain: 'bit.ly' });
      adapter.createShortLink = async () => { throw new Error('API error'); };
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.convertTextToShortLinks(orgId, ['check https://example.com/long']);
      expect(result[0]).toContain('https://example.com/long');
    });

    it('redacts destination URL secrets from shorten failure logs', async () => {
      const warn = vi
        .spyOn((service as any)._logger, 'warn')
        .mockImplementation(() => undefined);
      const destination = 'https://example.com/reset/abc?token=secret#frag';
      const adapter = createMockAdapter('bitly', { domain: 'bit.ly' });
      adapter.createShortLink = async () => {
        throw new Error(`provider rejected ${destination}`);
      };
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.convertTextToShortLinks(orgId, [`check ${destination}`]);

      // Publishing still falls back to the user's original message.
      expect(result[0]).toContain(destination);

      expect(warn).toHaveBeenCalledTimes(1);
      const logged = String(warn.mock.calls[0][0]);
      expect(logged).not.toContain('secret');
      expect(logged).not.toContain('/reset/abc');
      expect(logged).not.toContain('#frag');
      expect(logged).toContain('https://example.com');
    });

    it('leaves URLs untouched and never calls createShortLink when the active provider cannot create links', async () => {
      const adapter = createMockAdapter('owly', { domain: 'ow.ly', caps: { create: false } });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(
        makeActiveProvider('owly', undefined, { create: false }),
      );

      const messages = ['check https://example.com/long'];
      const result = await service.convertTextToShortLinks(orgId, messages);

      expect(result).toEqual(messages);
      expect(adapter.createShortLink).not.toHaveBeenCalled();
      expect(repository.recordLink).not.toHaveBeenCalled();
    });

    it('handles ledger recording failure gracefully', async () => {
      const adapter = createMockAdapter('bitly', {
        domain: 'bit.ly',
        createResult: { shortUrl: 'https://bit.ly/short1' },
      });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));
      (repository.recordLink as any).mockRejectedValue(new Error('DB error'));

      const result = await service.convertTextToShortLinks(orgId, ['check https://example.com/long']);
      expect(result[0]).toContain('https://bit.ly/short1');
    });

    it('uniqifies duplicate URLs before shortening', async () => {
      let callCount = 0;
      const adapter = createMockAdapter('bitly', { domain: 'bit.ly' });
      adapter.createShortLink = async () => { callCount++; return { shortUrl: 'https://bit.ly/abc' }; };
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      await service.convertTextToShortLinks(orgId, ['a https://example.com/p b https://example.com/p c']);
      expect(callCount).toBe(1);
    });

    // N4: map-miss fallback — URL not in replacementMap returns original URL
    it('returns original URL when replacement map has no entry (map-miss fallback)', async () => {
      const adapter = createMockAdapter('bitly', { domain: 'bit.ly' });
      adapter.createShortLink = async (_ctx: any, url: string) => {
        if (url === 'https://example.com/a') return { shortUrl: 'https://bit.ly/a' };
        throw new Error('fail');
      };
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      // URL 'https://example.com/a' succeeds; 'https://example.com/b' fails and stays as original
      const result = await service.convertTextToShortLinks(orgId, [
        'a https://example.com/a and https://example.com/b',
      ]);
      expect(result[0]).toContain('https://bit.ly/a');
      expect(result[0]).toContain('https://example.com/b');
    });
  });

  describe('convertShortLinksToLinks', () => {
    it('returns original messages when no active provider', async () => {
      (settingsService.getActiveProvider as any).mockResolvedValue(null);
      const messages = ['check https://bit.ly/abc'];
      const result = await service.convertShortLinksToLinks(orgId, messages);
      expect(result).toEqual(messages);
    });

    it('returns original messages when adapter has no expandShortLink', async () => {
      const adapter = createMockAdapter('bitly', { caps: { expand: false }, domain: 'bit.ly' });
      delete (adapter as any).expandShortLink;
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.convertShortLinksToLinks(orgId, ['check https://bit.ly/abc']);
      expect(result[0]).toBe('check https://bit.ly/abc');
    });

    it('expands short links matching the domain', async () => {
      const adapter = createMockAdapter('bitly', {
        domain: 'bit.ly',
        expandImpl: async () => 'https://example.com/original',
      });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.convertShortLinksToLinks(orgId, ['check https://bit.ly/abc']);
      expect(result[0]).toBe('check https://example.com/original');
    });

    it('expands URLs in HTML without swallowing surrounding punctuation', async () => {
      const adapter = createMockAdapter('bitly', {
        domain: 'bit.ly',
        expandImpl: async () => 'https://example.com/original',
      });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.convertShortLinksToLinks(orgId, [
        '<p>Go (https://bit.ly/abc).</p><p>Next</p>',
      ]);

      expect(result).toEqual(['<p>Go (https://example.com/original).</p><p>Next</p>']);
      expect(adapter.expandShortLink).toHaveBeenCalledWith(
        expect.any(Object),
        'https://bit.ly/abc',
      );
    });

    it('expands a short link with internal punctuation without truncating it', async () => {
      const adapter = createMockAdapter('bitly', {
        domain: 'bit.ly',
        expandImpl: async () => 'https://example.com/original',
      });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.convertShortLinksToLinks(orgId, [
        'Check (https://bit.ly/abc?ids=1,2).',
      ]);

      expect(adapter.expandShortLink).toHaveBeenCalledWith(
        expect.any(Object),
        'https://bit.ly/abc?ids=1,2',
      );
      expect(result).toEqual(['Check (https://example.com/original).']);
    });

    it('does not expand URLs on a different domain', async () => {
      const adapter = createMockAdapter('bitly', { domain: 'bit.ly' });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.convertShortLinksToLinks(orgId, ['check https://other.com/page']);
      expect(result[0]).toBe('check https://other.com/page');
    });

    it.each([
      'https://example.com/redirect?target=https://bit.ly/example',
      'https://bit.ly.evil.com/example',
      'https://notbit.ly/example',
    ])('does not expand a URL with provider text outside its hostname: %s', async (url) => {
      const adapter = createMockAdapter('bitly', { domain: 'bit.ly' });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.convertShortLinksToLinks(orgId, [`check ${url}`]);

      expect(result[0]).toBe(`check ${url}`);
      expect(adapter.expandShortLink).not.toHaveBeenCalled();
    });

    it('falls back to original URL on expand failure', async () => {
      const adapter = createMockAdapter('bitly', {
        domain: 'bit.ly',
        expandImpl: async () => { throw new Error('API down'); },
      });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.convertShortLinksToLinks(orgId, ['check https://bit.ly/abc']);
      expect(result[0]).toBe('check https://bit.ly/abc');
    });

    // N11: map-miss fallback — URL not in replacementMap returns original URL
    it('returns original URL when replacement map has no entry (convertShortLinksToLinks)', async () => {
      const adapter = createMockAdapter('bitly', {
        domain: 'bit.ly',
        expandImpl: async (_, url) => {
          if (url === 'https://bit.ly/a') return 'https://example.com/original';
          throw new Error('not found');
        },
      });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.convertShortLinksToLinks(orgId, [
        'check https://bit.ly/a and https://bit.ly/b',
      ]);
      expect(result[0]).toContain('https://example.com/original');
      expect(result[0]).toContain('https://bit.ly/b');
    });
  });

  describe('getStatistics', () => {
    it('returns empty array when no active provider', async () => {
      (settingsService.getActiveProvider as any).mockResolvedValue(null);
      const result = await service.getStatistics(orgId, ['https://bit.ly/a']);
      expect(result).toEqual([]);
    });

    it('surfaces a retired provider version instead of an empty success', async () => {
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));
      (resolution.resolveShortLink as any).mockImplementation(() => {
        throw new ProviderVersionRetiredError({ domain: 'shortlink', providerId: 'bitly', version: 'v1' });
      });

      await expect(service.getStatistics(orgId, ['https://bit.ly/a'])).rejects.toBeInstanceOf(
        ProviderVersionRetiredError,
      );
    });

    it('surfaces an unregistered provider identifier instead of an empty success', async () => {
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('gone'));
      (resolution.resolveShortLink as any).mockImplementation(() => {
        throw new ProviderNotFoundError({ domain: 'shortlink', providerId: 'gone', version: 'v1' });
      });

      await expect(service.getStatistics(orgId, ['https://gone/a'])).rejects.toBeInstanceOf(
        ProviderNotFoundError,
      );
    });

    it('returns empty array when adapter has no linkStatistics', async () => {
      const adapter = createMockAdapter('bitly', { caps: { statistics: false }, domain: 'bit.ly' });
      delete (adapter as any).linkStatistics;
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.getStatistics(orgId, ['https://bit.ly/a']);
      expect(result).toEqual([]);
    });

    it('returns stats when adapter supports it', async () => {
      const stats: ShortLinkStat[] = [{ short: 'https://bit.ly/a', original: '', clicks: '42' }];
      const adapter = createMockAdapter('bitly', { domain: 'bit.ly', statsResult: stats });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.getStatistics(orgId, ['check https://bit.ly/a']);
      expect(result).toEqual(stats);
    });

    it('keeps stats for a link created before a custom-domain change', async () => {
      const stats: ShortLinkStat[] = [
        { short: 'https://old.example/abc', original: 'https://example.com/page', clicks: '42' },
      ];
      const adapter = createMockAdapter('bitly', { domain: 'new.example', statsResult: stats });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));
      (repository.findLinksByShortUrls as any).mockResolvedValue([
        {
          id: 'link-1',
          organizationId: orgId,
          provider: 'bitly',
          shortUrl: 'https://old.example/abc',
          originalUrl: 'https://example.com/page',
        },
      ]);

      const result = await service.getStatistics(orgId, ['check https://old.example/abc']);

      expect(result).toEqual(stats);
      expect(repository.findLinksByShortUrls).toHaveBeenCalledWith(orgId, 'bitly', [
        'https://old.example/abc',
      ]);
      expect(adapter.linkStatistics).toHaveBeenCalledWith(
        expect.any(Object),
        ['https://old.example/abc'],
      );
    });

    it('keeps stats for an old-domain link inside HTML with surrounding punctuation', async () => {
      const stats: ShortLinkStat[] = [
        { short: 'https://old.example/abc', original: '', clicks: '7' },
      ];
      const adapter = createMockAdapter('bitly', { domain: 'new.example', statsResult: stats });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));
      (repository.findLinksByShortUrls as any).mockResolvedValue([
        { id: 'link-1', organizationId: orgId, provider: 'bitly', shortUrl: 'https://old.example/abc' },
      ]);

      await expect(
        service.getStatistics(orgId, ['<p>Go (https://old.example/abc).</p><p>Next</p>']),
      ).resolves.toEqual(stats);
      expect(adapter.linkStatistics).toHaveBeenCalledWith(
        expect.any(Object),
        ['https://old.example/abc'],
      );
    });

    it('ignores external links that are not stored short links for the org', async () => {
      const adapter = createMockAdapter('bitly', { domain: 'new.example', statsResult: [] });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.getStatistics(orgId, ['check https://other.com/page']);

      expect(result).toEqual([]);
      expect(repository.findLinksByShortUrls).toHaveBeenCalledWith(orgId, 'bitly', [
        'https://other.com/page',
      ]);
      expect(adapter.linkStatistics).not.toHaveBeenCalled();
    });

    it('separates adjacent HTML paragraphs before extracting short links', async () => {
      const stats: ShortLinkStat[] = [{ short: 'https://bit.ly/abc', original: '', clicks: '42' }];
      const adapter = createMockAdapter('bitly', { domain: 'bit.ly', statsResult: stats });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      await expect(
        service.getStatistics(orgId, ['<p>Go https://bit.ly/abc</p><p>Next</p>']),
      ).resolves.toEqual(stats);
      expect(adapter.linkStatistics).toHaveBeenCalledWith(
        expect.any(Object),
        ['https://bit.ly/abc'],
      );
    });

    it('trims surrounding punctuation from extracted short links', async () => {
      const stats: ShortLinkStat[] = [{ short: 'https://bit.ly/abc', original: '', clicks: '42' }];
      const adapter = createMockAdapter('bitly', { domain: 'bit.ly', statsResult: stats });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      await expect(service.getStatistics(orgId, ['(https://bit.ly/abc).'])).resolves.toEqual(stats);
      expect(adapter.linkStatistics).toHaveBeenCalledWith(
        expect.any(Object),
        ['https://bit.ly/abc'],
      );
    });

    it('keeps internal punctuation when extracting short links', async () => {
      const stats: ShortLinkStat[] = [
        { short: 'https://bit.ly/abc?ids=1,2', original: '', clicks: '42' },
      ];
      const adapter = createMockAdapter('bitly', { domain: 'bit.ly', statsResult: stats });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      await expect(
        service.getStatistics(orgId, ['(https://bit.ly/abc?ids=1,2).']),
      ).resolves.toEqual(stats);
      expect(adapter.linkStatistics).toHaveBeenCalledWith(
        expect.any(Object),
        ['https://bit.ly/abc?ids=1,2'],
      );
    });

    it.each([')', ']', '.', ',', '!', '?', '"', "'", '<'])(
      'stops a short link before trailing %s',
      async (punctuation) => {
        const stats: ShortLinkStat[] = [{ short: 'https://bit.ly/abc', original: '', clicks: '42' }];
        const adapter = createMockAdapter('bitly', { domain: 'bit.ly', statsResult: stats });
        adapterMap.set(adapter.identifier, adapter);
        (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

        await service.getStatistics(orgId, [`https://bit.ly/abc${punctuation}`]);

        expect(adapter.linkStatistics).toHaveBeenCalledWith(
          expect.any(Object),
          ['https://bit.ly/abc'],
        );
      },
    );

    it('filters URLs by domain', async () => {
      const adapter = createMockAdapter('bitly', { domain: 'bit.ly', statsResult: [] });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      await service.getStatistics(orgId, ['check https://other.com/page']);
      expect(adapter.linkStatistics).not.toHaveBeenCalled();
    });

    it('surfaces adapter failures as a sanitized bad gateway error', async () => {
      const adapter = createMockAdapter('bitly', { domain: 'bit.ly' });
      adapter.linkStatistics = async () => { throw new Error('sensitive provider detail'); };
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const error = await service.getStatistics(orgId, ['check https://bit.ly/a']).then(
        () => null,
        (reason: unknown) => reason,
      );

      expect(error).toBeInstanceOf(BadGatewayException);
      expect((error as BadGatewayException).getStatus()).toBe(502);
      expect((error as BadGatewayException).getResponse()).toEqual({
        statusCode: 502,
        error: 'SHORT_LINK_STATISTICS_FAILED',
        message: 'Failed to fetch short-link statistics',
      });
      expect(JSON.stringify((error as BadGatewayException).getResponse())).not.toContain('sensitive provider detail');
    });

    it('surfaces a failure when every requested link is omitted as unreadable', async () => {
      const adapter = createMockAdapter('bitly', { domain: 'bit.ly', statsResult: [] });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      await expect(service.getStatistics(orgId, ['check https://bit.ly/a'])).rejects.toMatchObject({
        status: 502,
        response: { error: 'SHORT_LINK_STATISTICS_FAILED' },
      });
    });

    it('keeps readable links when only one requested link is omitted as unreadable', async () => {
      const adapter = createMockAdapter('bitly', {
        domain: 'bit.ly',
        statsResult: [{ short: 'https://bit.ly/a', original: '', clicks: '42' }],
      });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      await expect(
        service.getStatistics(orgId, ['check https://bit.ly/a and https://bit.ly/b']),
      ).resolves.toEqual([{ short: 'https://bit.ly/a', original: '', clicks: '42' }]);
    });

    // N3: regex escaping for multi-dot domains (e.g. "app.link")
    it('escapes special regex characters in domain (multi-dot)', async () => {
      const adapter = createMockAdapter('app', {
        domain: 'app.link',
        statsResult: [{ short: 'https://app.link/abc', original: '', clicks: '1' }],
      });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('app'));

      await service.getStatistics(orgId, ['check https://app.link/abc']);
      expect(adapter.linkStatistics).toHaveBeenCalledWith(
        expect.any(Object),
        ['https://app.link/abc'],
      );
    });

    it('matches short links on multi-dot domains', async () => {
      const stats: ShortLinkStat[] = [{ short: 'https://my.shrt.co/x', original: '', clicks: '7' }];
      const adapter = createMockAdapter('shrt', { domain: 'my.shrt.co', statsResult: stats });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('shrt'));

      const result = await service.getStatistics(orgId, ['check https://my.shrt.co/x']);
      expect(result).toEqual(stats);
    });
  });

  describe('getAllLinks', () => {
    it('returns empty array when no active provider', async () => {
      (settingsService.getActiveProvider as any).mockResolvedValue(null);
      const result = await service.getAllLinks(orgId);
      expect(result).toEqual([]);
    });

    it('returns empty array when adapter has no listLinks', async () => {
      const adapter = createMockAdapter('bitly', { caps: { statistics: false } });
      delete (adapter as any).listLinks;
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.getAllLinks(orgId);
      expect(result).toEqual([]);
    });

    it('returns paginated link list from adapter (single page)', async () => {
      const listResult: ShortLinkStat[] = [
        { short: 'https://bit.ly/a', original: 'https://example.com/1', clicks: '5' },
      ];
      const adapter = createMockAdapter('bitly', { listResult });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.getAllLinks(orgId);
      expect(result).toEqual(listResult);
      expect(adapter.listLinks).toHaveBeenCalledWith(
        expect.objectContaining({ orgId, credentials: { apiKey: 'key' } }),
        1,
      );
    });

    // N5: pagination — multiple pages until fewer than 50 results
    it('iterates pages when adapter.listLinks returns full pages', async () => {
      const page1 = Array.from({ length: 50 }, (_, i) => ({
        short: `https://bit.ly/p1-${i}`, original: `https://ex.com/${i}`, clicks: '1',
      }));
      const page2 = Array.from({ length: 20 }, (_, i) => ({
        short: `https://bit.ly/p2-${i}`, original: `https://ex.com/${i + 50}`, clicks: '2',
      }));
      let callCount = 0;
      const adapter = createMockAdapter('bitly', { domain: 'bit.ly' });
      adapter.listLinks = vi.fn().mockImplementation(async (_ctx: any, page: number) => {
        callCount++;
        if (page === 1) return page1;
        if (page === 2) return page2;
        return [];
      });
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.getAllLinks(orgId);
      expect(callCount).toBe(2);
      expect(result).toHaveLength(70);
    });

    it('stops at maxPages even if every page returns 50 results', async () => {
      const fullPage = Array.from({ length: 50 }, (_, i) => ({
        short: `https://bit.ly/${i}`, original: `https://ex.com/${i}`, clicks: '0',
      }));
      const adapter = createMockAdapter('bitly', { domain: 'bit.ly' });
      adapter.listLinks = vi.fn().mockResolvedValue(fullPage);
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.getAllLinks(orgId);
      // maxPages = 10, so 10 * 50 = 500
      expect(result).toHaveLength(500);
    });

    it('returns empty array on adapter error', async () => {
      const adapter = createMockAdapter('bitly', {});
      adapter.listLinks = async () => { throw new Error('API error'); };
      adapterMap.set(adapter.identifier, adapter);
      (settingsService.getActiveProvider as any).mockResolvedValue(makeActiveProvider('bitly'));

      const result = await service.getAllLinks(orgId);
      expect(result).toEqual([]);
    });
  });
});
