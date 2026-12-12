import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@ai-sdk/azure', () => ({
  createAzure: vi.fn(() => ({
    languageModel: vi.fn(() => ({
      doGenerate: vi.fn().mockResolvedValue({}),
    })),
    imageModel: vi.fn(function() { return {}; }),
    textEmbeddingModel: vi.fn(function() { return {}; }),
  })),
}));

import { createAzure } from '@ai-sdk/azure';
import { AzureAdapter, azureAiModule } from '../ai.adapter';

describe('AzureAdapter', () => {
  let adapter: AzureAdapter;

  beforeEach(() => {
    vi.clearAllMocks();
    adapter = new AzureAdapter();
  });

  describe('metadata', () => {
    it('has identifier "azure"', () => {
      expect(adapter.identifier).toBe('azure');
    });

    it('has name "Azure OpenAI"', () => {
      expect(adapter.name).toBe('Azure OpenAI');
    });

    it('has type "hub"', () => {
      expect(adapter.type).toBe('hub');
    });

    it('has credentialFields for apiKey, resourceName, and apiVersion', () => {
      const keys = adapter.credentialFields.map((f) => f.key);
      expect(keys).toContain('apiKey');
      expect(keys).toContain('resourceName');
      expect(keys).toContain('apiVersion');

      const apiKeyField = adapter.credentialFields.find((f) => f.key === 'apiKey');
      expect(apiKeyField?.required).toBe(true);

      const resourceField = adapter.credentialFields.find((f) => f.key === 'resourceName');
      expect(resourceField?.required).toBe(true);

      const versionField = adapter.credentialFields.find((f) => f.key === 'apiVersion');
      expect(versionField?.required).toBe(false);
    });

    it('has capabilities (text, image, vision, embeddings, tools)', () => {
      expect(adapter.capabilities).toEqual({
        text: true,
        image: true,
        vision: true,
        embeddings: true,
        speech: false,
        tools: true,
      });
    });
  });

  describe('listModels', () => {
    it('returns GPT and embedding models', async () => {
      const models = await adapter.listModels({});
      expect(Array.isArray(models)).toBe(true);
      expect(models.length).toBeGreaterThan(0);

      const gpt4o = models.find((m) => m.id === 'gpt-4o');
      expect(gpt4o).toBeDefined();
      expect(gpt4o?.kind).toBe('text');
      // Chat LLMs must not be image-flagged — they would surface in media
      // image dropdowns and fail at imageModel().
      expect(gpt4o?.capabilities?.image).toBe(false);

      const dallE = models.find((m) => m.id === 'dall-e-3');
      expect(dallE).toBeDefined();
      expect(dallE?.kind).toBe('image');
      expect(dallE?.capabilities?.image).toBe(true);

      const gptImage = models.find((m) => m.id === 'gpt-image-1');
      expect(gptImage?.kind).toBe('image');

      const embedding = models.find((m) => m.id === 'text-embedding-3-small');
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

    it('returns error for missing resourceName', async () => {
      const result = await adapter.validateCredentials({ apiKey: 'test-key' });
      expect(result.ok).toBe(false);
      expect(result.error).toBe('Azure resource name is required');
    });

    it('rejects a malformed resourceName before fetching', async () => {
      const safeFetch = vi.fn();
      adapter.setSafeFetch(safeFetch);
      const result = await adapter.validateCredentials({
        apiKey: 'test-key',
        resourceName: 'evil.example.com/',
      });
      expect(result).toEqual({ ok: false, error: 'Azure resource name is invalid' });
      expect(safeFetch).not.toHaveBeenCalled();
    });

    it('validates via the free model-catalog read, not paid inference', async () => {
      const safeFetch = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
      adapter.setSafeFetch(safeFetch);
      const result = await adapter.validateCredentials({
        apiKey: 'test-key',
        resourceName: 'my-resource',
      });
      expect(result).toEqual({ ok: true });
      expect(safeFetch).toHaveBeenCalledWith(
        'https://my-resource.openai.azure.com/openai/models?api-version=2024-10-21',
        { headers: { 'api-key': 'test-key' } },
      );
      // 5.15: no SDK model is built, so no doGenerate ping can run.
      expect(createAzure).not.toHaveBeenCalled();
    });

    it('passes an explicit apiVersion through to the catalog read', async () => {
      const safeFetch = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
      adapter.setSafeFetch(safeFetch);
      await adapter.validateCredentials({
        apiKey: 'test-key',
        resourceName: 'my-resource',
        apiVersion: '2024-10-01-preview',
      });
      expect(safeFetch).toHaveBeenCalledWith(
        'https://my-resource.openai.azure.com/openai/models?api-version=2024-10-01-preview',
        expect.any(Object),
      );
    });

    it('maps 401/403 to a generic invalid-key message', async () => {
      const safeFetch = vi.fn().mockResolvedValue(new Response('', { status: 401 }));
      adapter.setSafeFetch(safeFetch);
      const result = await adapter.validateCredentials({
        apiKey: 'bad-key',
        resourceName: 'my-resource',
      });
      expect(result).toEqual({ ok: false, error: 'Invalid API key' });
    });

    it('returns cannot-validate without an injected safe fetch', async () => {
      const result = await adapter.validateCredentials({
        apiKey: 'test-key',
        resourceName: 'my-resource',
      });
      expect(result).toEqual({ ok: false, error: 'cannot validate' });
    });
  });

  describe('module wiring', () => {
    it('injects the safe fetch used by testConnection via create()', async () => {
      const safeFetch = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
      const capability = azureAiModule.create({ fetch: safeFetch } as any);
      const result = await capability.validateCredentials({
        apiKey: 'test-key',
        resourceName: 'my-resource',
      });
      expect(result).toEqual({ ok: true });
      expect(safeFetch).toHaveBeenCalled();
    });
  });

  describe('createLanguageModel', () => {
    it('returns a language model', () => {
      const model = adapter.createLanguageModel(
        { apiKey: 'test-key', resourceName: 'my-resource' },
        'gpt-4o',
      );
      expect(model).toBeDefined();
    });
  });

  describe('createLangchainModel', () => {
    it('throws an error (not installed)', () => {
      expect(() =>
        adapter.createLangchainModel({ apiKey: 'test-key', resourceName: 'my-resource' }, 'gpt-4o'),
      ).toThrow('Azure OpenAI LangChain integration is not installed');
    });
  });

  describe('createImageModel', () => {
    it('returns an image model', () => {
      const model = adapter.createImageModel(
        { apiKey: 'test-key', resourceName: 'my-resource' },
        'dall-e-3',
      );
      expect(model).toBeDefined();
    });
  });

  describe('createEmbeddingModel', () => {
    it('returns an embedding model', () => {
      const model = adapter.createEmbeddingModel(
        { apiKey: 'test-key', resourceName: 'my-resource' },
        'text-embedding-3-small',
      );
      expect(model).toBeDefined();
    });
  });
});
