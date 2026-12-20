import { describe, it, expect, vi, beforeEach } from 'vitest';


import { ShortioAdapter } from '../shortlink.adapter';
const safeFetch = vi.fn((url: string, options?: RequestInit) => fetch(url, options));
import type { ShortLinkContext } from '@postmill-ai/provider-kernel';

const mockContext: ShortLinkContext = {
  orgId: 'org-1',
  credentials: { secretKey: 'sk_test123', domain: 'myshort.io' },
};

function mockResponse(status: number, body: unknown, ok = status >= 200 && status < 300): Response {
  return {
    ok,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    json: vi.fn().mockResolvedValue(body),
    text: vi.fn().mockResolvedValue(typeof body === 'string' ? body : JSON.stringify(body)),
    headers: new Headers(),
    redirected: false,
    type: 'basic' as ResponseType,
    url: '',
    clone: vi.fn(),
    body: null,
    bodyUsed: false,
    arrayBuffer: vi.fn(),
    blob: vi.fn(),
    formData: vi.fn(),
  } as Response;
}

const domainsResponse = () =>
  mockResponse(200, [{ id: 42, hostname: 'myshort.io', unicodeHostname: 'myshort.io' }]);

describe('ShortioAdapter', () => {
  let adapter: ShortioAdapter;

  beforeEach(() => {
    vi.clearAllMocks();
    adapter = new ShortioAdapter(safeFetch);
  });

  describe('metadata', () => {
    it('has identifier "shortio"', () => {
      expect(adapter.identifier).toBe('shortio');
    });

    it('has name "Short.io"', () => {
      expect(adapter.name).toBe('Short.io');
    });

    it('has authType "apiKey"', () => {
      expect(adapter.authType).toBe('apiKey');
    });

    it('has defaultDomain "short.io"', () => {
      expect(adapter.defaultDomain).toBe('short.io');
    });

    it('has credentialFields with secretKey and domain', () => {
      const keys = adapter.credentialFields.map((f) => f.key);
      expect(keys).toContain('secretKey');
      expect(keys).toContain('domain');
      const secretKeyField = adapter.credentialFields.find((f) => f.key === 'secretKey');
      expect(secretKeyField?.required).toBe(true);
      expect(secretKeyField?.type).toBe('password');
      const domainField = adapter.credentialFields.find((f) => f.key === 'domain');
      expect(domainField?.required).toBe(true);
      expect(domainField?.type).toBe('string');
    });

    it('has all capabilities enabled', () => {
      expect(adapter.capabilities).toEqual({
        create: true,
        expand: true,
        statistics: true,
        bulkStatistics: true,
        customDomain: true,
      });
    });
  });

  describe('resolveDomain', () => {
    it('returns customDomain when provided', () => {
      const ctx: ShortLinkContext = { ...mockContext, customDomain: 'my.link' };
      expect(adapter.resolveDomain(ctx)).toBe('my.link');
    });

    it('returns credentials.domain when no customDomain', () => {
      expect(adapter.resolveDomain(mockContext)).toBe('myshort.io');
    });

    it('returns defaultDomain when no customDomain and no credentials.domain', () => {
      const ctx: ShortLinkContext = { orgId: 'org-1', credentials: { secretKey: 'sk_test123' } };
      expect(adapter.resolveDomain(ctx)).toBe('short.io');
    });
  });

  describe('validateCredentials', () => {
    it('resolves the domain id and lists links with it', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(domainsResponse())
        .mockResolvedValueOnce(mockResponse(200, { links: [] }));

      const result = await adapter.validateCredentials(mockContext);
      expect(result.ok).toBe(true);
      expect(safeFetch).toHaveBeenNthCalledWith(1, 'https://api.short.io/api/domains?limit=300', expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({ Authorization: 'sk_test123' }),
      }));
      expect(safeFetch).toHaveBeenNthCalledWith(2, 'https://api.short.io/api/links?domain_id=42&limit=1', expect.objectContaining({
        method: 'GET',
      }));

      fetchSpy.mockRestore();
    });

    it('matches the configured customDomain instead of credentials.domain', async () => {
      const ctx: ShortLinkContext = { ...mockContext, customDomain: 'go.acme.dev' };
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(mockResponse(200, [
          { id: 7, hostname: 'myshort.io' },
          { id: 99, hostname: 'go.acme.dev' },
        ]))
        .mockResolvedValueOnce(mockResponse(200, { links: [] }));

      const result = await adapter.validateCredentials(ctx);
      expect(result.ok).toBe(true);
      expect(safeFetch).toHaveBeenNthCalledWith(2, 'https://api.short.io/api/links?domain_id=99&limit=1', expect.anything());

      fetchSpy.mockRestore();
    });

    it('returns ok: false when the configured domain is not on the account', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(mockResponse(200, [{ id: 7, hostname: 'other.example' }]));

      const result = await adapter.validateCredentials(mockContext);
      expect(result.ok).toBe(false);
      expect(result.error).toContain('Short.io domain "myshort.io" was not found');

      fetchSpy.mockRestore();
    });

    it('returns ok: false on non-2xx list response', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(domainsResponse())
        .mockResolvedValueOnce(mockResponse(401, 'Unauthorized'));

      const result = await adapter.validateCredentials(mockContext);
      expect(result.ok).toBe(false);
      expect(result.error).toContain('Short.io API error (401)');

      fetchSpy.mockRestore();
    });

    it('returns ok: false when listing domains fails', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(mockResponse(401, 'Unauthorized'));

      const result = await adapter.validateCredentials(mockContext);
      expect(result.ok).toBe(false);
      expect(result.error).toContain('Short.io domain list failed (401)');

      fetchSpy.mockRestore();
    });

    it('returns ok: false on network error', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network error'));

      const result = await adapter.validateCredentials(mockContext);
      expect(result.ok).toBe(false);
      expect(result.error).toBe('Network error');

      fetchSpy.mockRestore();
    });
  });

  describe('createShortLink', () => {
    it('creates the link on the documented /links endpoint', async () => {
      const responseBody = { idString: 'abc123', shortURL: 'https://myshort.io/abc123' };
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockResponse(200, responseBody));

      const result = await adapter.createShortLink(mockContext, 'https://example.com/long-url');
      expect(result.shortUrl).toBe('https://myshort.io/abc123');
      expect(result.providerLinkId).toBe('abc123');
      expect(safeFetch).toHaveBeenCalledWith('https://api.short.io/links', expect.objectContaining({
        method: 'POST',
      }));
      expect(safeFetch).not.toHaveBeenCalledWith('https://api.short.io/api/links', expect.anything());

      fetchSpy.mockRestore();
    });

    it('honors the configured customDomain when building the short URL', async () => {
      const ctx: ShortLinkContext = { ...mockContext, customDomain: 'go.acme.dev' };
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockResponse(200, { idString: 'abc123' }));

      const result = await adapter.createShortLink(ctx, 'https://example.com/long-url');
      expect(result.shortUrl).toBe('https://go.acme.dev/abc123');
      // The customDomain is also sent to the API in the request body.
      const [, init] = safeFetch.mock.calls.find(([u]: [string]) => u.endsWith('/links')) as any;
      expect(JSON.parse(init.body).domain).toBe('go.acme.dev');

      fetchSpy.mockRestore();
    });

    it('prefers the API canonical full shortURL when present', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        mockResponse(200, { idString: 'abc123', shortURL: 'https://myshort.io/canon' })
      );

      const result = await adapter.createShortLink(mockContext, 'https://example.com/long-url');
      expect(result.shortUrl).toBe('https://myshort.io/canon');

      fetchSpy.mockRestore();
    });

    it('throws on API error response', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockResponse(400, 'Bad Request', false));

      await expect(adapter.createShortLink(mockContext, 'https://example.com'))
        .rejects.toThrow('Short.io create failed (400)');

      fetchSpy.mockRestore();
    });
  });

  describe('expandShortLink', () => {
    it('returns the long URL from expand response', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockResponse(200, { originalURL: 'https://example.com/original' }));

      const result = await adapter.expandShortLink(mockContext, 'https://myshort.io/abc123');
      expect(result).toBe('https://example.com/original');
      expect(safeFetch).toHaveBeenCalledWith(
        'https://api.short.io/links/expand?domain=myshort.io&path=abc123',
        expect.objectContaining({ method: 'GET' }),
      );

      fetchSpy.mockRestore();
    });

    it('uses the hostname and path from the supplied short URL', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockResponse(200, { originalURL: 'https://example.com/legacy' }));

      const result = await adapter.expandShortLink(mockContext, 'https://old.myshort.io/legacy%20path');
      expect(result).toBe('https://example.com/legacy');
      expect(safeFetch).toHaveBeenCalledWith(
        'https://api.short.io/links/expand?domain=old.myshort.io&path=legacy%20path',
        expect.objectContaining({ method: 'GET' }),
      );

      fetchSpy.mockRestore();
    });

    it('throws on non-200 response', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockResponse(404, 'Not Found', false));

      await expect(adapter.expandShortLink(mockContext, 'https://myshort.io/abc123'))
        .rejects.toThrow('Short.io link lookup failed (404)');

      fetchSpy.mockRestore();
    });
  });

  describe('linkStatistics', () => {
    it('resolves the short URL to the provider link id and reads totalClicks', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(mockResponse(200, {
          idString: 'lnk_abc',
          originalURL: 'https://example.com/1',
          shortURL: 'https://myshort.io/abc',
        }))
        .mockResolvedValueOnce(mockResponse(200, { totalClicks: 42, humanClicks: 30 }));

      const result = await adapter.linkStatistics(mockContext, ['https://myshort.io/abc']);
      expect(result).toEqual([
        { short: 'https://myshort.io/abc', original: 'https://example.com/1', clicks: '42' },
      ]);
      expect(safeFetch).toHaveBeenNthCalledWith(
        1,
        'https://api.short.io/links/expand?domain=myshort.io&path=abc',
        expect.objectContaining({ method: 'GET' }),
      );
      expect(safeFetch).toHaveBeenNthCalledWith(
        2,
        'https://statistics.short.io/statistics/link/lnk_abc?period=total',
        expect.objectContaining({ method: 'GET' }),
      );

      fetchSpy.mockRestore();
    });

    it('looks up links by the hostname in the supplied URL', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(mockResponse(200, {
          idString: 'lnk_old',
          originalURL: 'https://example.com/old',
        }))
        .mockResolvedValueOnce(mockResponse(200, { totalClicks: 7 }));

      const result = await adapter.linkStatistics(mockContext, ['https://old.myshort.io/legacy']);
      expect(result).toEqual([
        { short: 'https://old.myshort.io/legacy', original: 'https://example.com/old', clicks: '7' },
      ]);
      expect(safeFetch).toHaveBeenNthCalledWith(
        1,
        'https://api.short.io/links/expand?domain=old.myshort.io&path=legacy',
        expect.anything(),
      );

      fetchSpy.mockRestore();
    });

    it('omits a link when statistics returns an error', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(mockResponse(200, {
          idString: 'lnk_abc',
          originalURL: 'https://example.com/1',
        }))
        .mockResolvedValueOnce(mockResponse(500, 'Server Error', false));

      const result = await adapter.linkStatistics(mockContext, ['https://myshort.io/abc']);
      expect(result).toEqual([]);

      fetchSpy.mockRestore();
    });

    it('omits a link on fetch error instead of fabricating zero clicks', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network error'));

      await expect(adapter.linkStatistics(mockContext, ['https://myshort.io/a'])).resolves.toEqual([]);

      fetchSpy.mockRestore();
    });

    it('omits a link on non-ok responses instead of fabricating zero clicks', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(mockResponse(500, 'Server Error', false));

      await expect(adapter.linkStatistics(mockContext, ['https://myshort.io/a'])).resolves.toEqual([]);

      fetchSpy.mockRestore();
    });

    it('omits a link when the lookup response has no link id', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(mockResponse(200, { originalURL: 'https://example.com/1' }));

      const result = await adapter.linkStatistics(mockContext, ['https://myshort.io/a']);
      expect(result).toEqual([]);

      fetchSpy.mockRestore();
    });

    it('omits a link that fails and keeps the readable one', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(mockResponse(404, 'Not Found', false))
        .mockResolvedValueOnce(mockResponse(200, { idString: 'lnk_b', originalURL: 'https://example.com/b' }))
        .mockResolvedValueOnce(mockResponse(200, { totalClicks: 9 }));

      const result = await adapter.linkStatistics(mockContext, ['https://myshort.io/a', 'https://myshort.io/b']);
      expect(result).toEqual([
        { short: 'https://myshort.io/b', original: 'https://example.com/b', clicks: '9' },
      ]);

      fetchSpy.mockRestore();
    });
  });

  describe('listLinks', () => {
    it('resolves the domain id and lists links scoped to it', async () => {
      const responseBody = [
        { idString: 'lnk_a', path: 'a', shortURL: 'https://myshort.io/a', originalURL: 'https://example.com/1', clicks: 10 },
        { idString: 'lnk_b', path: 'b', secureShortURL: 'https://myshort.io/b', originalURL: 'https://example.com/2', clicks: 20 },
      ];
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(domainsResponse())
        .mockResolvedValueOnce(mockResponse(200, responseBody));

      const result = await adapter.listLinks(mockContext, 1);
      expect(result).toEqual([
        { short: 'https://myshort.io/a', original: 'https://example.com/1', clicks: '10' },
        { short: 'https://myshort.io/b', original: 'https://example.com/2', clicks: '20' },
      ]);
      expect(safeFetch).toHaveBeenNthCalledWith(
        2,
        'https://api.short.io/api/links?domain_id=42&page=1&limit=50',
        expect.objectContaining({ method: 'GET' }),
      );

      fetchSpy.mockRestore();
    });

    it('falls back to the configured domain plus the link path', async () => {
      const responseBody = [
        { idString: 'lnk_a', path: 'a', originalURL: 'https://example.com/1' },
      ];
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(domainsResponse())
        .mockResolvedValueOnce(mockResponse(200, responseBody));

      const result = await adapter.listLinks(mockContext, 1);
      expect(result).toEqual([
        { short: 'https://myshort.io/a', original: 'https://example.com/1', clicks: '0' },
      ]);

      fetchSpy.mockRestore();
    });

    it('throws on API error', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(domainsResponse())
        .mockResolvedValueOnce(mockResponse(500, 'Server Error', false));

      await expect(adapter.listLinks(mockContext, 1))
        .rejects.toThrow('Short.io list failed (500)');

      fetchSpy.mockRestore();
    });

    it('throws when the configured domain is not on the account', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(mockResponse(200, [{ id: 7, hostname: 'other.example' }]));

      await expect(adapter.listLinks(mockContext, 1))
        .rejects.toThrow('Short.io domain "myshort.io" was not found');

      fetchSpy.mockRestore();
    });
  });

  describe('safeFetch usage', () => {
    it('uses safeFetch (not bare fetch) for API calls', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(domainsResponse())
        .mockResolvedValueOnce(mockResponse(200, { links: [] }));

      await adapter.validateCredentials(mockContext);

      expect(safeFetch).toHaveBeenCalled();
      expect(fetchSpy).toHaveBeenCalled();

      fetchSpy.mockRestore();
    });
  });
});
