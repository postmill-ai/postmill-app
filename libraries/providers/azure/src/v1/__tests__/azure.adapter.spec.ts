import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createAzure } from '@ai-sdk/azure';

vi.mock('@ai-sdk/azure', () => ({
  createAzure: vi.fn(() => ({
    languageModel: vi.fn(() => ({
      doGenerate: vi.fn().mockResolvedValue({}),
    })),
    imageModel: vi.fn(function() { return {}; }),
    textEmbeddingModel: vi.fn(function() { return {}; }),
  })),
}));

vi.mock('@langchain/openai', () => ({
  AzureChatOpenAI: vi.fn(function() { return {}; }),
}));

import { AzureChatOpenAI } from '@langchain/openai';
import { AzureAdapter } from '../ai.adapter';

describe('AzureAdapter', () => {
  let adapter: AzureAdapter;
  let safeFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    safeFetch = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    adapter = new AzureAdapter();
    adapter.setSafeFetch(safeFetch as any);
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

    it('has credentialFields for apiKey, resourceName, apiVersion, and deployment names', () => {
      const keys = adapter.credentialFields.map((f) => f.key);
      expect(keys).toContain('apiKey');
      expect(keys).toContain('resourceName');
      expect(keys).toContain('apiVersion');
      expect(keys).toContain('deploymentName');
      expect(keys).toContain('imageDeploymentName');
      expect(keys).toContain('embeddingDeploymentName');

      const apiKeyField = adapter.credentialFields.find((f) => f.key === 'apiKey');
      expect(apiKeyField?.required).toBe(true);

      const resourceField = adapter.credentialFields.find((f) => f.key === 'resourceName');
      expect(resourceField?.required).toBe(true);
      // Save-time validation uses the same DNS-label rule as the runtime host check.
      expect(resourceField?.pattern).toBe('^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$');

      const versionField = adapter.credentialFields.find((f) => f.key === 'apiVersion');
      expect(versionField?.required).toBe(false);

      for (const key of ['deploymentName', 'imageDeploymentName', 'embeddingDeploymentName']) {
        expect(adapter.credentialFields.find((f) => f.key === key)?.required).toBe(false);
      }
    });

    it('declares a save-time pattern that accepts mixed-case names with no flags', () => {
      const resourceField = adapter.credentialFields.find((f) => f.key === 'resourceName');
      // OrgAiSettingsService compiles the declared `pattern` with `new RegExp(pattern)`
      // (no flags), so the source itself must be case-insensitive.
      const saveTime = new RegExp(resourceField!.pattern!);
      expect(saveTime.test('Contoso-OpenAI')).toBe(true);
      expect(saveTime.test('my-openai-resource')).toBe(true);
      for (const bad of ['127.0.0.1:8443/x#', 'evil.com/x', 'user@host', 'a%2eb', '-ab', 'ab-']) {
        expect(saveTime.test(bad)).toBe(false);
      }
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

    it('rejects a resourceName that is not a DNS label', async () => {
      const result = await adapter.validateCredentials({
        apiKey: 'test-key',
        resourceName: 'evil.com/x',
      });
      expect(result).toEqual({ ok: false, error: 'Azure resource name is invalid' });
    });

    it('cannot validate without an injected safe fetch', async () => {
      const bare = new AzureAdapter();
      const result = await bare.validateCredentials({
        apiKey: 'test-key',
        resourceName: 'my-resource',
      });
      expect(result).toEqual({ ok: false, error: 'cannot validate' });
    });

    it('uses the free authenticated model catalog instead of a paid deployment ping', async () => {
      const safeFetch = vi.fn().mockResolvedValue({ ok: true, status: 200 });
      adapter.setSafeFetch(safeFetch as any);

      const result = await adapter.validateCredentials({
        apiKey: 'az-key',
        resourceName: 'my-resource',
        apiVersion: '2024-10-01-preview',
      });

      expect(result).toEqual({ ok: true });
      expect(safeFetch).toHaveBeenCalledWith(
        'https://my-resource.openai.azure.com/openai/models?api-version=2024-10-01-preview',
        { headers: { 'api-key': 'az-key' } },
      );
      // No SDK client is constructed, so no inference can be billed.
      expect(createAzure).not.toHaveBeenCalled();
    });

    it('falls back to the default API version when none is configured', async () => {
      const safeFetch = vi.fn().mockResolvedValue({ ok: true, status: 200 });
      adapter.setSafeFetch(safeFetch as any);

      await adapter.validateCredentials({
        apiKey: 'az-key',
        resourceName: 'my-resource',
      });

      expect(safeFetch).toHaveBeenCalledWith(
        'https://my-resource.openai.azure.com/openai/models?api-version=2024-10-21',
        { headers: { 'api-key': 'az-key' } },
      );
    });

    it('maps 401 and 403 to Invalid API key', async () => {
      const safeFetch = vi
        .fn()
        .mockResolvedValueOnce({ ok: false, status: 401 })
        .mockResolvedValueOnce({ ok: false, status: 403 });
      adapter.setSafeFetch(safeFetch as any);
      const creds = { apiKey: 'bad', resourceName: 'my-resource' };

      expect(await adapter.validateCredentials(creds)).toEqual({
        ok: false,
        error: 'Invalid API key',
      });
      expect(await adapter.validateCredentials(creds)).toEqual({
        ok: false,
        error: 'Invalid API key',
      });
    });

    it('reports an unexpected status without reflecting the response body', async () => {
      const safeFetch = vi.fn().mockResolvedValue({ ok: false, status: 500 });
      adapter.setSafeFetch(safeFetch as any);

      const result = await adapter.validateCredentials({
        apiKey: 'az-key',
        resourceName: 'my-resource',
      });

      expect(result).toEqual({ ok: false, error: 'Unexpected response: 500' });
    });

    it.each(['../models', 'prod/x', 'prod?x=1', 'prod#x', 'a'.repeat(65)])(
      'rejects the invalid deployment name %s',
      async (imageDeploymentName) => {
        const result = await adapter.validateCredentials({
          apiKey: 'test-key',
          resourceName: 'my-resource',
          imageDeploymentName,
        });
        expect(result).toEqual({
          ok: false,
          error: 'Azure imageDeploymentName is invalid',
        });
      },
    );
  });

  describe('createLanguageModel', () => {
    const lastProvider = () => vi.mocked(createAzure).mock.results.at(-1)?.value as any;

    it('returns a language model', () => {
      const model = adapter.createLanguageModel(
        { apiKey: 'test-key', resourceName: 'my-resource' },
        'gpt-4o',
      );
      expect(model).toBeDefined();
    });

    it('uses the configured chat deployment name instead of the model id', () => {
      adapter.createLanguageModel(
        { apiKey: 'test-key', resourceName: 'my-resource', deploymentName: 'production' },
        'gpt-4o',
      );
      expect(lastProvider().languageModel).toHaveBeenCalledWith('production');
    });

    it('falls back to the model id when no chat deployment is configured', () => {
      adapter.createLanguageModel(
        { apiKey: 'test-key', resourceName: 'my-resource', deploymentName: '   ' },
        'gpt-4o',
      );
      expect(lastProvider().languageModel).toHaveBeenCalledWith('gpt-4o');
    });

    it.each(['127.0.0.1:8443/x#', 'evil.com/x', 'user@host', 'bad.name', 'a/b'])(
      'rejects the non-DNS-label resource name %s before building the provider',
      (resourceName) => {
        expect(() =>
          adapter.createLanguageModel({ apiKey: 'test-key', resourceName }, 'gpt-4o'),
        ).toThrow('Azure resource name is invalid');
        expect(createAzure).not.toHaveBeenCalled();
      },
    );

    it('passes a safe-fetch-backed fetch to the Azure SDK', async () => {
      adapter.createLanguageModel(
        { apiKey: 'test-key', resourceName: 'my-resource' },
        'gpt-4o',
      );
      const options = vi.mocked(createAzure).mock.calls.at(-1)![0] as any;

      expect(options.fetch).toBeTypeOf('function');
      await options.fetch(
        'https://my-resource.openai.azure.com/openai/deployments/gpt-4o/chat/completions',
        { method: 'POST', headers: { 'api-key': 'test-key' } },
      );
      expect(safeFetch).toHaveBeenCalledWith(
        'https://my-resource.openai.azure.com/openai/deployments/gpt-4o/chat/completions',
        expect.objectContaining({
          method: 'POST',
          headers: { 'api-key': 'test-key' },
          timeoutMs: 300_000,
        }),
      );
    });

    it('refuses to fall back to the global fetch when the safe fetch is missing', () => {
      const bare = new AzureAdapter();

      expect(() =>
        bare.createLanguageModel({ apiKey: 'test-key', resourceName: 'my-resource' }, 'gpt-4o'),
      ).toThrow('Azure OpenAI requires the SSRF-safe fetch');
    });
  });

  describe('createLangchainModel', () => {
    it('creates an Azure deployment with credentials and generation options', () => {
      const model = adapter.createLangchainModel(
        { apiKey: 'test-key', resourceName: 'my-resource', apiVersion: '2024-10-01-preview' },
        'gpt-4o',
        { temperature: 0.7, topP: 0.8, maxTokens: 123 },
      );

      expect(model).toBeDefined();
      expect(AzureChatOpenAI).toHaveBeenCalledWith({
        azureOpenAIApiKey: 'test-key',
        azureOpenAIApiInstanceName: 'my-resource',
        azureOpenAIApiDeploymentName: 'gpt-4o',
        azureOpenAIBasePath: 'https://my-resource.openai.azure.com/openai/deployments',
        azureOpenAIApiVersion: '2024-10-01-preview',
        model: 'gpt-4o',
        temperature: 0.7,
        topP: 0.8,
        maxTokens: 123,
        configuration: { fetch: expect.any(Function) },
      });
    });

    it.each(['127.0.0.1:8443/x#', 'evil.com/x', 'user@host', 'bad.name', 'a/b'])(
      'rejects the non-DNS-label resource name %s before constructing the client',
      (resourceName) => {
        expect(() =>
          adapter.createLangchainModel({ apiKey: 'test-key', resourceName }, 'gpt-4o'),
        ).toThrow('Azure resource name is invalid');
        expect(AzureChatOpenAI).not.toHaveBeenCalled();
      },
    );

    it('passes the safe fetch to the LangChain client', async () => {
      adapter.createLangchainModel(
        { apiKey: 'test-key', resourceName: 'my-resource' },
        'gpt-4o',
      );
      const fields = vi.mocked(AzureChatOpenAI).mock.calls.at(-1)![0] as any;

      expect(fields.configuration.fetch).toBeTypeOf('function');
      await fields.configuration.fetch(
        'https://my-resource.openai.azure.com/openai/deployments/gpt-4o/chat/completions',
        { method: 'POST' },
      );
      expect(safeFetch).toHaveBeenCalledWith(
        'https://my-resource.openai.azure.com/openai/deployments/gpt-4o/chat/completions',
        expect.objectContaining({ method: 'POST', timeoutMs: 300_000 }),
      );
    });

    it('uses the GA API version when none is configured', () => {
      adapter.createLangchainModel(
        { apiKey: 'test-key', resourceName: 'my-resource', apiVersion: '' },
        'gpt-4o',
      );

      expect(AzureChatOpenAI).toHaveBeenCalledWith(
        expect.objectContaining({ azureOpenAIApiVersion: '2024-10-21' }),
      );
    });

    it('uses the configured chat deployment name while keeping the catalog model', () => {
      adapter.createLangchainModel(
        { apiKey: 'test-key', resourceName: 'my-resource', deploymentName: 'production' },
        'gpt-4o',
      );

      expect(AzureChatOpenAI).toHaveBeenCalledWith(
        expect.objectContaining({
          azureOpenAIApiDeploymentName: 'production',
          model: 'gpt-4o',
        }),
      );
    });

    it.each(['../models', 'prod/x', 'prod?x=1', 'prod#x', 'a'.repeat(65)])(
      'refuses the invalid deployment name %s before building the client',
      (deploymentName) => {
        expect(() =>
          adapter.createLangchainModel(
            { apiKey: 'test-key', resourceName: 'my-resource', deploymentName },
            'gpt-4o',
          ),
        ).toThrow('Azure deploymentName is invalid');
        expect(AzureChatOpenAI).not.toHaveBeenCalled();
      },
    );
  });

  describe('createImageModel', () => {
    const lastProvider = () => vi.mocked(createAzure).mock.results.at(-1)?.value as any;

    it('returns an image model', () => {
      const model = adapter.createImageModel(
        { apiKey: 'test-key', resourceName: 'my-resource' },
        'dall-e-3',
      );
      expect(model).toBeDefined();
    });

    it('uses the configured image deployment name instead of the model id', () => {
      adapter.createImageModel(
        { apiKey: 'test-key', resourceName: 'my-resource', imageDeploymentName: 'studio-image' },
        'dall-e-3',
      );
      expect(lastProvider().imageModel).toHaveBeenCalledWith('studio-image');
    });

    it('falls back to the model id when no image deployment is configured', () => {
      adapter.createImageModel(
        { apiKey: 'test-key', resourceName: 'my-resource' },
        'dall-e-3',
      );
      expect(lastProvider().imageModel).toHaveBeenCalledWith('dall-e-3');
    });
  });

  describe('createEmbeddingModel', () => {
    const lastProvider = () => vi.mocked(createAzure).mock.results.at(-1)?.value as any;

    it('returns an embedding model', () => {
      const model = adapter.createEmbeddingModel(
        { apiKey: 'test-key', resourceName: 'my-resource' },
        'text-embedding-3-small',
      );
      expect(model).toBeDefined();
    });

    it('uses the configured embedding deployment name instead of the model id', () => {
      adapter.createEmbeddingModel(
        {
          apiKey: 'test-key',
          resourceName: 'my-resource',
          embeddingDeploymentName: 'embeddings-prod',
        },
        'text-embedding-3-small',
      );
      expect(lastProvider().textEmbeddingModel).toHaveBeenCalledWith('embeddings-prod');
    });

    it('falls back to the model id when no embedding deployment is configured', () => {
      adapter.createEmbeddingModel(
        { apiKey: 'test-key', resourceName: 'my-resource' },
        'text-embedding-3-small',
      );
      expect(lastProvider().textEmbeddingModel).toHaveBeenCalledWith('text-embedding-3-small');
    });
  });
});
