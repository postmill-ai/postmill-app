import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createOpenAI } from '@ai-sdk/openai';
import { OpenAIAdapter } from '../ai.adapter';

vi.mock('@ai-sdk/openai', () => ({
  createOpenAI: vi.fn(() => ({
    languageModel: vi.fn(() => ({ modelId: 'gpt-4.1' })),
    chat: vi.fn((modelId: string) => ({ modelId })),
    responses: vi.fn((modelId: string) => ({ modelId })),
    imageModel: vi.fn(function() { return {}; }),
    textEmbeddingModel: vi.fn(function() { return {}; }),
    speechModel: vi.fn(function() { return {}; }),
  })),
}));

vi.mock('@langchain/openai', () => ({
  ChatOpenAI: vi.fn(function() { return {}; }),
}));

describe('OpenAIAdapter', () => {
  let adapter: OpenAIAdapter;

  beforeEach(() => {
    vi.clearAllMocks();
    adapter = new OpenAIAdapter();
  });

  describe('metadata', () => {
    it('has identifier "openai"', () => {
      expect(adapter.identifier).toBe('openai');
    });

    it('has type "direct"', () => {
      expect(adapter.type).toBe('direct');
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

    it('has credentialFields for apiKey, baseURL, and organization', () => {
      const keys = adapter.credentialFields.map(f => f.key);
      expect(keys).toContain('apiKey');
      expect(keys).toContain('baseURL');
      expect(keys).toContain('organization');
    });
  });

  describe('listModels', () => {
    it('returns an array of ModelInfo', async () => {
      const models = await adapter.listModels({ apiKey: 'sk-test' });
      expect(Array.isArray(models)).toBe(true);
      expect(models.length).toBeGreaterThan(0);

      const gpt4 = models.find(m => m.id === 'gpt-4.1');
      expect(gpt4).toBeDefined();
      expect(gpt4?.kind).toBe('text');
      expect(gpt4?.capabilities.text).toBe(true);

      const embedding = models.find(m => m.id === 'text-embedding-3-small');
      expect(embedding).toBeDefined();
      expect(embedding?.kind).toBe('embedding');
      expect(embedding?.dimension).toBe(1536);

      const image = models.find(m => m.id === 'dall-e-3');
      expect(image).toBeDefined();
      expect(image?.kind).toBe('image');
    });

    it('advertises Whisper as speech-only, never as a text/chat model', async () => {
      const models = await adapter.listModels({ apiKey: 'sk-test' });
      const whisper = models.find(m => m.id === 'whisper-1');
      expect(whisper).toBeDefined();
      expect(whisper?.capabilities.speech).toBe(true);
      expect(whisper?.capabilities.text).toBe(false);
      expect(whisper?.capabilities.tools).toBe(false);
    });

    it('does not throw on bad credentials (returns static catalog)', async () => {
      const models = await adapter.listModels({});
      expect(Array.isArray(models)).toBe(true);
    });
  });

  describe('validateCredentials', () => {
    it('returns error for empty apiKey', async () => {
      const result = await adapter.validateCredentials({});
      expect(result.ok).toBe(false);
      expect(result.error).toBeDefined();
    });

    // 0.4: baseURL is free-text — no global fetch without the injected safe fetch.
    it('returns cannot-validate when no safe fetch is injected', async () => {
      const result = await adapter.validateCredentials({ apiKey: 'sk-test' });
      expect(result).toEqual({ ok: false, error: 'cannot validate' });
    });

    it('uses the injected safe fetch and does not run a paid generation (5.15)', async () => {
      const safeFetch = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
      adapter.setSafeFetch(safeFetch);
      const result = await adapter.validateCredentials({ apiKey: 'sk-test', baseURL: 'https://api.openai.com/v1' });
      expect(result).toEqual({ ok: true });
      expect(safeFetch).toHaveBeenCalledWith(
        'https://api.openai.com/v1/models',
        expect.objectContaining({ headers: expect.anything() }),
      );
      // 5.15: no paid doGenerate fallback — the SDK provider is never built here.
      expect(createOpenAI).not.toHaveBeenCalled();
    });

    it('propagates an SSRF rejection instead of reflecting a body (0.4)', async () => {
      const safeFetch = vi.fn().mockRejectedValue(new Error('SSRF: non-public host'));
      adapter.setSafeFetch(safeFetch);
      await expect(
        adapter.validateCredentials({ apiKey: 'sk-test', baseURL: 'http://169.254.169.254/latest' }),
      ).rejects.toThrow(/SSRF/);
    });

    it('returns a failed-connection result for a DNS transport error (KAN-1237)', async () => {
      const err = Object.assign(new Error('getaddrinfo ENOTFOUND api.openai.com'), {
        code: 'ENOTFOUND',
      });
      const safeFetch = vi.fn().mockRejectedValue(err);
      adapter.setSafeFetch(safeFetch);
      const result = await adapter.validateCredentials({
        apiKey: 'sk-test',
        baseURL: 'https://api.openai.com/v1',
      });
      expect(result).toEqual({ ok: false, error: 'Could not reach the Base URL (ENOTFOUND)' });
    });

    it('returns a failed-connection result for a timeout (KAN-1237)', async () => {
      const safeFetch = vi
        .fn()
        .mockRejectedValue(new Error('safeFetch request timed out after 30000ms'));
      adapter.setSafeFetch(safeFetch);
      const result = await adapter.validateCredentials({ apiKey: 'sk-test' });
      expect(result).toEqual({
        ok: false,
        error: 'safeFetch request timed out after 30000ms',
      });
    });

    it('uses a generic safe message for an unclassified transport failure (KAN-1237)', async () => {
      const safeFetch = vi.fn().mockRejectedValue(new Error('fetch failed'));
      adapter.setSafeFetch(safeFetch);
      const result = await adapter.validateCredentials({ apiKey: 'sk-test' });
      expect(result).toEqual({ ok: false, error: 'Could not reach the Base URL' });
    });

    it('maps 401 to a generic invalid-key message', async () => {
      const safeFetch = vi.fn().mockResolvedValue(new Response('internal', { status: 401 }));
      adapter.setSafeFetch(safeFetch);
      const result = await adapter.validateCredentials({ apiKey: 'bad', baseURL: 'https://api.openai.com/v1' });
      expect(result).toEqual({ ok: false, error: 'Invalid API key' });
    });
  });

  describe('createLanguageModel', () => {
    it('returns a language model', () => {
      const model = adapter.createLanguageModel({ apiKey: 'sk-test' }, 'gpt-4.1');
      expect(model).toBeDefined();
      expect((model as any).modelId).toBe('gpt-4.1');
    });

    it('refuses to dispatch the transcription-only Whisper model to chat', () => {
      expect(() => adapter.createLanguageModel({ apiKey: 'sk-test' }, 'whisper-1')).toThrow(
        /not a text-generation model/,
      );
      // The provider (and therefore provider.chat) is never built for Whisper.
      expect(createOpenAI).not.toHaveBeenCalled();
    });

    it.each([undefined, 'https://api.openai.com/v1', 'https://api.openai.com/v1/'])(
      'keeps the SDK default fetch for the canonical endpoint: %s',
      (baseURL) => {
        adapter.setSafeFetch(vi.fn());
        adapter.createLanguageModel({ apiKey: 'sk-test', ...(baseURL ? { baseURL } : {}) }, 'gpt-6-luna');
        expect(vi.mocked(createOpenAI).mock.calls.at(-1)![0]).toEqual(
          expect.objectContaining({ fetch: undefined }),
        );
      },
    );
  });

  describe('createLangchainModel', () => {
    it('returns a langchain model', () => {
      const model = adapter.createLangchainModel({ apiKey: 'sk-test' }, 'gpt-4.1', { temperature: 0.7 });
      expect(model).toBeDefined();
    });

    it('refuses to dispatch Whisper through LangChain chat', () => {
      expect(() => adapter.createLangchainModel({ apiKey: 'sk-test' }, 'whisper-1')).toThrow(
        /not a text-generation model/,
      );
    });
  });

  describe('createImageModel', () => {
    it('returns an image model', () => {
      const model = adapter.createImageModel!({ apiKey: 'sk-test' }, 'dall-e-3');
      expect(model).toBeDefined();
    });

    it('returns an image model for any model id (delegates to provider)', () => {
      const model = adapter.createImageModel!({ apiKey: 'sk-test' }, 'gpt-4.1');
      expect(model).toBeDefined();
    });
  });

  describe('createEmbeddingModel', () => {
    it('returns an embedding model', () => {
      const model = adapter.createEmbeddingModel!({ apiKey: 'sk-test' }, 'text-embedding-3-small');
      expect(model).toBeDefined();
    });
  });

  describe('createSpeechModel', () => {
    it('returns a speech model', () => {
      const model = adapter.createSpeechModel!({ apiKey: 'sk-test' }, 'tts-1');
      expect(model).toBeDefined();
    });
  });
});
