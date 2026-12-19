import { describe, it, expect, vi, beforeEach } from 'vitest';

const doGenerateMock = vi.fn().mockResolvedValue({});
const getAvailableModelsMock = vi.fn().mockResolvedValue({ models: [] });

vi.mock('@ai-sdk/gateway', () => ({
  createGateway: vi.fn(() => ({
    getAvailableModels: getAvailableModelsMock,
    languageModel: vi.fn(() => ({
      doGenerate: doGenerateMock,
    })),
    imageModel: vi.fn(function() { return {}; }),
    textEmbeddingModel: vi.fn(function() { return {}; }),
  })),
}));

vi.mock('@langchain/openai', () => ({
  ChatOpenAI: vi.fn(function() { return {}; }),
}));

import { ChatOpenAI } from '@langchain/openai';
import { createGateway } from '@ai-sdk/gateway';
import { GatewayAdapter } from '../ai.adapter';

// Emulates the real safeFetch: resolves the request host at call time and
// rejects a loopback/private address with the same `Blocked URL` error the SSRF
// guard throws. `rebind.example` models a tenant host whose DNS now points at
// 127.0.0.1 after the Base URL passed the save-time check (KAN-1480).
function ssrfSafeFetch(resolve: Record<string, string> = {}) {
  return vi.fn(async (input: string | URL) => {
    const url = new URL(String(input));
    const address = resolve[url.hostname] ?? url.hostname;
    if (address === '127.0.0.1' || address === '::1' || address.startsWith('10.')) {
      throw new Error('Blocked URL');
    }
    return new Response('{}', { status: 200 });
  });
}

