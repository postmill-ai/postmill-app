import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@ai-sdk/openai', () => ({
  createOpenAI: vi.fn(() => ({
    languageModel: vi.fn(() => ({ modelId: 'test-model' })),
    imageModel: vi.fn(function() { return {}; }),
    textEmbeddingModel: vi.fn(function() { return {}; }),
  })),
}));

vi.mock('@langchain/openai', () => ({
  ChatOpenAI: vi.fn(function() { return {}; }),
}));

import { createOpenAI } from '@ai-sdk/openai';
import { OpenAICompatibleAdapter, BoundedProviderCache } from '../domains/ai-helpers';

describe('BoundedProviderCache (4.11)', () => {
  it('evicts the least-recently-used entry past the cap', () => {
    const cache = new BoundedProviderCache<number>(2);
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('c', 3); // evicts 'a' (LRU)
    expect(cache.size).toBe(2);
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('b')).toBe(2);
    expect(cache.get('c')).toBe(3);
  });

  it('refreshes recency on read so the touched entry survives', () => {
    const cache = new BoundedProviderCache<number>(2);
    cache.set('a', 1);
    cache.set('b', 2);
    cache.get('a'); // 'a' now most-recently-used
    cache.set('c', 3); // evicts 'b' instead of 'a'
    expect(cache.get('a')).toBe(1);
    expect(cache.get('b')).toBeUndefined();
  });

  it('stays bounded under many rotated keys', () => {
    const cache = new BoundedProviderCache<number>(256);
    for (let i = 0; i < 10_000; i++) cache.set(`key-${i}`, i);
    expect(cache.size).toBe(256);
  });

  it('clears every entry on demand so rotated credentials are released', () => {
    const cache = new BoundedProviderCache<number>(4);
    cache.set('old-key', 1);
    cache.set('new-key', 2);
    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.get('old-key')).toBeUndefined();
    expect(cache.get('new-key')).toBeUndefined();
  });
});

