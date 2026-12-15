import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@openrouter/ai-sdk-provider', () => ({
  createOpenRouter: vi.fn(() => ({
    languageModel: vi.fn(() => ({
      doGenerate: vi.fn().mockResolvedValue({}),
    })),
    imageModel: vi.fn(function() { return {}; }),
    textEmbeddingModel: vi.fn(function() { return {}; }),
  })),
}));

vi.mock('@langchain/openai', () => ({
  ChatOpenAI: vi.fn(function() { return {}; }),
}));

import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { ChatOpenAI } from '@langchain/openai';
import { OpenRouterAdapter, openrouterAiModule } from '../ai.adapter';

describe('OpenRouterAdapter', () => {
  let adapter: OpenRouterAdapter;

  beforeEach(() => {
    vi.clearAllMocks();
    adapter = new OpenRouterAdapter();
    adapter.setSafeFetch(vi.fn());
  });

  describe('metadata', () => {
    it('has identifier "openrouter"', () => {
      expect(adapter.identifier).toBe('openrouter');
    });

    it('has name "OpenRouter"', () => {
      expect(adapter.name).toBe('OpenRouter');
    });

    it('has type "hub"', () => {
      expect(adapter.type).toBe('hub');
    });

    it('has credentialFields for apiKey and baseURL', () => {
      const keys = adapter.credentialFields.map((f) => f.key);
      expect(keys).toContain('apiKey');
      expect(keys).toContain('baseURL');

      const apiKeyField = adapter.credentialFields.find((f) => f.key === 'apiKey');
      expect(apiKeyField?.required).toBe(true);

      const baseField = adapter.credentialFields.find((f) => f.key === 'baseURL');
      expect(baseField?.required).toBe(false);
      expect(baseField?.placeholder).toBe('https://openrouter.ai/api/v1');
    });

    it('has all capabilities enabled', () => {
      expect(adapter.capabilities).toEqual({
        text: true,
        image: true,
        vision: true,
        embeddings: true,
        speech: true,
        tools: true,
      });
    });
  });

  describe('listModels', () => {
    it('returns multi-provider models', async () => {
      const models = await adapter.listModels({});
      expect(Array.isArray(models)).toBe(true);
      expect(models.length).toBeGreaterThan(0);

      const gpt4o = models.find((m) => m.id === 'openai/gpt-4o');
      expect(gpt4o).toBeDefined();
      expect(gpt4o?.kind).toBe('text');

      const claude = models.find((m) => m.id === 'anthropic/claude-sonnet-4-20250514');
      expect(claude).toBeDefined();

      const embedding = models.find((m) => m.id === 'openai/text-embedding-3-small');
      expect(embedding).toBeDefined();
      expect(embedding?.kind).toBe('embedding');
      expect(embedding?.dimension).toBe(1536);
    });

    it('does not throw on empty credentials', async () => {
      const models = await adapter.listModels({});
      expect(Array.isArray(models)).toBe(true);
    });
  });

  describe('validateCredentials', () => {
    it('returns error for empty apiKey', async () => {
      const result = await adapter.validateCredentials({});
      expect(result.ok).toBe(false);
      expect(result.error).toBe('API key is required');
    });

    it('validates via the free key-metadata read, not paid inference', async () => {
      const safeFetch = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
      adapter.setSafeFetch(safeFetch);
      const result = await adapter.validateCredentials({ apiKey: 'sk-or-test' });
      expect(result).toEqual({ ok: true });
      expect(safeFetch).toHaveBeenCalledWith(
        'https://openrouter.ai/api/v1/key',
        { headers: { Authorization: 'Bearer sk-or-test' } },
      );
      // 5.15: the SDK provider/model is never built, so no doGenerate ping runs.
      expect(createOpenRouter).not.toHaveBeenCalled();
    });

    it('uses a custom baseURL for validation', async () => {
      const safeFetch = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
      adapter.setSafeFetch(safeFetch);
      await adapter.validateCredentials({
        apiKey: 'sk-or-test',
        baseURL: 'https://custom.openrouter.ai/api/v1/',
      });
      expect(safeFetch).toHaveBeenCalledWith(
        'https://custom.openrouter.ai/api/v1/key',
        expect.any(Object),
      );
    });

    it('maps 401/403 to a generic invalid-key message', async () => {
      const safeFetch = vi.fn().mockResolvedValue(new Response('', { status: 401 }));
      adapter.setSafeFetch(safeFetch);
      const result = await adapter.validateCredentials({ apiKey: 'bad-key' });
      expect(result).toEqual({ ok: false, error: 'Invalid API key' });
    });

    it('returns cannot-validate without an injected safe fetch', async () => {
      const bare = new OpenRouterAdapter();
      const result = await bare.validateCredentials({ apiKey: 'sk-or-test' });
      expect(result).toEqual({ ok: false, error: 'cannot validate' });
    });
  });

  describe('createLanguageModel', () => {
    it('returns a language model', () => {
      const model = adapter.createLanguageModel({ apiKey: 'sk-or-test' }, 'openai/gpt-4o');
      expect(model).toBeDefined();
    });

    it('works with custom baseURL in provider cache', () => {
      const model = adapter.createLanguageModel(
        { apiKey: 'sk-or-test', baseURL: 'https://custom.openrouter.ai/api/v1' },
        'anthropic/claude-sonnet-4-20250514',
      );
      expect(model).toBeDefined();
    });
  });

  describe('provider client cache (KAN-1234)', () => {
    it('stays bounded across many distinct credential combinations', () => {
      for (let i = 0; i < 300; i++) {
        adapter.createLanguageModel({ apiKey: `sk-or-rotated-${i}` }, 'openai/gpt-4o');
      }
      expect((adapter as any)._providerCache.size).toBeLessThanOrEqual(256);
    });

    it('drops cached clients on invalidate so a rotated key is not retained', () => {
      adapter.createLanguageModel({ apiKey: 'sk-or-old' }, 'openai/gpt-4o');
      expect((adapter as any)._providerCache.size).toBe(1);

      adapter.invalidate();
      expect((adapter as any)._providerCache.size).toBe(0);

      adapter.createLanguageModel({ apiKey: 'sk-or-old' }, 'openai/gpt-4o');
      expect(createOpenRouter).toHaveBeenCalledTimes(2);
    });

    it('exposes the cache release through the provider module lifecycle hook', () => {
      const moduleAdapter = openrouterAiModule.create({
        fetch: vi.fn(),
      } as any) as any;
      moduleAdapter.createLanguageModel({ apiKey: 'sk-or-old' }, 'openai/gpt-4o');
      expect(moduleAdapter._providerCache.size).toBe(1);

      openrouterAiModule.invalidate?.();

      expect(moduleAdapter._providerCache.size).toBe(0);
    });
  });

  describe('createLangchainModel', () => {
    it('creates a LangChain model for openai/ prefix', () => {
      const model = adapter.createLangchainModel(
        { apiKey: 'sk-or-test' },
        'openai/gpt-4o',
        { temperature: 0.7 },
      );
      expect(model).toBeDefined();
    });

    it('accepts non-openai prefixed model IDs (routed through the OpenRouter endpoint)', () => {
      const model = adapter.createLangchainModel(
        { apiKey: 'sk-or-test' },
        'anthropic/claude-sonnet-4-20250514',
      );
      expect(model).toBeDefined();
      expect(ChatOpenAI).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'anthropic/claude-sonnet-4-20250514' }),
      );
    });

    it('uses custom baseURL when provided', () => {
      const model = adapter.createLangchainModel(
        { apiKey: 'sk-or-test', baseURL: 'https://custom.openrouter.ai/api/v1' },
        'openai/gpt-4o-mini',
      );
      expect(model).toBeDefined();
      expect(ChatOpenAI).toHaveBeenCalledWith(
        expect.objectContaining({
          configuration: expect.objectContaining({ baseURL: 'https://custom.openrouter.ai/api/v1' }),
        }),
      );
    });
  });

  describe('custom endpoint transport', () => {
    const creds = { apiKey: 'sk-or-test', baseURL: 'https://openrouter.example.com/api/v1' };

    it('uses safe fetch for every AI-SDK factory and credential validation', async () => {
      const safeFetch = vi.fn().mockResolvedValue({ ok: true });
      adapter.setSafeFetch(safeFetch);

      adapter.createLanguageModel(creds, 'openai/gpt-4o');
      adapter.createImageModel(creds, 'openai/dall-e-3');
      adapter.createEmbeddingModel(creds, 'openai/text-embedding-3-small');
      await adapter.validateCredentials(creds);

      expect(createOpenRouter).toHaveBeenCalledTimes(1);
      for (const [options] of vi.mocked(createOpenRouter).mock.calls) {
        expect(options).toEqual(expect.objectContaining({ fetch: expect.any(Function) }));
      }
    });

    it('uses safe fetch with the inference timeout for LangChain', async () => {
      const safeFetch = vi.fn().mockResolvedValue(new Response('{}'));
      adapter.setSafeFetch(safeFetch);
      adapter.createLangchainModel(creds, 'openai/gpt-4o');

      const options = vi.mocked(ChatOpenAI).mock.calls[0][0];
      const fetch = options?.configuration?.fetch as typeof globalThis.fetch;
      expect(fetch).toEqual(expect.any(Function));
      await fetch('https://openrouter.example.com/api/v1/chat/completions');
      expect(safeFetch).toHaveBeenCalledWith(
        'https://openrouter.example.com/api/v1/chat/completions',
        expect.objectContaining({ timeoutMs: 300_000 }),
      );
    });

    it('fails closed for custom endpoints without safe fetch', () => {
      const unsafeAdapter = new OpenRouterAdapter();
      expect(() => unsafeAdapter.createLanguageModel(creds, 'openai/gpt-4o'))
        .toThrow('OpenRouter custom base URL requires safe fetch');
      expect(() => unsafeAdapter.createLangchainModel(creds, 'openai/gpt-4o'))
        .toThrow('OpenRouter custom base URL requires safe fetch');
    });
  });

  describe('createImageModel', () => {
    it('returns an image model', () => {
      const model = adapter.createImageModel(
        { apiKey: 'sk-or-test' },
        'openai/dall-e-3',
      );
      expect(model).toBeDefined();
    });
  });

  describe('createEmbeddingModel', () => {
    it('returns an embedding model', () => {
      const model = adapter.createEmbeddingModel(
        { apiKey: 'sk-or-test' },
        'openai/text-embedding-3-small',
      );
      expect(model).toBeDefined();
    });
  });
});