describe('GatewayAdapter', () => {
  let adapter: GatewayAdapter;

  beforeEach(() => {
    vi.clearAllMocks();
    adapter = new GatewayAdapter();
    adapter.setSafeFetch(ssrfSafeFetch() as any);
  });

  describe('metadata', () => {
    it('has identifier "gateway"', () => {
      expect(adapter.identifier).toBe('gateway');
    });

    it('has name "Vercel AI"', () => {
      expect(adapter.name).toBe('Vercel AI');
    });

    it('has type "hub"', () => {
      expect(adapter.type).toBe('hub');
    });

    it('has credentialFields for apiKey (required) and baseURL (optional)', () => {
      const keys = adapter.credentialFields.map((f) => f.key);
      expect(keys).toContain('apiKey');
      expect(keys).toContain('baseURL');

      const apiKeyField = adapter.credentialFields.find((f) => f.key === 'apiKey');
      expect(apiKeyField?.required).toBe(true);

      // baseURL is optional — the AI Gateway SDK defaults the endpoint when omitted.
      const baseField = adapter.credentialFields.find((f) => f.key === 'baseURL');
      expect(baseField?.required).toBe(false);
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
    it('returns multi-provider gateway models', async () => {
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

    // 5.15: cheap authenticated metadata call, not a paid generation.
    it('validates via getAvailableModels without running paid inference (5.15)', async () => {
      const result = await adapter.validateCredentials({ apiKey: 'gw_test' });
      expect(result).toEqual({ ok: true });
      expect(getAvailableModelsMock).toHaveBeenCalled();
      expect(doGenerateMock).not.toHaveBeenCalled();
    });

    // KAN-1480: the validation client is built for a tenant Base URL too.
    it('passes the safe fetch to the validation client', async () => {
      await adapter.validateCredentials({
        apiKey: 'gw_test',
        baseURL: 'https://rebind.example/v1',
      });
      const options = vi.mocked(createGateway).mock.calls.at(-1)![0] as any;
      expect(options.fetch).toBeTypeOf('function');
    });
  });

  describe('createLanguageModel', () => {
    it('returns a language model', () => {
      const model = adapter.createLanguageModel(
        { apiKey: 'gw_test', baseURL: 'https://gateway.ai.cloudflare.com/v1/test' },
        'openai/gpt-4o',
      );
      expect(model).toBeDefined();
    });

    it('works with different model IDs', () => {
      const creds = { apiKey: 'gw_test', baseURL: 'https://gateway.ai.cloudflare.com/v1/test' };
      const modelA = adapter.createLanguageModel(creds, 'openai/gpt-4o');
      const modelB = adapter.createLanguageModel(creds, 'anthropic/claude-sonnet-4-20250514');
      expect(modelA).toBeDefined();
      expect(modelB).toBeDefined();
    });

    // KAN-1480: a tenant Base URL must not fall back to the SDK's global fetch.
    it('routes a custom base URL through the injected safe fetch', async () => {
      const safeFetch = ssrfSafeFetch({ 'rebind.example': '127.0.0.1' });
      adapter.setSafeFetch(safeFetch as any);

      adapter.createLanguageModel(
        { apiKey: 'gw_test', baseURL: 'https://rebind.example/v1' },
        'openai/gpt-4o',
      );
      const options = vi.mocked(createGateway).mock.calls.at(-1)![0] as any;

      expect(options.fetch).toBeTypeOf('function');
      await expect(
        options.fetch('https://rebind.example/v1/chat/completions', {
          method: 'POST',
          headers: { Authorization: 'Bearer gw_test' },
        }),
      ).rejects.toThrow('Blocked URL');
      expect(safeFetch).toHaveBeenCalledWith(
        'https://rebind.example/v1/chat/completions',
        expect.objectContaining({ method: 'POST', timeoutMs: 300_000 }),
      );
    });

    it('keeps the SDK default fetch for the canonical Gateway endpoint', () => {
      const safeFetch = ssrfSafeFetch();
      adapter.setSafeFetch(safeFetch as any);

      adapter.createLanguageModel({ apiKey: 'gw_test' }, 'openai/gpt-4o');
      const options = vi.mocked(createGateway).mock.calls.at(-1)![0] as any;
      expect(options.baseURL).toBeUndefined();
      expect(options.fetch).toBeUndefined();
      expect(safeFetch).not.toHaveBeenCalled();
    });

    it('refuses a custom base URL when no safe fetch is injected', () => {
      const bare = new GatewayAdapter();
      expect(() =>
        bare.createLanguageModel(
          { apiKey: 'gw_test', baseURL: 'https://rebind.example/v1' },
          'openai/gpt-4o',
        ),
      ).toThrow('Gateway custom base URL requires safe fetch');
    });
  });

  describe('createLangchainModel', () => {
    it('creates a LangChain model for openai/ prefix', () => {
      const model = adapter.createLangchainModel(
        { apiKey: 'gw_test', baseURL: 'https://gateway.ai.cloudflare.com/v1/test' },
        'openai/gpt-4o',
        { temperature: 0.7 },
      );
      expect(model).toBeDefined();
    });

    it('accepts non-openai prefixed model IDs (routed through the gateway endpoint)', () => {
      const model = adapter.createLangchainModel(
        { apiKey: 'gw_test' },
        'anthropic/claude-sonnet-4-20250514',
      );
      expect(model).toBeDefined();
      expect(ChatOpenAI).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'anthropic/claude-sonnet-4-20250514' }),
      );
    });

    it('defaults the LangChain base URL to the gateway endpoint when creds.baseURL is unset', () => {
      // Regression: `baseURL: undefined` made LangChain fall back to
      // api.openai.com, leaking the gateway key to OpenAI.
      adapter.createLangchainModel({ apiKey: 'gw_test' }, 'openai/gpt-4o');
      expect(ChatOpenAI).toHaveBeenCalledWith(
        expect.objectContaining({
          configuration: { baseURL: 'https://ai-gateway.vercel.sh/v1' },
        }),
      );
    });

    it('uses the custom baseURL when provided', () => {
      adapter.createLangchainModel(
        { apiKey: 'gw_test', baseURL: 'https://gateway.ai.cloudflare.com/v1/test' },
        'openai/gpt-4o',
      );
      expect(ChatOpenAI).toHaveBeenCalledWith(
        expect.objectContaining({
          configuration: expect.objectContaining({
            baseURL: 'https://gateway.ai.cloudflare.com/v1/test',
          }),
        }),
      );
    });

    // KAN-1480: LangChain mode forwards tenant credentials too — it must not use
    // the global fetch when a custom Base URL is configured.
    it('routes a custom base URL through the injected safe fetch', async () => {
      const safeFetch = ssrfSafeFetch({ 'rebind.example': '127.0.0.1' });
      adapter.setSafeFetch(safeFetch as any);

      adapter.createLangchainModel(
        { apiKey: 'gw_test', baseURL: 'https://rebind.example/v1' },
        'openai/gpt-4o',
      );
      const fields = vi.mocked(ChatOpenAI).mock.calls.at(-1)![0] as any;

      expect(fields.configuration.fetch).toBeTypeOf('function');
      await expect(
        fields.configuration.fetch('https://rebind.example/v1/chat/completions', { method: 'POST' }),
      ).rejects.toThrow('Blocked URL');
      expect(safeFetch).toHaveBeenCalledWith(
        'https://rebind.example/v1/chat/completions',
        expect.objectContaining({ method: 'POST', timeoutMs: 300_000 }),
      );
    });

    it('keeps the SDK default fetch for the canonical Gateway endpoint', () => {
      adapter.createLangchainModel({ apiKey: 'gw_test' }, 'openai/gpt-4o');
      const fields = vi.mocked(ChatOpenAI).mock.calls.at(-1)![0] as any;
      expect(fields.configuration.baseURL).toBe('https://ai-gateway.vercel.sh/v1');
      expect(fields.configuration.fetch).toBeUndefined();
    });

    it('refuses a custom base URL when no safe fetch is injected', () => {
      const bare = new GatewayAdapter();
      expect(() =>
        bare.createLangchainModel(
          { apiKey: 'gw_test', baseURL: 'https://rebind.example/v1' },
          'openai/gpt-4o',
        ),
      ).toThrow('Gateway custom base URL requires safe fetch');
    });
  });

  describe('custom endpoint transport', () => {
    const creds = { apiKey: 'gw_test', baseURL: 'https://gateway.example.com/v1' };

    it('uses safe fetch for every AI-SDK factory and credential validation', async () => {
      const safeFetch = vi.fn().mockResolvedValue({ ok: true });
      adapter.setSafeFetch(safeFetch);

      adapter.createLanguageModel(creds, 'openai/gpt-4o');
      adapter.createImageModel(creds, 'openai/dall-e-3');
      adapter.createEmbeddingModel(creds, 'openai/text-embedding-3-small');
      await adapter.validateCredentials(creds);

      expect(createGateway).toHaveBeenCalledTimes(2);
      for (const [options] of vi.mocked(createGateway).mock.calls) {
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
      await fetch('https://gateway.example.com/v1/chat/completions');
      expect(safeFetch).toHaveBeenCalledWith(
        'https://gateway.example.com/v1/chat/completions',
        expect.objectContaining({ timeoutMs: 300_000 }),
      );
    });

    it('fails closed for custom endpoints without safe fetch', () => {
      const unsafeAdapter = new GatewayAdapter();
      expect(() => unsafeAdapter.createLanguageModel(creds, 'openai/gpt-4o'))
        .toThrow('Gateway custom base URL requires safe fetch');
      expect(() => unsafeAdapter.createLangchainModel(creds, 'openai/gpt-4o'))
        .toThrow('Gateway custom base URL requires safe fetch');
    });
  });

  describe('createImageModel', () => {
    it('returns an image model', () => {
      const model = adapter.createImageModel(
        { apiKey: 'gw_test', baseURL: 'https://gateway.ai.cloudflare.com/v1/test' },
        'openai/dall-e-3',
      );
      expect(model).toBeDefined();
    });
  });

  describe('createEmbeddingModel', () => {
    it('returns an embedding model', () => {
      const model = adapter.createEmbeddingModel(
        { apiKey: 'gw_test', baseURL: 'https://gateway.ai.cloudflare.com/v1/test' },
        'openai/text-embedding-3-small',
      );
      expect(model).toBeDefined();
    });
  });
});