describe('OpenAICompatibleAdapter', () => {
  let adapter: OpenAICompatibleAdapter;

  beforeEach(() => {
    vi.clearAllMocks();
    adapter = new OpenAICompatibleAdapter(
      'test-hub',
      'Test Hub',
      'https://api.test-hub.com/v1',
      { text: true, image: true, vision: false, embeddings: false, speech: false, tools: true },
    );
  });

  // The runtime always injects the SSRF-safe fetch via create(ctx); model
  // construction with an org-supplied baseURL refuses without it.
  const injectSafeFetch = () =>
    adapter.setSafeFetch(vi.fn(async () => new Response('{}')) as any);

  describe('metadata', () => {
    it('uses the provided identifier', () => {
      expect(adapter.identifier).toBe('test-hub');
    });

    it('uses the provided name', () => {
      expect(adapter.name).toBe('Test Hub');
    });

    it('defaults to "hub" type when not specified', () => {
      expect(adapter.type).toBe('hub');
    });

    it('allows overriding the type to "direct"', () => {
      const directAdapter = new OpenAICompatibleAdapter(
        'direct-id',
        'Direct',
        'https://api.example.com/v1',
        undefined,
        undefined,
        'direct',
      );
      expect(directAdapter.type).toBe('direct');
    });

    it('has credentialFields for apiKey and baseURL', () => {
      const keys = adapter.credentialFields.map((f) => f.key);
      expect(keys).toContain('apiKey');
      expect(keys).toContain('baseURL');
      expect(adapter.credentialFields.find((f) => f.key === 'apiKey')?.required).toBe(true);
    });

    it('has baseURL credential with the provided URL as placeholder', () => {
      const baseField = adapter.credentialFields.find((f) => f.key === 'baseURL');
      expect(baseField?.placeholder).toBe('https://api.test-hub.com/v1');
    });

    it('keeps baseURL optional by default', () => {
      const baseField = adapter.credentialFields.find((f) => f.key === 'baseURL');
      expect(baseField?.required).toBe(false);
    });

    it('marks baseURL required when opts.requireBaseURL is set', () => {
      const strict = new OpenAICompatibleAdapter(
        'generic',
        'Generic',
        '',
        undefined,
        undefined,
        'hub',
        { requireBaseURL: true },
      );
      const baseField = strict.credentialFields.find((f) => f.key === 'baseURL');
      expect(baseField?.required).toBe(true);
      // No canonical URL → generic placeholder
      expect(baseField?.placeholder).toBe('https://api.example.com/v1');
    });

    it('reflects the provided capabilities', () => {
      expect(adapter.capabilities).toEqual({
        text: true,
        image: true,
        vision: false,
        embeddings: false,
        speech: false,
        tools: true,
      });
    });
  });

  describe('listModels', () => {
    it('returns default models when apiKey or baseURL is missing', async () => {
      const models = await adapter.listModels({});
      expect(Array.isArray(models)).toBe(true);
      expect(models.length).toBe(1);
      expect(models[0].id).toBe('default');
      expect(models[0].label).toContain('Test Hub');
    });

    it('returns default models when only apiKey is provided without baseURL', async () => {
      const models = await adapter.listModels({ apiKey: 'test-key' });
      expect(models.length).toBe(1);
      expect(models[0].id).toBe('default');
    });

    it('returns default models when fetch fails', async () => {
      const models = await adapter.listModels({
        apiKey: 'test-key',
        baseURL: 'https://invalid.example.com/v1',
      });
      expect(Array.isArray(models)).toBe(true);
      expect(models[0].id).toBe('default');
    });
  });

  describe('validateCredentials', () => {
    it('returns error for empty apiKey', async () => {
      const result = await adapter.validateCredentials({});
      expect(result.ok).toBe(false);
      expect(result.error).toBe('API key is required');
    });

    it('falls back to the default baseURL when none is provided', async () => {
      // baseURL is optional: with no creds.baseURL the adapter validates against
      // its canonical endpoint rather than erroring that a base URL is required.
      const result = await adapter.validateCredentials({ apiKey: 'test-key' });
      expect(result.ok).toBe(false);
      expect(result.error).toBeDefined();
      expect(result.error).not.toBe('Base URL is required to validate credentials');
    });

    it('returns error on network failure', async () => {
      const result = await adapter.validateCredentials({
        apiKey: 'test-key',
        baseURL: 'https://invalid.example.com/v1',
      });
      expect(result.ok).toBe(false);
      expect(result.error).toBeDefined();
    });
  });

  describe('createLanguageModel', () => {
    beforeEach(() => injectSafeFetch());
    it('returns a language model for the given model id', () => {
      const model = adapter.createLanguageModel(
        { apiKey: 'test-key', baseURL: 'https://api.example.com/v1' },
        'test-model-1',
      );
      expect(model).toBeDefined();
    });

    it('works with multiple model ids', () => {
      const creds = { apiKey: 'test-key', baseURL: 'https://api.example.com/v1' };
      const modelA = adapter.createLanguageModel(creds, 'model-a');
      const modelB = adapter.createLanguageModel(creds, 'model-b');
      expect(modelA).toBeDefined();
      expect(modelB).toBeDefined();
    });

    // KAN-1234: the bounded cache alone leaves a rotated key reachable until
    // 256 newer entries evict it; the module lifecycle hook must clear it.
    it('drops cached clients on invalidate so a rotated key is not retained', () => {
      adapter.createLanguageModel({ apiKey: 'sk-old' }, 'm');
      expect((adapter as any)._providerCache.size).toBe(1);

      adapter.invalidate();
      expect((adapter as any)._providerCache.size).toBe(0);
    });
  });

  describe('createLangchainModel', () => {
    beforeEach(() => injectSafeFetch());
    it('builds a ChatOpenAI instance with options', () => {
      const model = adapter.createLangchainModel(
        { apiKey: 'test-key', baseURL: 'https://api.example.com/v1' },
        'langchain-model',
        { temperature: 0.7, topP: 0.9, maxTokens: 2048 },
      );
      expect(model).toBeDefined();
    });

    it('handles missing optional parameters', () => {
      const model = adapter.createLangchainModel(
        { apiKey: 'test-key', baseURL: 'https://api.example.com/v1' },
        'simple-model',
      );
      expect(model).toBeDefined();
    });

    it('handles missing baseURL gracefully', () => {
      const model = adapter.createLangchainModel({ apiKey: 'test-key' }, 'test-model');
      expect(model).toBeDefined();
    });
  });

  describe('createImageModel', () => {
    beforeEach(() => injectSafeFetch());
    it('returns an image model when called', () => {
      const model = adapter.createImageModel(
        { apiKey: 'test-key', baseURL: 'https://api.example.com/v1' },
        'test-image-model',
      );
      expect(model).toBeDefined();
    });
  });

  describe('createEmbeddingModel', () => {
    beforeEach(() => injectSafeFetch());
    it('returns an embedding model', () => {
      const model = adapter.createEmbeddingModel(
        { apiKey: 'test-key', baseURL: 'https://api.example.com/v1' },
        'test-embedding-model',
      );
      expect(model).toBeDefined();
    });
  });

  // 0.4: the `${baseURL}/models` call must go through the injected SSRF-safe
  // fetch — never the global fetch on a free-text tenant baseURL.
  describe('SSRF safe fetch (0.4)', () => {
    it('listModels does not hit the global fetch when no safe fetch is injected', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const models = await adapter.listModels({ apiKey: 'test-key', baseURL: 'https://api.example.com/v1' });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(models[0].id).toBe('default');
      fetchSpy.mockRestore();
    });

    it('validateCredentials returns cannot-validate when no safe fetch is injected', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const result = await adapter.validateCredentials({ apiKey: 'test-key', baseURL: 'https://api.example.com/v1' });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(result).toEqual({ ok: false, error: 'cannot validate' });
      fetchSpy.mockRestore();
    });

    it('validateCredentials uses the injected safe fetch, not the global fetch', async () => {
      const globalSpy = vi.spyOn(globalThis, 'fetch');
      const safeFetch = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
      adapter.setSafeFetch(safeFetch);
      const result = await adapter.validateCredentials({ apiKey: 'test-key', baseURL: 'https://api.example.com/v1' });
      expect(result).toEqual({ ok: true });
      expect(safeFetch).toHaveBeenCalledWith(
        'https://api.example.com/v1/models',
        expect.objectContaining({ headers: expect.anything() }),
      );
      expect(globalSpy).not.toHaveBeenCalled();
      globalSpy.mockRestore();
    });

    it('validateCredentials propagates an SSRF rejection instead of reflecting a body', async () => {
      const safeFetch = vi.fn().mockRejectedValue(new Error('SSRF: refusing to fetch a non-public host'));
      adapter.setSafeFetch(safeFetch);
      await expect(
        adapter.validateCredentials({ apiKey: 'test-key', baseURL: 'http://169.254.169.254/latest' }),
      ).rejects.toThrow(/SSRF/);
    });

    it('validateCredentials maps 401/403 to a generic invalid-key message (no raw body)', async () => {
      const safeFetch = vi.fn().mockResolvedValue(new Response('secret internal body', { status: 401 }));
      adapter.setSafeFetch(safeFetch);
      const result = await adapter.validateCredentials({ apiKey: 'bad', baseURL: 'https://api.example.com/v1' });
      expect(result).toEqual({ ok: false, error: 'Invalid API key' });
    });

    it('validateCredentials surfaces the vendor message from a JSON 401 body', async () => {
      const safeFetch = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: { message: 'Incorrect API key provided. See https://alibabacloud.com/help' } }), { status: 401 }),
      );
      adapter.setSafeFetch(safeFetch);
      const result = await adapter.validateCredentials({ apiKey: 'bad', baseURL: 'https://api.example.com/v1' });
      expect(result).toEqual({
        ok: false,
        error: 'Invalid API key: Incorrect API key provided. See https://alibabacloud.com/help',
      });
    });
  });

  describe('baseURL normalization', () => {
    it('strips trailing slashes from baseURL before calling the safe fetch', async () => {
      const safeFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: [] }), { status: 200 }));
      adapter.setSafeFetch(safeFetch);

      await adapter.validateCredentials({ apiKey: 'test-key', baseURL: 'https://api.example.com/v1//' });

      expect(safeFetch).toHaveBeenCalledWith(
        'https://api.example.com/v1/models',
        expect.objectContaining({ headers: expect.anything() }),
      );
    });

    it.each([
      { input: 'a', expected: 'a/models' },
      { input: 'a/', expected: 'a/models' },
      { input: 'a///', expected: 'a/models' },
    ])('normalizes baseURL "$input" to "$expected" in listModels', async ({ input, expected }) => {
      const safeFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: [] }), { status: 200 }));
      adapter.setSafeFetch(safeFetch);

      await adapter.listModels({ apiKey: 'test-key', baseURL: input });

      expect(safeFetch).toHaveBeenCalledWith(
        expected,
        expect.objectContaining({ headers: expect.anything() }),
      );
    });

    it.each([
      { input: '', expected: '' },
      { input: 'a', expected: 'a' },
      { input: 'a/', expected: 'a' },
      { input: 'a///', expected: 'a' },
    ])('normalizes baseURL "$input" to "$expected" (regex sanity)', ({ input, expected }) => {
      const normalized = (input || '').replace(/(?<![/])\/+$/, '');
      expect(normalized).toBe(expected);
    });
  });
});

describe('OpenAICompatibleAdapter tenant baseURL safety', () => {
  beforeEach(() => {
    vi.mocked(createOpenAI).mockClear();
  });

  it('throws from createLanguageModel when requireBaseURL is set and no baseURL is given', () => {
    const adapter = new OpenAICompatibleAdapter('byo', 'BYO', '', undefined, undefined, 'hub', {
      requireBaseURL: true,
    });
    expect(() => adapter.createLanguageModel({ apiKey: 'k' }, 'm')).toThrow(/Base URL is required/);
  });

  it('throws from createLangchainModel when requireBaseURL is set and no baseURL is given', () => {
    const adapter = new OpenAICompatibleAdapter('byo', 'BYO', '', undefined, undefined, 'hub', {
      requireBaseURL: true,
    });
    expect(() => adapter.createLangchainModel({ apiKey: 'k' }, 'm')).toThrow(/Base URL is required/);
  });

  it('refuses an org-supplied baseURL without the SSRF-safe fetch (no global-fetch fallback)', () => {
    const adapter = new OpenAICompatibleAdapter('hubx', 'HubX', 'https://api.hubx.com/v1');
    expect(() =>
      adapter.createLanguageModel({ apiKey: 'k', baseURL: 'https://tenant.example.com/v1' }, 'm'),
    ).toThrow(/SSRF-safe fetch/);
  });

  it('routes org-supplied baseURL inference through the injected safeFetch', async () => {
    const adapter = new OpenAICompatibleAdapter('hubx', 'HubX', 'https://api.hubx.com/v1');
    const safeFetch = vi.fn(async () => new Response('{}'));
    adapter.setSafeFetch(safeFetch as any);
    adapter.createLanguageModel({ apiKey: 'k', baseURL: 'https://tenant.example.com/v1' }, 'm');
    const call = vi.mocked(createOpenAI).mock.calls.at(-1)![0];
    expect(call.fetch).toBeTypeOf('function');
    await call.fetch('https://tenant.example.com/v1/chat/completions', { method: 'POST' });
    expect(safeFetch).toHaveBeenCalledWith(
      'https://tenant.example.com/v1/chat/completions',
      expect.objectContaining({ method: 'POST', timeoutMs: 300_000 }),
    );
  });

  it('keeps the SDK default fetch for the canonical provider endpoint', () => {
    const adapter = new OpenAICompatibleAdapter('hubx', 'HubX', 'https://api.hubx.com/v1');
    adapter.createLanguageModel({ apiKey: 'k' }, 'm');
    const call = vi.mocked(createOpenAI).mock.calls.at(-1)![0];
    expect(call.fetch).toBeUndefined();
  });

  it('applies an optional IP family to validation, model listing, and canonical inference', async () => {
    const adapter = new OpenAICompatibleAdapter(
      'hubx',
      'HubX',
      'https://api.hubx.com/v1',
      undefined,
      undefined,
      'hub',
      { ipFamily: 4 },
    );
    const safeFetch = vi.fn(async () =>
      new Response(JSON.stringify({ data: [{ id: 'live-model' }] }), { status: 200 }),
    );
    adapter.setSafeFetch(safeFetch as any);

    await adapter.validateCredentials({ apiKey: 'k' });
    await adapter.listModels({ apiKey: 'k' });
    adapter.createLanguageModel({ apiKey: 'k' }, 'm');
    const call = vi.mocked(createOpenAI).mock.calls.at(-1)![0];
    await call.fetch('https://api.hubx.com/v1/chat/completions', { method: 'POST' });

    expect(safeFetch).toHaveBeenCalledTimes(3);
    for (const [, init] of safeFetch.mock.calls) {
      expect(init).toEqual(expect.objectContaining({ ipFamily: 4 }));
    }
    expect(safeFetch).toHaveBeenLastCalledWith(
      'https://api.hubx.com/v1/chat/completions',
      expect.objectContaining({ method: 'POST', timeoutMs: 300_000, ipFamily: 4 }),
    );
  });
});
