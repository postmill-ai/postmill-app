import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ChatOpenAI } from '@langchain/openai';
import { ChatPromptTemplate } from '@langchain/core/prompts';
import { HumanMessage } from '@langchain/core/messages';
import { OutputParserException } from '@langchain/core/output_parsers';
import { RunnableLambda } from '@langchain/core/runnables';
import { z } from 'zod';
import { AIModelProvider } from './ai-model.provider';
import { BadRequestException } from '@nestjs/common';
import { BudgetExceeded, CapabilityNotAvailable, GuardrailViolation, AiConfigurationError } from './governance/errors';
import { ProviderUpstreamError } from '@postmill-ai/provider-kernel';
import { circuitBreakerKey } from './governance/circuit-breaker.service';
import { createChaosEngine, createStandardInjectors, TimeoutInjector } from '@reaatech/agent-chaos-core';
import { truncateContent } from '@reaatech/context-window-planner';

// AI SDK V2 result shape: text lives in a `content` array of parts, and usage uses
// `inputTokens`/`outputTokens` (NOT the V1 `text` / `promptTokens` / `completionTokens`).
const mockDoGenerate = vi.fn().mockImplementation(async (opts: any) => {
  const lastMsg = opts?.prompt?.at(-1)?.content?.[0]?.text || '';
  let text = 'Generated response';
  if (lastMsg.includes('Extract data') || lastMsg.includes('JSON') || lastMsg.includes('json')) {
    text = '{"title": "test"}';
  }
  return {
    content: [{ type: 'text', text }],
    usage: { inputTokens: 10, outputTokens: 20 },
    finishReason: 'stop',
  };
});
const mockLanguageModel = { modelId: 'gpt-4.1', doGenerate: mockDoGenerate };

// The legacy AIProviderRegistry was deleted; the facade now resolves adapters through
// ProviderResolutionService.resolveAI(id). Mock it with the same per-id adapter logic.
vi.mock('@postmill-ai/nestjs-libraries/providers/provider-resolution.service', () => ({
  ProviderResolutionService: class {
    resolveAI = vi.fn().mockImplementation((id: string) => {
      if (id === 'openai') {
        return {
          identifier: 'openai',
          name: 'OpenAI',
          type: 'direct' as const,
          credentialFields: [{ key: 'apiKey', label: 'API Key', type: 'password', required: true }],
          capabilities: { text: true, image: true, vision: true, embeddings: true, speech: true, tools: true },
          listModels: vi.fn().mockResolvedValue([]),
          validateCredentials: vi.fn().mockResolvedValue({ ok: true }),
          createLanguageModel: vi.fn().mockReturnValue(mockLanguageModel),
          createLangchainModel: vi.fn().mockReturnValue({
            invoke: vi.fn().mockResolvedValue({ usage_metadata: { input_tokens: 5, output_tokens: 7 } }),
          }),
          createImageModel: vi.fn().mockReturnValue({ doGenerate: vi.fn().mockResolvedValue({ images: ['b64-image-data'] }) }),
          createEmbeddingModel: vi.fn().mockReturnValue({}),
          createSpeechModel: vi.fn().mockReturnValue({}),
        };
      }
      return undefined;
    });
  },
}));

// Minimal ProviderKernel stub — the facade calls listManifests('ai') for an error
// message and getMetadata('ai', …) for provider model hints.
const mockKernel = {
  listManifests: vi.fn().mockReturnValue([]),
  getMetadata: vi.fn(),
};

const mockGetActiveProvider = vi.fn().mockResolvedValue({
  identifier: 'openai',
  defaultModel: 'gpt-4.1',
  imageModel: undefined,
  credentials: { apiKey: 'sk-test-key' },
});

const mockGetByIdentifier = vi.fn().mockResolvedValue(null);

vi.mock('@postmill-ai/nestjs-libraries/database/prisma/ai-settings/org-ai-settings.service', () => ({
  OrgAiSettingsService: class MockOrgAiSettings {
    getActiveProvider = mockGetActiveProvider;
    getByIdentifier = mockGetByIdentifier;
  },
}));

vi.mock('@postmill-ai/nestjs-libraries/ai/defaults/defaults-resolution.service', () => ({
  DefaultsResolutionService: class MockDefaultsResolutionService {
    resolve = vi.fn().mockResolvedValue(null);
    resolveAll = vi.fn().mockResolvedValue({});
    candidates = vi.fn().mockResolvedValue([]);
  },
}));

const mockSpendLogData: any[] = [];
vi.mock('@postmill-ai/nestjs-libraries/database/prisma/ai-settings/ai-settings.service', () => ({
  AiSettingsService: class MockAiSettings {
    getOrgProviderConfigs = vi.fn().mockResolvedValue([]);
    getSystemSettings = vi.fn().mockResolvedValue(null);
    getBrandProfile = vi.fn().mockResolvedValue(null);
    getPromptTemplates = vi.fn().mockResolvedValue([]);
    createSpendLog = vi.fn().mockImplementation((data: any) => { mockSpendLogData.push(data); });
    upsertBrandProfile = vi.fn();
  },
}));

const mockSettings = {
  id: 'singleton',
  secretSettings: null,
  fallbackProvider: null,
  fallbackImageProvider: null,
  guardrailSettings: null,
  budgetSettings: null,
  observability: null,
  mcpSettings: null,
  ragSettings: null,
};

vi.mock('@postmill-ai/nestjs-libraries/ai/ai-settings.manager', () => ({
  AiSettingsManager: class MockManager {
    getSettings = vi.fn().mockResolvedValue(mockSettings);
    refreshCache = vi.fn();
  },
}));

// The embedding-model lookup reuses the shared 24h catalog cache when running
// against Redis. Tests must exercise the fetcher each time (no cross-test cache).
vi.mock('./defaults/defaults-cache', () => ({
  getOrCacheModelList: vi.fn(
    (_domain: string, _providerId: string, _version: string, _creds: any, fetcher: () => Promise<any>) =>
      fetcher(),
  ),
  bustDefaultsCatalogCache: vi.fn(),
}));

vi.mock('@postmill-ai/nestjs-libraries/ai/governance/telemetry.service', () => ({
  TelemetryService: class MockTelemetry {
    configure = vi.fn();
    // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
    startSpan = vi.fn().mockImplementation((_name: string, fn: Function, _attrs?: any) => fn({ end: vi.fn(), setStatus: vi.fn(), setAttribute: vi.fn() }));
    static ATTR_GEN_AI_SYSTEM = 'gen_ai.system';
    static ATTR_GEN_AI_REQUEST_MODEL = 'gen_ai.request.model';
  },
}));

vi.mock('@postmill-ai/nestjs-libraries/ai/governance/provider-health.service', () => ({
  ProviderHealthService: class MockHealth {
    recordSuccess = vi.fn();
    recordError = vi.fn();
    getHealth = vi.fn();
    getAllHealth = vi.fn().mockReturnValue({});
    isUnhealthy = vi.fn().mockReturnValue(false);
  },
}));

let budgetAllowed = true;
vi.mock('@postmill-ai/nestjs-libraries/ai/governance/budget.service', () => ({
  BudgetService: class MockBudget {
    checkBudget = vi.fn().mockImplementation(async () => ({
      allowed: budgetAllowed,
      reservationId: budgetAllowed ? 'lease-1' : undefined,
    }));
    recordSpend = vi.fn();
    releaseReservation = vi.fn();
    estimateCost = vi.fn().mockResolvedValue(null);
  },
}));

vi.mock('@postmill-ai/nestjs-libraries/ai/governance/guardrail.service', () => ({
  GuardrailService: class MockGuardrail {
    hasActiveOutputGuardrails = vi.fn().mockResolvedValue(true);
    checkInput = vi.fn().mockImplementation(async (text: string) => text);
    checkOutput = vi.fn().mockImplementation(async (text: string) => text);
  },
}));

import { ProviderResolutionService } from '@postmill-ai/nestjs-libraries/providers/provider-resolution.service';
import { AiSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/ai-settings.service';
import { OrgAiSettingsService } from '@postmill-ai/nestjs-libraries/database/prisma/ai-settings/org-ai-settings.service';

import { DefaultsResolutionService } from '@postmill-ai/nestjs-libraries/ai/defaults/defaults-resolution.service';
import { AiSettingsManager } from './ai-settings.manager';
import { TelemetryService } from './governance/telemetry.service';
import { ProviderHealthService } from './governance/provider-health.service';
import { BudgetService } from './governance/budget.service';
import { GuardrailService } from './governance/guardrail.service';

vi.mock('@postmill-ai/nestjs-libraries/brands/brands.service', () => ({
  BrandsService: class MockBrands {
    getBrand = vi.fn().mockResolvedValue(null);
    getDefaultBrand = vi.fn().mockResolvedValue(null);
  },
}));

import { BrandsService } from '@postmill-ai/nestjs-libraries/brands/brands.service';

describe('AIModelProvider', () => {
  let provider: AIModelProvider;
  let resolution: ProviderResolutionService;
  let aiSettings: AiSettingsService;
  let orgAiSettings: OrgAiSettingsService;
  let settingsManager: AiSettingsManager;
  let telemetry: TelemetryService;
  let health: ProviderHealthService;
  let budget: BudgetService;
  let guardrails: GuardrailService;
  let brandsService: BrandsService;
  let defaultsResolution: DefaultsResolutionService;

  beforeEach(() => {
    vi.clearAllMocks();
    (mockKernel.getMetadata as any).mockReset().mockReturnValue(undefined);
    budgetAllowed = true;

    mockGetActiveProvider.mockResolvedValue({
      identifier: 'openai',
      defaultModel: 'gpt-4.1',
      imageModel: undefined,
      credentials: { apiKey: 'sk-test-key' },
    });
    mockGetByIdentifier.mockResolvedValue(null);

    resolution = new (ProviderResolutionService as any)();
    aiSettings = new (AiSettingsService as any)();
    orgAiSettings = new (OrgAiSettingsService as any)();
    settingsManager = new (AiSettingsManager as any)();
    telemetry = new (TelemetryService as any)();
    health = new (ProviderHealthService as any)();
    budget = new (BudgetService as any)();
    guardrails = new (GuardrailService as any)();
    brandsService = new (BrandsService as unknown as new () => BrandsService)();
    defaultsResolution = new (DefaultsResolutionService as any)();

    provider = new AIModelProvider(
      aiSettings as any,
      orgAiSettings as any,
      settingsManager as any,
      telemetry as any,
      health as any,
      budget as any,
      guardrails as any,
      brandsService,
      resolution as any,
      defaultsResolution as any,
      mockKernel as any,
    );
  });

  describe('getSurfaceDefaults', () => {
    it('returns defaults for utility scope', () => {
      const defaults = provider.getSurfaceDefaults('utility');
      expect(defaults.textModel).toBe('gpt-4.1');
      expect(defaults.imageModel).toBe('chatgpt-image-latest');
    });

    it('returns defaults for generator scope with temperature', () => {
      const defaults = provider.getSurfaceDefaults('generator');
      expect(defaults.textModel).toBe('gpt-4.1');
      expect(defaults.imageModel).toBe('chatgpt-image-latest');
      expect(defaults.temperature).toBe(0.7);
    });

    it('returns defaults for agent scope', () => {
      const defaults = provider.getSurfaceDefaults('agent');
      expect(defaults.textModel).toBe('gpt-5.2');
    });

    it('returns defaults for mcp scope', () => {
      const defaults = provider.getSurfaceDefaults('mcp');
      expect(defaults.textModel).toBe('gpt-4.1');
    });
  });

  describe('embeddingModel', () => {
    const makeAdapter = (overrides: Record<string, any> = {}) => ({
      identifier: 'openai',
      name: 'OpenAI',
      type: 'direct' as const,
      credentialFields: [{ key: 'apiKey', label: 'API Key', type: 'password', required: true }],
      capabilities: { text: true, image: true, vision: true, embeddings: true, speech: true, tools: true },
      listModels: vi.fn().mockResolvedValue([]),
      validateCredentials: vi.fn().mockResolvedValue({ ok: true }),
      createLanguageModel: vi.fn().mockReturnValue(mockLanguageModel),
      createLangchainModel: vi.fn(),
      createImageModel: vi.fn(),
      createEmbeddingModel: vi.fn().mockReturnValue({}),
      createSpeechModel: vi.fn(),
      ...overrides,
    });

    it('resolves an embedding-kind catalog model instead of the chat model', async () => {
      const openai = makeAdapter({
        listModels: vi.fn().mockResolvedValue([
          {
            id: 'gpt-4.1',
            label: 'GPT-4.1',
            kind: 'text',
            capabilities: { text: true, image: false, vision: false, embeddings: false, speech: false, tools: true },
          },
          {
            id: 'text-embedding-3-small',
            label: 'Text Embedding 3 Small',
            kind: 'embedding',
            dimension: 1536,
            capabilities: { text: false, image: false, vision: false, embeddings: true, speech: false, tools: false },
          },
        ]),
      });
      (resolution.resolveAI as any).mockReturnValue(openai);

      await provider.embeddingModel('utility', 'org-1');

      expect(openai.createEmbeddingModel).toHaveBeenCalledWith(
        { apiKey: 'sk-test-key' },
        'text-embedding-3-small',
      );
      expect(openai.createEmbeddingModel).not.toHaveBeenCalledWith(
        expect.anything(),
        'gpt-4.1',
      );
    });

    it('honors an explicit embedding model override', async () => {
      const openai = makeAdapter({
        listModels: vi.fn().mockResolvedValue([
          {
            id: 'text-embedding-3-small',
            label: 'Text Embedding 3 Small',
            kind: 'embedding',
            dimension: 1536,
            capabilities: { text: false, image: false, vision: false, embeddings: true, speech: false, tools: false },
          },
        ]),
      });
      (resolution.resolveAI as any).mockReturnValue(openai);

      await provider.embeddingModel('utility', 'org-1', { modelId: 'text-embedding-3-large' });

      expect(openai.createEmbeddingModel).toHaveBeenCalledWith(
        { apiKey: 'sk-test-key' },
        'text-embedding-3-large',
      );
    });

    it('allows an embedding model whose dimension matches the vector store', async () => {
      const openai = makeAdapter({
        listModels: vi.fn().mockResolvedValue([
          {
            id: 'text-embedding-3-small',
            label: 'Text Embedding 3 Small',
            kind: 'embedding',
            dimension: 1536,
            capabilities: { text: false, image: false, vision: false, embeddings: true, speech: false, tools: false },
          },
        ]),
      });
      (resolution.resolveAI as any).mockReturnValue(openai);

      await expect(
        provider.embeddingModel('utility', 'org-1', { dimension: 1536 }),
      ).resolves.toBeDefined();
      expect(openai.createEmbeddingModel).toHaveBeenCalledWith(
        { apiKey: 'sk-test-key' },
        'text-embedding-3-small',
      );
    });

    it('throws CapabilityNotAvailable when the model width does not fit the vector store', async () => {
      const google = makeAdapter({
        listModels: vi.fn().mockResolvedValue([
          {
            id: 'text-embedding-004',
            label: 'Text Embedding 004',
            kind: 'embedding',
            dimension: 768,
            capabilities: { text: false, image: false, vision: false, embeddings: true, speech: false, tools: false },
          },
        ]),
      });
      (resolution.resolveAI as any).mockReturnValue(google);

      await expect(
        provider.embeddingModel('utility', 'org-1', { dimension: 1536 }),
      ).rejects.toBeInstanceOf(CapabilityNotAvailable);
      expect(google.createEmbeddingModel).not.toHaveBeenCalled();
    });

    it('prefers a catalog embedding model whose width matches the vector store', async () => {
      const openai = makeAdapter({
        listModels: vi.fn().mockResolvedValue([
          {
            id: 'text-embedding-3-large',
            label: 'Text Embedding 3 Large',
            kind: 'embedding',
            dimension: 3072,
            capabilities: { text: false, image: false, vision: false, embeddings: true, speech: false, tools: false },
          },
          {
            id: 'text-embedding-3-small',
            label: 'Text Embedding 3 Small',
            kind: 'embedding',
            dimension: 1536,
            capabilities: { text: false, image: false, vision: false, embeddings: true, speech: false, tools: false },
          },
        ]),
      });
      (resolution.resolveAI as any).mockReturnValue(openai);

      await provider.embeddingModel('utility', 'org-1', { dimension: 1536 });

      expect(openai.createEmbeddingModel).toHaveBeenCalledWith(
        { apiKey: 'sk-test-key' },
        'text-embedding-3-small',
      );
      expect(openai.createEmbeddingModel).not.toHaveBeenCalledWith(
        expect.anything(),
        'text-embedding-3-large',
      );
    });

    it('keeps a capability gap when neither the primary nor the fallback can embed', async () => {
      const anthropic = makeAdapter({
        identifier: 'anthropic',
        name: 'Anthropic',
        createEmbeddingModel: undefined,
      });
      const fallback = makeAdapter({
        identifier: 'openai',
        name: 'OpenAI',
        createEmbeddingModel: undefined,
      });
      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'anthropic') return anthropic;
        if (id === 'openai') return fallback;
        return undefined;
      });
      (settingsManager.getSettings as any).mockResolvedValue({
        ...mockSettings,
        fallbackProvider: 'openai',
      });
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'anthropic',
        defaultModel: 'claude-sonnet-4-20250514',
        credentials: { apiKey: 'sk-anthropic' },
      });
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'sk-openai-own' },
        defaultModel: 'gpt-4o',
      });

      await expect(provider.embeddingModel('utility', 'org-1')).rejects.toBeInstanceOf(
        CapabilityNotAvailable,
      );
      expect(health.recordError).not.toHaveBeenCalled();
    });

    it('uses the configured embedding fallback when the primary is text-only', async () => {
      const fallbackDoEmbed = vi.fn().mockResolvedValue({ embeddings: [[0.1, 0.2]] });
      const createFallbackEmbeddingModel = vi.fn().mockReturnValue({ doEmbed: fallbackDoEmbed });
      const anthropic = makeAdapter({
        identifier: 'anthropic',
        name: 'Anthropic',
        createEmbeddingModel: undefined,
      });
      const cohere = makeAdapter({
        identifier: 'cohere',
        listModels: vi.fn().mockResolvedValue([
          {
            id: 'command-r',
            label: 'Command R',
            kind: 'text',
            capabilities: { text: true, image: false, vision: false, embeddings: false, speech: false, tools: true },
          },
          {
            id: 'embed-english-v3.0',
            label: 'Embed English v3',
            kind: 'embedding',
            dimension: 1024,
            capabilities: { text: false, image: false, vision: false, embeddings: true, speech: false, tools: false },
          },
        ]),
        createEmbeddingModel: createFallbackEmbeddingModel,
      });
      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'anthropic') return anthropic;
        if (id === 'cohere') return cohere;
        return undefined;
      });
      (settingsManager.getSettings as any).mockResolvedValue({
        ...mockSettings,
        fallbackProvider: 'cohere',
      });
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'anthropic',
        defaultModel: 'claude-sonnet-4-20250514',
        credentials: { apiKey: 'sk-anthropic' },
      });
      mockGetByIdentifier.mockImplementation((_orgId: string, id: string) =>
        id === 'cohere'
          ? { credentials: { apiKey: 'cohere-own' }, defaultModel: 'command-r' }
          : null,
      );

      const model = await provider.embeddingModel('utility', 'org-1', { dimension: 1024 });

      expect(createFallbackEmbeddingModel).toHaveBeenCalledWith(
        { apiKey: 'cohere-own' },
        'embed-english-v3.0',
      );
      expect(anthropic.createEmbeddingModel).toBeUndefined();
      expect(health.recordSuccess).not.toHaveBeenCalled();
      await expect(model.doEmbed({ values: ['hello'] })).resolves.toEqual({
        embeddings: [[0.1, 0.2]],
      });
      expect(health.recordSuccess).toHaveBeenCalledWith('cohere');
      expect(health.recordError).not.toHaveBeenCalled();
    });

    it('records one fallback-provider charge when the text-only primary uses its embedding fallback', async () => {
      const fallbackDoEmbed = vi.fn().mockResolvedValue({
        embeddings: [[0.1, 0.2]],
        usage: { tokens: 12 },
      });
      const createFallbackEmbeddingModel = vi.fn().mockReturnValue({ doEmbed: fallbackDoEmbed });
      const anthropic = makeAdapter({
        identifier: 'anthropic',
        name: 'Anthropic',
        createEmbeddingModel: undefined,
      });
      const cohere = makeAdapter({
        identifier: 'cohere',
        listModels: vi.fn().mockResolvedValue([
          {
            id: 'embed-english-v3.0',
            label: 'Embed English v3',
            kind: 'embedding',
            dimension: 1024,
            capabilities: { text: false, image: false, vision: false, embeddings: true, speech: false, tools: false },
          },
        ]),
        createEmbeddingModel: createFallbackEmbeddingModel,
      });
      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'anthropic') return anthropic;
        if (id === 'cohere') return cohere;
        return undefined;
      });
      (settingsManager.getSettings as any).mockResolvedValue({
        ...mockSettings,
        fallbackProvider: 'cohere',
      });
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'anthropic',
        defaultModel: 'claude-sonnet-4-20250514',
        credentials: { apiKey: 'sk-anthropic' },
      });
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'cohere-own' },
        defaultModel: 'command-r',
      });

      const model = await provider.embeddingModel('utility', 'org-1', { dimension: 1024 });
      expect(model.providerId).toBe('cohere');
      expect(model.modelId).toBe('embed-english-v3.0');
      await model.doEmbed({ values: ['hello'] });

      expect(budget.recordSpend).toHaveBeenCalledTimes(1);
      expect((budget.recordSpend as any).mock.calls[0][0]).toMatchObject({
        provider: 'cohere',
        model: 'embed-english-v3.0',
        scope: 'utility',
        inputTokens: 12,
        outputTokens: 0,
      });
    });

    it('validates the selected embedding fallback model width against the vector store', async () => {
      const createFallbackEmbeddingModel = vi.fn().mockReturnValue({});
      const anthropic = makeAdapter({
        identifier: 'anthropic',
        name: 'Anthropic',
        createEmbeddingModel: undefined,
      });
      const google = makeAdapter({
        identifier: 'google',
        listModels: vi.fn().mockResolvedValue([
          {
            id: 'text-embedding-004',
            label: 'Text Embedding 004',
            kind: 'embedding',
            dimension: 768,
            capabilities: { text: false, image: false, vision: false, embeddings: true, speech: false, tools: false },
          },
        ]),
        createEmbeddingModel: createFallbackEmbeddingModel,
      });
      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'anthropic') return anthropic;
        if (id === 'google') return google;
        return undefined;
      });
      (settingsManager.getSettings as any).mockResolvedValue({
        ...mockSettings,
        fallbackProvider: 'google',
      });
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'anthropic',
        defaultModel: 'claude-sonnet-4-20250514',
        credentials: { apiKey: 'sk-anthropic' },
      });
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'google-own' },
        defaultModel: 'gemini-2.0-flash',
      });

      await expect(
        provider.embeddingModel('utility', 'org-1', { dimension: 1536 }),
      ).rejects.toBeInstanceOf(CapabilityNotAvailable);
      expect(createFallbackEmbeddingModel).not.toHaveBeenCalled();
    });

    it('throws CapabilityNotAvailable when the catalog has no embedding model', async () => {
      const openai = makeAdapter({
        listModels: vi.fn().mockResolvedValue([
          {
            id: 'gpt-4.1',
            label: 'GPT-4.1',
            kind: 'text',
            capabilities: { text: true, image: false, vision: false, embeddings: false, speech: false, tools: true },
          },
        ]),
      });
      (resolution.resolveAI as any).mockReturnValue(openai);

      await expect(provider.embeddingModel('utility', 'org-1')).rejects.toBeInstanceOf(
        CapabilityNotAvailable,
      );
    });

    it('throws CapabilityNotAvailable when the adapter cannot embed', async () => {
      const openai = makeAdapter({ createEmbeddingModel: undefined });
      (resolution.resolveAI as any).mockReturnValue(openai);

      await expect(provider.embeddingModel('utility', 'org-1')).rejects.toBeInstanceOf(
        CapabilityNotAvailable,
      );
    });

    it('throws CapabilityNotAvailable when the provider returns no embedding model', async () => {
      const openai = makeAdapter({
        createEmbeddingModel: vi.fn().mockReturnValue(undefined),
        listModels: vi.fn().mockResolvedValue([
          {
            id: 'text-embedding-3-small',
            label: 'Text Embedding 3 Small',
            kind: 'embedding',
            capabilities: { text: false, image: false, vision: false, embeddings: true, speech: false, tools: false },
          },
        ]),
      });
      (resolution.resolveAI as any).mockReturnValue(openai);

      await expect(provider.embeddingModel('utility', 'org-1')).rejects.toBeInstanceOf(
        CapabilityNotAvailable,
      );
    });

    it('resolveEmbeddingModel reports the catalog embedding model for status', async () => {
      const openai = makeAdapter({
        listModels: vi.fn().mockResolvedValue([
          {
            id: 'gpt-4.1',
            label: 'GPT-4.1',
            kind: 'text',
            capabilities: { text: true, image: false, vision: false, embeddings: false, speech: false, tools: true },
          },
          {
            id: 'text-embedding-3-small',
            label: 'Text Embedding 3 Small',
            kind: 'embedding',
            dimension: 1536,
            capabilities: { text: false, image: false, vision: false, embeddings: true, speech: false, tools: false },
          },
        ]),
      });
      (resolution.resolveAI as any).mockReturnValue(openai);

      await expect(provider.resolveEmbeddingModel('utility', 'org-1')).resolves.toEqual({
        providerId: 'openai',
        modelId: 'text-embedding-3-small',
        dimension: 1536,
      });
    });

    it('resolveEmbeddingModel returns null when the provider cannot embed', async () => {
      const anthropic = makeAdapter({ createEmbeddingModel: undefined });
      (resolution.resolveAI as any).mockReturnValue(anthropic);

      await expect(provider.resolveEmbeddingModel('utility', 'org-1')).resolves.toBeNull();
    });

    it('resolveEmbeddingModel reports the effective fallback embedding model for status', async () => {
      const anthropic = makeAdapter({
        identifier: 'anthropic',
        createEmbeddingModel: undefined,
      });
      const cohere = makeAdapter({
        identifier: 'cohere',
        listModels: vi.fn().mockResolvedValue([
          {
            id: 'embed-english-v3.0',
            label: 'Embed English v3',
            kind: 'embedding',
            dimension: 1024,
            capabilities: { text: false, image: false, vision: false, embeddings: true, speech: false, tools: false },
          },
        ]),
      });
      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'anthropic') return anthropic;
        if (id === 'cohere') return cohere;
        return undefined;
      });
      (settingsManager.getSettings as any).mockResolvedValue({
        ...mockSettings,
        fallbackProvider: 'cohere',
      });
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'anthropic',
        defaultModel: 'claude-sonnet-4-20250514',
        credentials: { apiKey: 'sk-anthropic' },
      });
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'cohere-own' },
        defaultModel: 'command-r',
      });

      await expect(provider.resolveEmbeddingModel('utility', 'org-1')).resolves.toEqual({
        providerId: 'cohere',
        modelId: 'embed-english-v3.0',
        dimension: 1024,
      });
    });

    it('does not record a provider failure when the provider cannot embed', async () => {
      const anthropic = makeAdapter({ createEmbeddingModel: undefined });
      (resolution.resolveAI as any).mockReturnValue(anthropic);

      await expect(provider.embeddingModel('utility', 'org-1')).rejects.toBeInstanceOf(
        CapabilityNotAvailable,
      );
      expect(health.recordError).not.toHaveBeenCalled();
    });
  });

  describe('imageFilePart', () => {
    const part = (url: string) => provider.imageFilePart(url);

    it('derives the media type from a recognizable URL extension', () => {
      expect(part('https://cdn.example.com/hero.jpg').mediaType).toBe('image/jpeg');
      expect(part('https://cdn.example.com/hero.jpeg?w=100').mediaType).toBe('image/jpeg');
      expect(part('https://cdn.example.com/hero.webp').mediaType).toBe('image/webp');
      expect(part('https://cdn.example.com/hero.gif#x').mediaType).toBe('image/gif');
      expect(part('https://cdn.example.com/hero.png').mediaType).toBe('image/png');
    });

    it('keeps image/png for extensionless or unrecognized URLs', () => {
      expect(part('https://cdn.example.com/hero').mediaType).toBe('image/png');
      expect(part('https://cdn.example.com/hero.bmp').mediaType).toBe('image/png');
      expect(part('https://cdn.example.com/download?format=jpg').mediaType).toBe('image/png');
    });

    it('keeps the data-URI and bare-base64 branches untouched', () => {
      const uri = part('data:image/jpeg;base64,AAA BBB');
      expect(uri.mediaType).toBe('image/jpeg');
      expect(uri.data).toBe('AAABBB');
      expect(part('QUJD').mediaType).toBe('image/png');
    });
  });

  describe('_enforceContextWindow', () => {
    // 40k chars ≈ 10k tokens: over the 8000-token unknown-model default, well
    // under gpt-4o's 128000.
    const prompt = 'x'.repeat(40000);
    const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

    it('resolves hub-prefixed model IDs via the unprefixed tail', () => {
      expect((provider as any)._enforceContextWindow(prompt, 'openai/gpt-4o')).toBe(prompt);
    });

    it('keeps the exact-table lookup for unprefixed IDs', () => {
      expect((provider as any)._enforceContextWindow(prompt, 'gpt-4o')).toBe(prompt);
    });

    it('still truncates unknown models at the 8000-token default', () => {
      expect((provider as any)._enforceContextWindow(prompt, 'unknown-model')).not.toBe(prompt);
    });

    it('truncates emoji and astral CJK at a surrogate-pair boundary without leaving lone surrogates', () => {
      // 20000 emoji = 40000 UTF-16 code units; the 90% target lands on an odd
      // code-unit index, exactly between a high and low surrogate.
      const emoji = '😀'.repeat(20000);
      const truncatedEmoji = (provider as any)._enforceContextWindow(emoji, 'unknown-model');
      expect(truncatedEmoji.endsWith('…')).toBe(true);
      expect(truncatedEmoji).not.toMatch(loneSurrogate);

      const astralCjk = '𠀀'.repeat(20000);
      const truncatedCjk = (provider as any)._enforceContextWindow(astralCjk, 'unknown-model');
      expect(truncatedCjk.endsWith('…')).toBe(true);
      expect(truncatedCjk).not.toMatch(loneSurrogate);
    });

    it('handles an empty truncateContent result from a zero token budget', async () => {
      const limit = vi.spyOn(provider as any, '_contextWindowLimit').mockReturnValue(0);
      try {
        expect((provider as any)._enforceContextWindow('hello world', 'zero-budget-model')).toBe('');
        const { messages, truncatedPrompt, truncatedSystem } = await (provider as any)._buildMessages(
          { modelId: 'zero-budget-model' },
          'hello world',
          'system prompt',
        );
        expect(truncatedPrompt).toBe('');
        expect(truncatedSystem).toBe('');
        expect(messages).toEqual([{ role: 'user', content: [{ type: 'text', text: '' }] }]);
      } finally {
        limit.mockRestore();
      }
    });
  });

  describe('truncateContent (real @reaatech/context-window-planner)', () => {
    const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

    it('keeps emoji surrogate pairs intact when the cut lands mid-pair', () => {
      // 'abc😀def' has 8 UTF-16 code units; 9/14 puts the cut at index 4 —
      // after the high surrogate of 😀.
      const result = truncateContent('abc😀def', 14, 9);
      expect(result).toBe('abc…');
      expect(result).not.toMatch(loneSurrogate);
    });

    it('keeps CJK code points intact and within well-formed UTF-16', () => {
      const bmp = '你好世界'.repeat(20);
      const bmpResult = truncateContent(bmp, 200, 25);
      expect(bmpResult.endsWith('…')).toBe(true);
      expect(bmpResult).not.toMatch(loneSurrogate);
      for (const ch of Array.from(bmpResult.slice(0, -1))) {
        expect(Array.from(bmp)).toContain(ch);
      }

      // CJK Extension B (U+20000) is a surrogate pair too; force a mid-pair cut.
      const astral = 'a𠀀b𠀁c';
      const astralResult = truncateContent(astral, 7, 3);
      expect(astralResult).toBe('a…');
      expect(astralResult).not.toMatch(loneSurrogate);
    });

    it('returns empty for a zero target budget', () => {
      const result = truncateContent('hello world', 10, 0);
      expect(result).toBe('');
      expect(result.length).toBe(0);
    });
  });

  describe('languageModel', () => {
    it('returns a language model when config is active', async () => {
      const model = await provider.languageModel('utility', 'org-123');
      expect(model).toBeDefined();
    });

    it('returns null from resolveConfigForScope when no orgId and no OPENAI_API_KEY', async () => {
      const prev = process.env.OPENAI_API_KEY;
      delete process.env.OPENAI_API_KEY;
      try {
        const resolved = await provider.resolveConfigForScope('utility');
        expect(resolved).toBeNull();
      } finally {
        if (prev !== undefined) process.env.OPENAI_API_KEY = prev;
      }
    });

    it('returns null (AI off) when the org has no active provider — env OPENAI_API_KEY is NOT used (v3.6.3)', async () => {
      // No per-org provider means AI is off for that tenant. A deployment's env
      // OPENAI_API_KEY must never be silently used as the tenant's AI.
      mockGetActiveProvider.mockResolvedValue(null);
      const prev = process.env.OPENAI_API_KEY;
      process.env.OPENAI_API_KEY = 'sk-env-key';
      try {
        const resolved = await provider.resolveConfigForScope('utility', 'org-123');
        expect(resolved).toBeNull();
      } finally {
        if (prev === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = prev;
      }
    });

    it('returns null (AI off) when the active row is switched off, even with retained credentials', async () => {
      // Disabling keeps `isActive` so re-enabling restores the primary, but the
      // retained (decrypted) credentials must not keep AI running.
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'openai',
        enabled: false,
        isActive: true,
        defaultModel: 'gpt-4.1',
        credentials: { apiKey: 'sk-disabled-key' },
      });

      const resolved = await provider.resolveConfigForScope('utility', 'org-123');
      expect(resolved).toBeNull();
    });

    it('returns the resolved config with active provider credentials', async () => {
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'openai',
        defaultModel: 'gpt-4.1',
        credentials: { apiKey: 'sk-org-key' },
      });

      const resolved = await provider.resolveConfigForScope('utility', 'org-123');

      expect(resolved?.providerId).toBe('openai');
      expect(resolved?.modelId).toBe('gpt-4.1');
      expect(resolved?.creds.apiKey).toBe('sk-org-key');
    });

    it('returns the active provider config with its credentials and model', async () => {
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'openai',
        defaultModel: 'gpt-4o-mini',
        credentials: { apiKey: 'sk-org-key' },
      });

      const resolved = await provider.resolveConfigForScope('utility', 'org-123');

      expect(resolved?.creds.apiKey).toBe('sk-org-key');
      expect(resolved?.modelId).toBe('gpt-4o-mini');
    });

    it('returns the active provider when it differs from the surface default', async () => {
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'anthropic',
        defaultModel: 'claude-sonnet-4-20250514',
        credentials: { apiKey: 'sk-anthropic' },
      });
      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'openai') return mockOpenaiAdapter;
        if (id === 'anthropic') {
          return {
            identifier: 'anthropic',
            name: 'Anthropic',
            credentialFields: [{ key: 'apiKey', label: 'API Key', type: 'password', required: true }],
            capabilities: { text: true, image: false },
            createLanguageModel: vi.fn().mockReturnValue({ modelId: 'claude-sonnet', doGenerate: vi.fn() }),
            createLangchainModel: vi.fn(),
          };
        }
        return undefined;
      });

      const resolved = await provider.resolveConfigForScope('utility', 'org-123');

      expect(resolved?.providerId).toBe('anthropic');
      expect(resolved?.creds.apiKey).toBe('sk-anthropic');
      expect(resolved?.modelId).toBe('claude-sonnet-4-20250514');
    });

    it('does not merge governance settings into provider credentials', async () => {
      (settingsManager.getSettings as any).mockResolvedValue({
        ...mockSettings,
        secretSettings: {
          qdrantApiKey: 'qdrant-secret',
          otelHeaders: '{"authorization":"Bearer otel"}',
        },
      });
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'openai',
        defaultModel: 'gpt-4.1',
        credentials: { apiKey: 'sk-org-key' },
      });

      const resolved = await provider.resolveConfigForScope('utility', 'org-123');

      expect(resolved?.creds).toEqual({ apiKey: 'sk-org-key' });
    });
  });

  describe('resolution retry policy', () => {
    it('fails immediately, with no retry sleep, when the org has no AI provider', async () => {
      mockGetActiveProvider.mockResolvedValue(null);
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

      try {
        let caught: unknown;
        await provider.languageModel('utility', 'org-123').catch((err) => (caught = err));

        expect(caught).toBeInstanceOf(AiConfigurationError);
        expect((caught as Error).message).toBe(
          'AI is not configured for this organization. Go to Settings → AI to configure a provider.',
        );
        expect(setTimeoutSpy).not.toHaveBeenCalled();
      } finally {
        setTimeoutSpy.mockRestore();
      }
    });

    it('fails immediately when the active provider adapter is not registered', async () => {
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'ghost',
        defaultModel: 'ghost-1',
        credentials: { apiKey: 'sk-ghost' },
      });
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

      try {
        let caught: unknown;
        await provider.languageModel('utility', 'org-123').catch((err) => (caught = err));

        expect(caught).toBeInstanceOf(AiConfigurationError);
        expect((caught as Error).message).toContain('is not registered');
        expect(setTimeoutSpy).not.toHaveBeenCalled();
      } finally {
        setTimeoutSpy.mockRestore();
      }
    });

    it('fails immediately when the active provider is missing required credentials', async () => {
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'openai',
        defaultModel: 'gpt-4.1',
        credentials: {},
      });
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

      try {
        let caught: unknown;
        await provider.languageModel('utility', 'org-123').catch((err) => (caught = err));

        expect(caught).toBeInstanceOf(AiConfigurationError);
        expect((caught as Error).message).toContain('missing required credentials');
        expect(setTimeoutSpy).not.toHaveBeenCalled();
      } finally {
        setTimeoutSpy.mockRestore();
      }
    });

    it('still retries a transient resolution failure', async () => {
      // First settings read fails like a transient DB blip; the second succeeds.
      (settingsManager.getSettings as any)
        .mockRejectedValueOnce(new Error('database temporarily unavailable'))
        .mockResolvedValue(mockSettings);
      // Skip the exponential backoff without depending on fake timers.
      const setTimeoutSpy = vi
        .spyOn(globalThis, 'setTimeout')
        .mockImplementation(((callback: () => void) => {
          callback();
          return 0 as any;
        }) as any);

      try {
        const model = await provider.languageModel('utility', 'org-123');

        expect(model).toBeDefined();
        expect(settingsManager.getSettings).toHaveBeenCalledTimes(2);
        expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
      } finally {
        setTimeoutSpy.mockRestore();
      }
    });
  });

  describe('langchainModel', () => {
    it('returns a langchain model', async () => {
      const model = await provider.langchainModel('generator', 'org-123');
      expect(model).toBeDefined();
    });

    it('records usage after invoke via the budget wrapper', async () => {
      (budget.recordSpend as any).mockClear();
      const model = await provider.langchainModel('utility', 'org-123');
      const result = await model.invoke([{ role: 'user', content: 'hi' }]);
      expect(result).toBeDefined();
      expect(budget.checkBudget).toHaveBeenCalledWith('utility', 'org-123', 'openai', {
        reservationUsd: expect.any(Number),
      });
      expect(budget.recordSpend).toHaveBeenCalledTimes(1);
      const spend = (budget.recordSpend as any).mock.calls[0][0];
      expect(spend.inputTokens).toBe(5);
      expect(spend.outputTokens).toBe(7);
      expect(spend.provider).toBe('openai');
      expect(spend.model).toBe('gpt-4.1');
      expect(spend.scope).toBe('utility');
    });

    it('releases the lease when invoke returns no usage metadata', async () => {
      (budget.releaseReservation as any).mockClear();
      (budget.recordSpend as any).mockClear();
      const customAdapter = {
        identifier: 'openai',
        credentialFields: [{ key: 'apiKey', required: true }],
        createLangchainModel: vi.fn().mockReturnValue({
          invoke: vi.fn().mockResolvedValue({ content: 'no usage here' }),
        }),
      };
      (resolution.resolveAI as any).mockReturnValueOnce(customAdapter);

      const model = await provider.langchainModel('utility', 'org-123');
      await model.invoke([{ role: 'user', content: 'hi' }]);

      expect(budget.recordSpend).not.toHaveBeenCalled();
      expect(budget.releaseReservation).toHaveBeenCalledWith('lease-1');
    });
  });

  describe('langchainModel with a real ChatOpenAI', () => {
    const fakeOpenAiFetch = vi.fn().mockImplementation(async (_url: any, init: any) => {
      const body = JSON.parse(init.body as string);
      const jsonSchema = body.response_format?.type === 'json_schema';
      const toolName = body.tools?.[0]?.function?.name ?? 'lookup';
      const message = jsonSchema
        ? { role: 'assistant', content: JSON.stringify({ title: 'ok' }) }
        : {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: {
                  name: toolName,
                  arguments: JSON.stringify({ title: 'ok', value: 'ok' }),
                },
              },
            ],
          };
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          created: 1,
          model: body.model,
          choices: [
            {
              index: 0,
              finish_reason: jsonSchema ? 'stop' : 'tool_calls',
              message,
            },
          ],
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const useRealChatOpenAi = () => {
      const realModel = new ChatOpenAI({
        apiKey: 'sk-test',
        model: 'gpt-4.1',
        maxRetries: 0,
        configuration: { fetch: fakeOpenAiFetch as any },
      });
      (resolution.resolveAI as any).mockImplementation((id: string) =>
        id === 'openai'
          ? {
              identifier: 'openai',
              name: 'OpenAI',
              type: 'direct' as const,
              credentialFields: [{ key: 'apiKey', required: true }],
              capabilities: { text: true, image: true, vision: true, embeddings: true, speech: true, tools: true },
              listModels: vi.fn().mockResolvedValue([]),
              validateCredentials: vi.fn().mockResolvedValue({ ok: true }),
              createLangchainModel: vi.fn().mockReturnValue(realModel),
            }
          : undefined,
      );
    };

    it('records spend for bindTools(...).invoke() from usage_metadata', async () => {
      useRealChatOpenAi();
      (budget.recordSpend as any).mockClear();
      const model = await provider.langchainModel('utility', 'org-123');

      const runnable = model.bindTools([
        { name: 'lookup', description: 'Look up a value', schema: z.object({ value: z.string() }) },
      ]);
      const result: any = await runnable.invoke('Find it');

      expect(result.tool_calls?.[0]?.name).toBe('lookup');
      expect(budget.recordSpend).toHaveBeenCalledTimes(1);
      expect((budget.recordSpend as any).mock.calls[0][0]).toMatchObject({
        inputTokens: 12,
        outputTokens: 8,
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
      });
    });

    it('records spend for withStructuredOutput(...).invoke() from the raw message', async () => {
      useRealChatOpenAi();
      (budget.recordSpend as any).mockClear();
      const model = await provider.langchainModel('utility', 'org-123');

      const structured = model.withStructuredOutput(z.object({ title: z.string() }));
      const result = await structured.invoke('Extract a title');

      expect(result).toEqual({ title: 'ok' });
      expect(budget.recordSpend).toHaveBeenCalledTimes(1);
      expect((budget.recordSpend as any).mock.calls[0][0]).toMatchObject({
        inputTokens: 12,
        outputTokens: 8,
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
      });
    });

    it('records spend when a json_schema reply fails the zod schema', async () => {
      useRealChatOpenAi();
      fakeOpenAiFetch.mockImplementationOnce(async (_url: any, init: any) => {
        const body = JSON.parse(init.body as string);
        expect(body.response_format?.type).toBe('json_schema');
        expect(body.response_format?.json_schema?.strict).toBe(true);
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-test',
            object: 'chat.completion',
            created: 1,
            model: body.model,
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: JSON.stringify({ title: 123 }),
                },
              },
            ],
            usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });
      (budget.recordSpend as any).mockClear();
      const model = await provider.langchainModel('utility', 'org-123');

      const runnable = ChatPromptTemplate.fromTemplate('Extract a title: {input}').pipe(
        model.withStructuredOutput(z.object({ title: z.string() })),
      );

      await expect(runnable.invoke({ input: 'nothing useful' })).rejects.toBeInstanceOf(
        OutputParserException,
      );
      expect(budget.recordSpend).toHaveBeenCalledTimes(1);
      expect((budget.recordSpend as any).mock.calls[0][0]).toMatchObject({
        inputTokens: 12,
        outputTokens: 8,
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
      });
    });

    it('keeps the caller callbacks on a structured call inside a traced chain', async () => {
      useRealChatOpenAi();
      fakeOpenAiFetch.mockImplementationOnce(async (_url: any, init: any) => {
        const body = JSON.parse(init.body as string);
        expect(body.stream).toBe(true);
        expect(body.response_format?.json_schema?.strict).toBe(true);
        const chunk = (choices: any[], usage?: any) =>
          `data: ${JSON.stringify({
            id: 'chatcmpl-test',
            object: 'chat.completion.chunk',
            created: 1,
            model: body.model,
            choices,
            ...(usage ? { usage } : {}),
          })}\n\n`;
        const sse = [
          chunk([{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }]),
          chunk([{ index: 0, delta: { content: '{"title":"ok"}' }, finish_reason: null }]),
          chunk([{ index: 0, delta: {}, finish_reason: 'stop' }]),
          chunk([], { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 }),
          'data: [DONE]\n\n',
        ].join('');
        return new Response(sse, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      });
      (budget.recordSpend as any).mockClear();
      const model = await provider.langchainModel('utility', 'org-123');

      const runnable = RunnableLambda.from(async (input: any, config: any) =>
        ChatPromptTemplate.fromTemplate('Extract a title: {input}')
          .pipe(model.withStructuredOutput(z.object({ title: z.string() })))
          .invoke({ input }, config),
      );

      const events: any[] = [];
      for await (const event of runnable.streamEvents('hi', { version: 'v2' })) {
        events.push(event);
      }

      expect(events.some((event) => event.event === 'on_chat_model_end')).toBe(true);
      expect(
        events.every((event) =>
          /^on_(chain|prompt|chat_model)_(start|stream|end)$/.test(event.event),
        ),
      ).toBe(true);
      expect(budget.recordSpend).toHaveBeenCalledTimes(1);
      expect((budget.recordSpend as any).mock.calls[0][0]).toMatchObject({
        inputTokens: 12,
        outputTokens: 8,
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
      });
    });

    it('still throws a structured-output parse failure and records its spend once', async () => {
      useRealChatOpenAi();
      fakeOpenAiFetch.mockImplementationOnce(async (_url: any, init: any) => {
        const body = JSON.parse(init.body as string);
        const toolName = body.tools?.[0]?.function?.name ?? 'lookup';
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-test',
            object: 'chat.completion',
            created: 1,
            model: body.model,
            choices: [
              {
                index: 0,
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_1',
                      type: 'function',
                      function: {
                        name: toolName,
                        arguments: JSON.stringify({ nope: 1 }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });
      (budget.recordSpend as any).mockClear();
      const model = await provider.langchainModel('utility', 'org-123');

      const runnable = ChatPromptTemplate.fromTemplate('Extract a title: {input}').pipe(
        model.withStructuredOutput(z.object({ title: z.string() }), { method: 'functionCalling' }),
      );

      await expect(runnable.invoke({ input: 'nothing useful' })).rejects.toBeInstanceOf(
        OutputParserException,
      );
      expect(budget.recordSpend).toHaveBeenCalledTimes(1);
      expect((budget.recordSpend as any).mock.calls[0][0]).toMatchObject({
        inputTokens: 12,
        outputTokens: 8,
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
      });
    });

    it('keeps the lease when structured-output spend recording fails (KAN-2426)', async () => {
      useRealChatOpenAi();
      (budget.releaseReservation as any).mockClear();
      (budget.recordSpend as any).mockRejectedValue(new Error('Prisma validation'));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const model = await provider.langchainModel('utility', 'org-123');
        const structured = model.withStructuredOutput(z.object({ title: z.string() }));
        const result = await structured.invoke('Extract a title');
        expect(result).toEqual({ title: 'ok' });
        expect(budget.recordSpend).toHaveBeenCalledTimes(3);
        expect(budget.releaseReservation).not.toHaveBeenCalledWith('lease-1');
      } finally {
        warn.mockRestore();
        (budget.recordSpend as any).mockReset().mockResolvedValue(undefined);
      }
    });
  });

  describe('deferred fallback and failure accounting', () => {
    const OPENAI_401 =
      '{"error":{"message":"Incorrect API key provided: sk-abc***","type":"invalid_request_error"}}';
    const deferredUpstreamError = (statusCode: number, body: string) => {
      const err: any = new Error(`Upstream ${statusCode}`);
      err[Symbol.for('vercel.ai.error.AI_APICallError')] = true;
      err.statusCode = statusCode;
      err.responseBody = body;
      err.isRetryable = statusCode >= 500;
      return err;
    };

    function wireDeferredFallback(primaryModel: any, fallbackModel: any) {
      const primaryAdapter = {
        identifier: 'anthropic',
        name: 'Anthropic',
        credentialFields: [{ key: 'apiKey', required: true }],
        createLanguageModel: vi.fn().mockReturnValue(primaryModel),
        createLangchainModel: vi.fn().mockReturnValue(primaryModel),
      };
      const fallbackAdapter = {
        identifier: 'openai',
        name: 'OpenAI',
        credentialFields: [{ key: 'apiKey', required: true }],
        createLanguageModel: vi.fn().mockReturnValue(fallbackModel),
        createLangchainModel: vi.fn().mockReturnValue(fallbackModel),
      };
      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'anthropic') return primaryAdapter;
        if (id === 'openai') return fallbackAdapter;
        return undefined;
      });
      (settingsManager.getSettings as any).mockResolvedValue({
        ...mockSettings,
        fallbackProvider: 'openai',
      });
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'anthropic',
        defaultModel: 'claude-sonnet-4-20250514',
        credentials: { apiKey: 'sk-anthropic' },
      });
      mockGetByIdentifier.mockImplementation((_orgId: string, id: string) =>
        id === 'openai'
          ? { credentials: { apiKey: 'sk-openai-own' }, defaultModel: 'gpt-4o-mini' }
          : null,
      );
      return { primaryAdapter, fallbackAdapter };
    }

    it('does not record model construction as a provider success', async () => {
      const breaker = (provider as any)._circuitBreaker;
      const success = vi.spyOn(breaker, 'recordSuccess');

      await provider.languageModel('utility', 'org-123');
      await provider.langchainModel('utility', 'org-123');
      expect(success).not.toHaveBeenCalled();

      const model = await provider.languageModel('utility', 'org-123');
      await (model as any).doGenerate({ prompt: [] });
      expect(success).toHaveBeenCalledWith(circuitBreakerKey('org-123', 'openai'));
    });

    it('opens the breaker after repeated deferred outages', async () => {
      const breaker = (provider as any)._circuitBreaker;
      const model: any = await provider.languageModel('utility', 'org-123');

      for (let i = 0; i < 5; i++) {
        mockDoGenerate.mockRejectedValueOnce(
          new ProviderUpstreamError(
            { domain: 'ai', providerId: 'openai', providerName: 'OpenAI' },
            'unavailable',
            'upstream overloaded',
          ),
        );
        await expect(model.doGenerate({ prompt: [] })).rejects.toThrow('unavailable');
      }

      expect(breaker.getState(circuitBreakerKey('org-123', 'openai'))).toBe('open');
    });

    it('does not let deferred auth failures for org A pause the provider for org B', async () => {
      const breaker = (provider as any)._circuitBreaker;
      mockGetActiveProvider.mockImplementation(async (orgId: string) => ({
        identifier: 'openai',
        defaultModel: 'gpt-4.1',
        imageModel: undefined,
        credentials: { apiKey: `sk-${orgId}` },
      }));

      const modelA: any = await provider.languageModel('utility', 'org-a');
      for (let i = 0; i < 5; i++) {
        mockDoGenerate.mockRejectedValueOnce(deferredUpstreamError(401, OPENAI_401));
        await expect(modelA.doGenerate({ prompt: [] })).rejects.toThrow();
      }
      // A revoked key is the org's account problem, not a provider outage.
      expect(breaker.getState(circuitBreakerKey('org-a', 'openai'))).toBe('closed');

      const modelB: any = await provider.languageModel('utility', 'org-b');
      await expect(modelB.doGenerate({ prompt: [] })).resolves.toBeDefined();
      expect(breaker.getState(circuitBreakerKey('org-b', 'openai'))).toBe('closed');
    });

    it('opens the breaker for the failing org only after repeated deferred outages', async () => {
      const breaker = (provider as any)._circuitBreaker;
      mockGetActiveProvider.mockImplementation(async (orgId: string) => ({
        identifier: 'openai',
        defaultModel: 'gpt-4.1',
        imageModel: undefined,
        credentials: { apiKey: `sk-${orgId}` },
      }));

      const modelA: any = await provider.languageModel('utility', 'org-a');
      for (let i = 0; i < 5; i++) {
        mockDoGenerate.mockRejectedValueOnce(deferredUpstreamError(503, 'upstream overloaded'));
        await expect(modelA.doGenerate({ prompt: [] })).rejects.toThrow();
      }
      expect(breaker.getState(circuitBreakerKey('org-a', 'openai'))).toBe('open');
      expect(breaker.canAttempt(circuitBreakerKey('org-b', 'openai'))).toBe(true);

      // Org B still reaches the provider and does not close org A's breaker.
      const modelB: any = await provider.languageModel('utility', 'org-b');
      await expect(modelB.doGenerate({ prompt: [] })).resolves.toBeDefined();
      expect(breaker.getState(circuitBreakerKey('org-a', 'openai'))).toBe('open');
    });

    it('releases a failed attempt lease and records the fallback under its own lease', async () => {
      const primaryModel = {
        doGenerate: vi.fn().mockRejectedValue(new Error('primary down')),
      };
      const fallbackModel = {
        doGenerate: vi.fn().mockResolvedValue({
          content: [{ type: 'text', text: 'Fallback response' }],
          usage: { inputTokens: 2, outputTokens: 3 },
        }),
      };
      wireDeferredFallback(primaryModel, fallbackModel);
      (budget.checkBudget as any).mockImplementation(
        async (_scope: string, _orgId: string, provider: string) => ({
          allowed: true,
          reservationId: provider === 'anthropic' ? 'lease-primary' : 'lease-fallback',
        }),
      );
      const releaseReservation = vi.fn().mockResolvedValue(undefined);
      (budget as any).releaseReservation = releaseReservation;
      (budget.recordSpend as any).mockClear();

      const model: any = await provider.languageModel('utility', 'org-123');
      await model.doGenerate({ prompt: [] });

      expect(releaseReservation).toHaveBeenCalledWith('lease-primary');
      expect(budget.recordSpend).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'openai', reservationId: 'lease-fallback' }),
      );
    });

    it('falls back for deferred LanguageModel doGenerate failures', async () => {
      const primaryModel = {
        doGenerate: vi.fn().mockRejectedValue(new Error('primary down')),
      };
      const fallbackModel = {
        doGenerate: vi.fn().mockResolvedValue({
          content: [{ type: 'text', text: 'Fallback response' }],
          usage: { inputTokens: 2, outputTokens: 3 },
        }),
      };
      const { fallbackAdapter } = wireDeferredFallback(primaryModel, fallbackModel);

      const model: any = await provider.languageModel('utility', 'org-123');
      const result = await model.doGenerate({ prompt: [] });

      expect(result.content[0].text).toBe('Fallback response');
      expect(primaryModel.doGenerate).toHaveBeenCalledTimes(1);
      expect(fallbackModel.doGenerate).toHaveBeenCalledTimes(1);
      expect(fallbackAdapter.createLanguageModel).toHaveBeenCalledWith(
        { apiKey: 'sk-openai-own' },
        'gpt-4o-mini',
        expect.any(Object),
      );
      expect(health.recordError).toHaveBeenCalledWith('anthropic');
      expect(health.recordSuccess).toHaveBeenCalledWith('openai');
    });

    it('falls back for deferred LanguageModel doStream failures', async () => {
      const primaryModel = {
        doStream: vi.fn().mockRejectedValue(new Error('primary stream down')),
      };
      const fallbackModel = {
        doStream: vi.fn().mockResolvedValue({
          stream: new ReadableStream({ start(controller) { controller.close(); } }),
        }),
      };
      wireDeferredFallback(primaryModel, fallbackModel);

      const model: any = await provider.languageModel('utility', 'org-123');
      const response = await model.doStream({ prompt: [] });

      expect(response.stream).toBeInstanceOf(ReadableStream);
      // A stream response is not a success until it is drained.
      expect(health.recordSuccess).not.toHaveBeenCalledWith('openai');
      await response.stream.getReader().read();

      expect(primaryModel.doStream).toHaveBeenCalledTimes(1);
      expect(fallbackModel.doStream).toHaveBeenCalledTimes(1);
      expect(health.recordError).toHaveBeenCalledWith('anthropic');
      expect(health.recordSuccess).toHaveBeenCalledWith('openai');
    });

    it('falls back for deferred LangChain invoke failures', async () => {
      const primaryModel = {
        invoke: vi.fn().mockRejectedValue(new Error('primary invoke down')),
      };
      const fallbackModel = {
        invoke: vi.fn().mockResolvedValue({
          content: 'Fallback response',
          usage_metadata: { input_tokens: 4, output_tokens: 6 },
        }),
      };
      wireDeferredFallback(primaryModel, fallbackModel);

      const model = await provider.langchainModel('utility', 'org-123');
      const result: any = await model.invoke([{ role: 'user', content: 'hi' }]);

      expect(result.content).toBe('Fallback response');
      expect(primaryModel.invoke).toHaveBeenCalledTimes(1);
      expect(fallbackModel.invoke).toHaveBeenCalledTimes(1);
      expect(health.recordError).toHaveBeenCalledWith('anthropic');
      expect(health.recordSuccess).toHaveBeenCalledWith('openai');
    });

    it('falls back for deferred LangChain stream failures', async () => {
      const primaryModel = {
        stream: vi.fn().mockRejectedValue(new Error('primary stream down')),
      };
      const fallbackModel = {
        stream: vi.fn().mockResolvedValue({
          async *[Symbol.asyncIterator]() {
            yield { content: 'Fallback ' };
            yield { content: 'response' };
          },
        }),
      };
      wireDeferredFallback(primaryModel, fallbackModel);

      const model = await provider.langchainModel('utility', 'org-123');
      const stream: any = await model.stream([{ role: 'user', content: 'hi' }]);
      const chunks: any[] = [];
      for await (const chunk of stream) chunks.push(chunk);

      expect(chunks.map((chunk) => chunk.content).join('')).toBe('Fallback response');
      expect(primaryModel.stream).toHaveBeenCalledTimes(1);
      expect(fallbackModel.stream).toHaveBeenCalledTimes(1);
      expect(health.recordError).toHaveBeenCalledWith('anthropic');
      expect(health.recordSuccess).toHaveBeenCalledWith('openai');
    });

    it('opens the org breaker and records health errors for repeated LangChain mid-stream outages', async () => {
      const breaker = (provider as any)._circuitBreaker;
      (health.recordError as any).mockClear();
      (health.recordSuccess as any).mockClear();
      const outage = () =>
        new ProviderUpstreamError(
          { domain: 'ai', providerId: 'openai', providerName: 'OpenAI' },
          'unavailable',
          'upstream overloaded',
        );
      const customAdapter = {
        identifier: 'openai',
        name: 'OpenAI',
        credentialFields: [{ key: 'apiKey', required: true }],
        createLanguageModel: vi.fn().mockReturnValue(mockLanguageModel),
        createLangchainModel: vi.fn().mockReturnValue({
          stream: vi.fn().mockImplementation(async () => ({
            async *[Symbol.asyncIterator]() {
              yield { content: 'partial' };
              throw outage();
            },
          })),
        }),
      };
      (resolution.resolveAI as any).mockReturnValueOnce(customAdapter);

      const model: any = await provider.langchainModel('utility', 'org-123');
      for (let i = 0; i < 5; i++) {
        const stream = await model.stream([{ role: 'user', content: 'hi' }]);
        const consume = async () => {
          for await (const _chunk of stream) {
            // drain until the provider errors
          }
        };
        await expect(consume()).rejects.toThrow();
      }

      expect(breaker.getState(circuitBreakerKey('org-123', 'openai'))).toBe('open');
      expect(health.recordError).toHaveBeenCalledTimes(5);
      expect(health.recordSuccess).not.toHaveBeenCalled();
    });

    it('records LangChain stream success only when the stream completes', async () => {
      const breaker = (provider as any)._circuitBreaker;
      const success = vi.spyOn(breaker, 'recordSuccess');
      (health.recordSuccess as any).mockClear();
      const customAdapter = {
        identifier: 'openai',
        name: 'OpenAI',
        credentialFields: [{ key: 'apiKey', required: true }],
        createLanguageModel: vi.fn().mockReturnValue(mockLanguageModel),
        createLangchainModel: vi.fn().mockReturnValue({
          stream: vi.fn().mockImplementation(async () => ({
            async *[Symbol.asyncIterator]() {
              yield { content: 'complete', usage_metadata: { input_tokens: 1, output_tokens: 1 } };
            },
          })),
        }),
      };
      (resolution.resolveAI as any).mockReturnValueOnce(customAdapter);

      const model: any = await provider.langchainModel('utility', 'org-123');
      const stream = await model.stream([{ role: 'user', content: 'hi' }]);
      expect(success).not.toHaveBeenCalled();
      expect(health.recordSuccess).not.toHaveBeenCalled();

      for await (const _chunk of stream) {
        // drain to completion
      }

      expect(success).toHaveBeenCalledWith(circuitBreakerKey('org-123', 'openai'));
      expect(health.recordSuccess).toHaveBeenCalledWith('openai');
    });

    it('records an estimated spend row and no provider failure when a LangChain consumer cancels', async () => {
      const breaker = (provider as any)._circuitBreaker;
      (budget.recordSpend as any).mockClear();
      (budget.releaseReservation as any).mockClear();
      (health.recordError as any).mockClear();
      (health.recordSuccess as any).mockClear();
      const customAdapter = {
        identifier: 'openai',
        name: 'OpenAI',
        credentialFields: [{ key: 'apiKey', required: true }],
        createLanguageModel: vi.fn().mockReturnValue(mockLanguageModel),
        createLangchainModel: vi.fn().mockReturnValue({
          stream: vi.fn().mockImplementation(async () => ({
            async *[Symbol.asyncIterator]() {
              yield { content: 'first' };
              yield { content: 'second' };
            },
          })),
        }),
      };
      (resolution.resolveAI as any).mockReturnValueOnce(customAdapter);

      const model: any = await provider.langchainModel('utility', 'org-123');
      const stream = await model.stream([{ role: 'user', content: 'hi' }]);
      for await (const _chunk of stream) {
        break;
      }

      expect(breaker.getState(circuitBreakerKey('org-123', 'openai'))).toBe('closed');
      expect(health.recordError).not.toHaveBeenCalled();
      expect(health.recordSuccess).not.toHaveBeenCalled();
      expect(budget.recordSpend).toHaveBeenCalledTimes(1);
      expect((budget.recordSpend as any).mock.calls[0][0]).toMatchObject({
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 1,
        // Only the delta forwarded before the break is estimated, not the
        // unread 'second' chunk.
        outputTokens: 2,
      });
      expect(budget.releaseReservation).toHaveBeenCalledWith('lease-1');
    });

    it('records estimated spend for a cancelled LangChain stream without provider failure', async () => {
      const breaker = (provider as any)._circuitBreaker;
      (budget.recordSpend as any).mockClear();
      (health.recordError as any).mockClear();
      (health.recordSuccess as any).mockClear();
      const abort = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
      const customAdapter = {
        identifier: 'openai',
        name: 'OpenAI',
        credentialFields: [{ key: 'apiKey', required: true }],
        createLanguageModel: vi.fn().mockReturnValue(mockLanguageModel),
        createLangchainModel: vi.fn().mockReturnValue({
          stream: vi.fn().mockImplementation(async () => ({
            async *[Symbol.asyncIterator]() {
              yield { content: 'partial' };
              throw abort;
            },
          })),
        }),
      };
      (resolution.resolveAI as any).mockReturnValueOnce(customAdapter);

      const model: any = await provider.langchainModel('utility', 'org-123');
      const stream: any = await model.stream([{ role: 'user', content: 'hello' }]);
      await expect(
        (async () => {
          for await (const _chunk of stream) {
            // drain until the abort
          }
        })(),
      ).rejects.toMatchObject({ name: 'AbortError' });

      expect(breaker.getState(circuitBreakerKey('org-123', 'openai'))).toBe('closed');
      expect(health.recordError).not.toHaveBeenCalled();
      expect(health.recordSuccess).not.toHaveBeenCalled();
      expect(budget.recordSpend).toHaveBeenCalledTimes(1);
      expect((budget.recordSpend as any).mock.calls[0][0]).toMatchObject({
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
      });
      expect((budget.recordSpend as any).mock.calls[0][0].inputTokens).toBeGreaterThan(0);
      expect((budget.recordSpend as any).mock.calls[0][0].outputTokens).toBeGreaterThan(0);
    });

    it.each([
      [
        'ModelAbortError',
        () =>
          Object.assign(new Error('Model invocation was aborted.'), {
            name: 'ModelAbortError',
          }),
      ],
      ['a message-only AbortError', () => new Error('AbortError')],
    ])(
      'records estimated spend and no provider failure when a LangChain stream throws %s',
      async (_label, makeAbort) => {
        const breaker = (provider as any)._circuitBreaker;
        (budget.recordSpend as any).mockClear();
        (budget.releaseReservation as any).mockClear();
        (health.recordError as any).mockClear();
        (health.recordSuccess as any).mockClear();
        const customAdapter = {
          identifier: 'openai',
          name: 'OpenAI',
          credentialFields: [{ key: 'apiKey', required: true }],
          createLanguageModel: vi.fn().mockReturnValue(mockLanguageModel),
          createLangchainModel: vi.fn().mockReturnValue({
            stream: vi.fn().mockImplementation(async () => ({
              async *[Symbol.asyncIterator]() {
                yield { content: 'partial' };
                throw makeAbort();
              },
            })),
          }),
        };
        (resolution.resolveAI as any).mockReturnValueOnce(customAdapter);

        const model: any = await provider.langchainModel('utility', 'org-123');
        const stream: any = await model.stream([{ role: 'user', content: 'hello world' }]);
        await expect(
          (async () => {
            for await (const _chunk of stream) {
              // drain until the abort
            }
          })(),
        ).rejects.toThrow();

        expect(breaker.getState(circuitBreakerKey('org-123', 'openai'))).toBe('closed');
        expect(health.recordError).not.toHaveBeenCalled();
        expect(health.recordSuccess).not.toHaveBeenCalled();
        expect(budget.recordSpend).toHaveBeenCalledTimes(1);
        expect((budget.recordSpend as any).mock.calls[0][0]).toMatchObject({
          provider: 'openai',
          model: 'gpt-4.1',
          scope: 'utility',
          inputTokens: 3,
          outputTokens: 2,
        });
        expect(budget.releaseReservation).toHaveBeenCalledWith('lease-1');
      },
    );

    it('records estimated spend and no provider success when a LangChain stream ends after the caller aborts', async () => {
      const breaker = (provider as any)._circuitBreaker;
      (budget.recordSpend as any).mockClear();
      (budget.releaseReservation as any).mockClear();
      (health.recordError as any).mockClear();
      (health.recordSuccess as any).mockClear();
      const controller = new AbortController();
      const customAdapter = {
        identifier: 'openai',
        name: 'OpenAI',
        credentialFields: [{ key: 'apiKey', required: true }],
        createLanguageModel: vi.fn().mockReturnValue(mockLanguageModel),
        createLangchainModel: vi.fn().mockReturnValue({
          stream: vi.fn().mockImplementation(async () => ({
            async *[Symbol.asyncIterator]() {
              yield { content: 'partial' };
              controller.abort();
            },
          })),
        }),
      };
      (resolution.resolveAI as any).mockReturnValueOnce(customAdapter);

      const model: any = await provider.langchainModel('utility', 'org-123');
      const stream: any = await model.stream([{ role: 'user', content: 'hello' }], {
        signal: controller.signal,
      });
      for await (const _chunk of stream) {
        // drain until the iterator ends after the abort
      }

      expect(breaker.getState(circuitBreakerKey('org-123', 'openai'))).toBe('closed');
      expect(health.recordError).not.toHaveBeenCalled();
      expect(health.recordSuccess).not.toHaveBeenCalled();
      expect(budget.recordSpend).toHaveBeenCalledTimes(1);
      expect((budget.recordSpend as any).mock.calls[0][0]).toMatchObject({
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 2,
        outputTokens: 2,
      });
      expect(budget.releaseReservation).toHaveBeenCalledWith('lease-1');
    });

    it('threads the abort signal through a bound runnable LangChain stream', async () => {
      const breaker = (provider as any)._circuitBreaker;
      (budget.recordSpend as any).mockClear();
      (budget.releaseReservation as any).mockClear();
      (health.recordError as any).mockClear();
      (health.recordSuccess as any).mockClear();
      const controller = new AbortController();
      const boundRunnable = {
        stream: vi.fn().mockImplementation(async () => ({
          async *[Symbol.asyncIterator]() {
            yield { content: 'partial' };
            controller.abort();
          },
        })),
      };
      const customAdapter = {
        identifier: 'openai',
        name: 'OpenAI',
        credentialFields: [{ key: 'apiKey', required: true }],
        createLanguageModel: vi.fn().mockReturnValue(mockLanguageModel),
        createLangchainModel: vi.fn().mockReturnValue({
          bindTools: vi.fn().mockReturnValue(boundRunnable),
        }),
      };
      (resolution.resolveAI as any).mockReturnValueOnce(customAdapter);

      const model: any = await provider.langchainModel('utility', 'org-123');
      const bound = model.bindTools([]);
      const stream: any = await bound.stream([{ role: 'user', content: 'hello' }], {
        signal: controller.signal,
      });
      for await (const _chunk of stream) {
        // drain until the iterator ends after the abort
      }

      expect(breaker.getState(circuitBreakerKey('org-123', 'openai'))).toBe('closed');
      expect(health.recordError).not.toHaveBeenCalled();
      expect(health.recordSuccess).not.toHaveBeenCalled();
      expect(budget.recordSpend).toHaveBeenCalledTimes(1);
      expect((budget.recordSpend as any).mock.calls[0][0]).toMatchObject({
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 2,
        outputTokens: 2,
      });
      expect(budget.releaseReservation).toHaveBeenCalledWith('lease-1');
    });

    it('counts LangChain BaseMessage content once when its text getter aliases it', async () => {
      (budget.recordSpend as any).mockClear();
      const customAdapter = {
        identifier: 'openai',
        name: 'OpenAI',
        credentialFields: [{ key: 'apiKey', required: true }],
        createLanguageModel: vi.fn().mockReturnValue(mockLanguageModel),
        createLangchainModel: vi.fn().mockReturnValue({
          stream: vi.fn().mockImplementation(async () => ({
            async *[Symbol.asyncIterator]() {
              yield { content: 'partial' };
            },
          })),
        }),
      };
      (resolution.resolveAI as any).mockReturnValueOnce(customAdapter);

      const model: any = await provider.langchainModel('utility', 'org-123');
      const message = new HumanMessage('hello world');
      expect(message.text).toBe('hello world');
      const stream: any = await model.stream([message]);
      for await (const _chunk of stream) {
        break;
      }

      expect(budget.recordSpend).toHaveBeenCalledTimes(1);
      expect((budget.recordSpend as any).mock.calls[0][0]).toMatchObject({
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 3,
        outputTokens: 2,
      });
    });

    it('falls back for Runnables returned by bindTools (AgentGraphService path)', async () => {
      const primaryModel = {
        bindTools: vi.fn().mockReturnValue({
          invoke: vi.fn().mockRejectedValue(new Error('bound primary down')),
        }),
      };
      const fallbackModel = {
        bindTools: vi.fn().mockReturnValue({
          invoke: vi.fn().mockResolvedValue({
            content: 'Fallback response',
            usage_metadata: { input_tokens: 1, output_tokens: 1 },
          }),
        }),
      };
      wireDeferredFallback(primaryModel, fallbackModel);

      const model = await provider.langchainModel('generator', 'org-123');
      const bound: any = model.bindTools([]);
      const result: any = await bound.invoke('hello');

      expect(result.content).toBe('Fallback response');
      expect(primaryModel.bindTools).toHaveBeenCalledTimes(1);
      expect(fallbackModel.bindTools).toHaveBeenCalledTimes(1);
    });

    it('falls back for Runnables returned by withStructuredOutput', async () => {
      const primaryModel = {
        withStructuredOutput: vi.fn().mockReturnValue({
          invoke: vi.fn().mockRejectedValue(new Error('structured primary down')),
        }),
      };
      const fallbackModel = {
        withStructuredOutput: vi.fn().mockReturnValue({
          invoke: vi.fn().mockResolvedValue({ category: 'technology' }),
        }),
      };
      wireDeferredFallback(primaryModel, fallbackModel);

      const model = await provider.langchainModel('generator', 'org-123');
      const structured: any = model.withStructuredOutput({ name: 'category' });
      const result = await structured.invoke('classify this');

      expect(result).toEqual({ category: 'technology' });
      expect(primaryModel.withStructuredOutput).toHaveBeenCalledTimes(1);
      expect(fallbackModel.withStructuredOutput).toHaveBeenCalledTimes(1);
    });

    it('does not call an unconfigured deferred fallback, even with OPENAI_API_KEY in the environment', async () => {
      const primaryModel = {
        doGenerate: vi.fn().mockRejectedValue(new Error('primary down')),
      };
      const fallbackModel = { doGenerate: vi.fn() };
      const { fallbackAdapter } = wireDeferredFallback(primaryModel, fallbackModel);
      mockGetByIdentifier.mockResolvedValue(null);

      const prev = process.env.OPENAI_API_KEY;
      process.env.OPENAI_API_KEY = 'sk-deployment-env';
      try {
        const model: any = await provider.languageModel('utility', 'org-123');
        await expect(model.doGenerate({ prompt: [] })).rejects.toThrow('primary down');
      } finally {
        if (prev === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = prev;
      }

      expect(fallbackAdapter.createLanguageModel).not.toHaveBeenCalled();
    });
  });

  describe('caller cancellation accounting (KAN-1920)', () => {
    const abortError = () =>
      Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });

    it('keeps the breaker closed and records no health error for repeated deferred aborts', async () => {
      const breaker = (provider as any)._circuitBreaker;
      const model: any = await provider.languageModel('utility', 'org-123');

      for (let i = 0; i < 5; i++) {
        mockDoGenerate.mockRejectedValueOnce(abortError());
        await expect(model.doGenerate({ prompt: [] })).rejects.toMatchObject({ name: 'AbortError' });
      }

      expect(breaker.getState(circuitBreakerKey('org-123', 'openai'))).toBe('closed');
      expect(health.recordError).not.toHaveBeenCalled();
    });

    it('does not spend a deferred fallback call after the caller cancels', async () => {
      const primaryModel = {
        doGenerate: vi.fn().mockRejectedValue(abortError()),
      };
      const fallbackModel = { doGenerate: vi.fn() };
      wireCancellationFallback(primaryModel, fallbackModel);

      const model: any = await provider.languageModel('utility', 'org-123');
      await expect(model.doGenerate({ prompt: [] })).rejects.toMatchObject({ name: 'AbortError' });

      expect(fallbackModel.doGenerate).not.toHaveBeenCalled();
      expect(health.recordError).not.toHaveBeenCalled();
      expect(health.recordSuccess).not.toHaveBeenCalled();
    });

    it('keeps a cancelled LangChain invoke out of health and breaker accounting', async () => {
      const breaker = (provider as any)._circuitBreaker;
      const customAdapter = {
        identifier: 'openai',
        name: 'OpenAI',
        credentialFields: [{ key: 'apiKey', required: true }],
        createLanguageModel: vi.fn().mockReturnValue(mockLanguageModel),
        createLangchainModel: vi.fn().mockReturnValue({
          invoke: vi.fn().mockRejectedValue(abortError()),
        }),
      };
      (resolution.resolveAI as any).mockReturnValueOnce(customAdapter);

      const model: any = await provider.langchainModel('utility', 'org-123');
      await expect(model.invoke([{ role: 'user', content: 'hi' }])).rejects.toMatchObject({
        name: 'AbortError',
      });

      expect(breaker.getState(circuitBreakerKey('org-123', 'openai'))).toBe('closed');
      expect(health.recordError).not.toHaveBeenCalled();
    });

    it('keeps the breaker closed for repeated immediate generateText aborts', async () => {
      const breaker = (provider as any)._circuitBreaker;
      const controller = new AbortController();

      for (let i = 0; i < 5; i++) {
        mockDoGenerate.mockImplementationOnce(async () => {
          controller.abort();
          throw abortError();
        });
        await expect(
          provider.generateText('utility', 'hello', {
            orgId: 'org-123',
            signal: controller.signal,
          }),
        ).rejects.toMatchObject({ name: 'AbortError' });
      }

      expect(breaker.getState(circuitBreakerKey('org-123', 'openai'))).toBe('closed');
      expect(health.recordError).not.toHaveBeenCalled();
    });

    it('does not record health for a cancelled direct-model call', async () => {
      mockGetByIdentifier.mockResolvedValue({ credentials: { apiKey: 'sk-test' } });
      mockDoGenerate.mockRejectedValueOnce(abortError());

      await expect(
        provider.generateTextWithModel('org-123', 'openai', 'v1', 'gpt-4.1', { prompt: 'hi' }),
      ).rejects.toMatchObject({ name: 'AbortError' });

      expect(health.recordError).not.toHaveBeenCalled();
    });

    it('does not retry an immediate cancellation on the fallback provider', async () => {
      const primaryModel = { doGenerate: vi.fn().mockRejectedValue(abortError()) };
      const fallbackModel = { doGenerate: vi.fn() };
      wireCancellationFallback(primaryModel, fallbackModel);

      await expect(provider.generateText('utility', 'hello', { orgId: 'org-123' })).rejects.toMatchObject({
        name: 'AbortError',
      });

      expect(fallbackModel.doGenerate).not.toHaveBeenCalled();
      expect(health.recordError).not.toHaveBeenCalled();
    });

    it('still counts a provider TimeoutError as an outage', async () => {
      const breaker = (provider as any)._circuitBreaker;

      for (let i = 0; i < 5; i++) {
        mockDoGenerate.mockRejectedValueOnce(
          Object.assign(new Error('Request timed out'), { name: 'TimeoutError' }),
        );
        await expect(provider.generateText('utility', 'hello', { orgId: 'org-123' })).rejects.toThrow();
      }

      expect(breaker.getState(circuitBreakerKey('org-123', 'openai'))).toBe('open');
      expect(health.recordError).toHaveBeenCalledTimes(5);
    });

    // Same wiring as the deferred block above, but keyed for an aborted
    // primary: the fallback must never be constructed or called.
    function wireCancellationFallback(primaryModel: any, fallbackModel: any) {
      const primaryAdapter = {
        identifier: 'anthropic',
        name: 'Anthropic',
        credentialFields: [{ key: 'apiKey', required: true }],
        createLanguageModel: vi.fn().mockReturnValue(primaryModel),
        createLangchainModel: vi.fn().mockReturnValue(primaryModel),
      };
      const fallbackAdapter = {
        identifier: 'openai',
        name: 'OpenAI',
        credentialFields: [{ key: 'apiKey', required: true }],
        createLanguageModel: vi.fn().mockReturnValue(fallbackModel),
        createLangchainModel: vi.fn().mockReturnValue(fallbackModel),
      };
      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'anthropic') return primaryAdapter;
        if (id === 'openai') return fallbackAdapter;
        return undefined;
      });
      (settingsManager.getSettings as any).mockResolvedValue({
        ...mockSettings,
        fallbackProvider: 'openai',
      });
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'anthropic',
        defaultModel: 'claude-sonnet-4-20250514',
        credentials: { apiKey: 'sk-anthropic' },
      });
      mockGetByIdentifier.mockImplementation((_orgId: string, id: string) =>
        id === 'openai'
          ? { credentials: { apiKey: 'sk-openai-own' }, defaultModel: 'gpt-4o-mini' }
          : null,
      );
      return { primaryAdapter, fallbackAdapter };
    }
  });

  describe('languageModel stream usage recording', () => {
    const partsStream = (parts: any[]) =>
      new ReadableStream({
        start(controller) {
          for (const p of parts) controller.enqueue(p);
          controller.close();
        },
      });
    const drain = async (stream: ReadableStream) => {
      const out: any[] = [];
      const reader = stream.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        out.push(value);
      }
      return out;
    };

    it('records usage from the finish part when the consumer reads `stream` directly (Vercel streamText / CopilotKit BuiltInAgent)', async () => {
      (budget.recordSpend as any).mockClear();
      (mockLanguageModel as any).doStream = vi.fn().mockResolvedValue({
        stream: partsStream([
          { type: 'text-delta', delta: 'PO' },
          { type: 'text-delta', delta: 'NG' },
          { type: 'finish', finishReason: 'stop', usage: { inputTokens: 11, outputTokens: 3 } },
        ]),
      });
      const model = await provider.languageModel('agent', 'org-123');

      const response = await (model as any).doStream({ prompt: [] });
      const parts = await drain(response.stream);

      expect(parts.map((p) => p.type)).toEqual(['text-delta', 'text-delta', 'finish']);
      expect(budget.recordSpend).toHaveBeenCalledTimes(1);
      expect((budget.recordSpend as any).mock.calls[0][0]).toMatchObject({
        scope: 'agent',
        inputTokens: 11,
        outputTokens: 3,
      });
    });

    it('records exactly once when consumeStream() is used as well (Mastra path)', async () => {
      (budget.recordSpend as any).mockClear();
      (mockLanguageModel as any).doStream = vi.fn().mockResolvedValue({
        stream: partsStream([{ type: 'finish', finishReason: 'stop', usage: { inputTokens: 2, outputTokens: 4 } }]),
        consumeStream: vi.fn().mockResolvedValue({ usage: { inputTokens: 2, outputTokens: 4 } }),
      });
      const model = await provider.languageModel('agent', 'org-123');

      const response = await (model as any).doStream({ prompt: [] });
      await response.consumeStream();
      await drain(response.stream);

      expect(budget.recordSpend).toHaveBeenCalledTimes(1);
    });

    it('releases the lease when the stream errors before the finish part', async () => {
      (budget.releaseReservation as any).mockClear();
      (mockLanguageModel as any).doStream = vi.fn().mockResolvedValue({
        stream: new ReadableStream({
          start(controller) {
            controller.error(new Error('stream boom'));
          },
        }),
      });
      const model = await provider.languageModel('agent', 'org-123');

      const response = await (model as any).doStream({ prompt: [] });

      await expect(drain(response.stream)).rejects.toThrow('stream boom');
      expect(budget.releaseReservation).toHaveBeenCalledWith('lease-1');
    });

    it('records an estimated spend row and no provider failure when the consumer cancels the stream', async () => {
      const breaker = (provider as any)._circuitBreaker;
      (budget.recordSpend as any).mockClear();
      (budget.releaseReservation as any).mockClear();
      (health.recordError as any).mockClear();
      (health.recordSuccess as any).mockClear();
      (mockLanguageModel as any).doStream = vi.fn().mockResolvedValue({
        stream: partsStream([{ type: 'text-delta', delta: 'PAR' }]),
      });
      const model = await provider.languageModel('agent', 'org-123');

      const response = await (model as any).doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello world' }] }],
      });
      const reader = response.stream.getReader();
      await reader.read();
      await reader.cancel('user pressed stop');

      expect(budget.recordSpend).toHaveBeenCalledTimes(1);
      expect((budget.recordSpend as any).mock.calls[0][0]).toMatchObject({
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'agent',
        inputTokens: 3,
        outputTokens: 1,
      });
      expect(budget.releaseReservation).toHaveBeenCalledWith('lease-1');
      expect(breaker.getState(circuitBreakerKey('org-123', 'openai'))).toBe('closed');
      expect(health.recordError).not.toHaveBeenCalled();
      expect(health.recordSuccess).not.toHaveBeenCalled();
    });

    it('records stream success only when the stream completes, not at construction', async () => {
      const breaker = (provider as any)._circuitBreaker;
      const success = vi.spyOn(breaker, 'recordSuccess');
      (health.recordSuccess as any).mockClear();
      (mockLanguageModel as any).doStream = vi.fn().mockResolvedValue({
        stream: partsStream([
          { type: 'text-delta', delta: 'PONG' },
          { type: 'finish', finishReason: 'stop', usage: { inputTokens: 3, outputTokens: 1 } },
        ]),
      });
      const model = await provider.languageModel('agent', 'org-123');

      const response = await (model as any).doStream({ prompt: [] });
      expect(success).not.toHaveBeenCalled();
      expect(health.recordSuccess).not.toHaveBeenCalled();

      await drain(response.stream);
      expect(success).toHaveBeenCalledWith(circuitBreakerKey('org-123', 'openai'));
      expect(health.recordSuccess).toHaveBeenCalledWith('openai');
    });

    it('opens the org breaker and records health errors for repeated mid-stream outages', async () => {
      const breaker = (provider as any)._circuitBreaker;
      (health.recordError as any).mockClear();
      (health.recordSuccess as any).mockClear();
      const outage = () =>
        new ProviderUpstreamError(
          { domain: 'ai', providerId: 'openai', providerName: 'OpenAI' },
          'unavailable',
          'upstream overloaded',
        );
      (mockLanguageModel as any).doStream = vi.fn().mockImplementation(async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: 'text-delta', delta: 'partial' });
            controller.error(outage());
          },
        }),
      }));
      const model = await provider.languageModel('agent', 'org-123');

      for (let i = 0; i < 5; i++) {
        const response = await (model as any).doStream({ prompt: [] });
        await expect(drain(response.stream)).rejects.toThrow();
      }

      expect(breaker.getState(circuitBreakerKey('org-123', 'openai'))).toBe('open');
      expect(health.recordError).toHaveBeenCalledTimes(5);
      expect(health.recordSuccess).not.toHaveBeenCalled();
    });

    it('records estimated spend for caller aborts mid-stream without counting provider failures', async () => {
      const breaker = (provider as any)._circuitBreaker;
      (budget.recordSpend as any).mockClear();
      (budget.releaseReservation as any).mockClear();
      (health.recordError as any).mockClear();
      (mockLanguageModel as any).doStream = vi.fn().mockImplementation(async () => {
        const abort = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'text-delta', delta: 'partial' });
            },
            pull(controller) {
              controller.error(abort);
            },
          }),
        };
      });
      const model = await provider.languageModel('agent', 'org-123');

      for (let i = 0; i < 5; i++) {
        const response = await (model as any).doStream({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
        });
        await expect(drain(response.stream)).rejects.toMatchObject({ name: 'AbortError' });
      }

      expect(breaker.getState(circuitBreakerKey('org-123', 'openai'))).toBe('closed');
      expect(health.recordError).not.toHaveBeenCalled();
      expect(budget.recordSpend).toHaveBeenCalledTimes(5);
      for (const call of (budget.recordSpend as any).mock.calls) {
        expect(call[0].inputTokens).toBeGreaterThan(0);
        expect(call[0].outputTokens).toBeGreaterThan(0);
      }
      expect(budget.releaseReservation).toHaveBeenCalledWith('lease-1');
    });

    it('records a failure for a mid-stream provider error part instead of the following finish part', async () => {
      const breaker = (provider as any)._circuitBreaker;
      (budget.releaseReservation as any).mockClear();
      (health.recordError as any).mockClear();
      (health.recordSuccess as any).mockClear();
      const outage = () =>
        new ProviderUpstreamError(
          { domain: 'ai', providerId: 'openai', providerName: 'OpenAI' },
          'unavailable',
          'upstream overloaded',
        );
      // OpenAI-compatible providers emit an `error` part for a failed SSE chunk
      // and then a terminal `finish` part with finishReason 'error'.
      (mockLanguageModel as any).doStream = vi.fn().mockImplementation(async () => ({
        stream: partsStream([
          { type: 'text-delta', delta: 'partial' },
          { type: 'error', error: outage() },
          { type: 'finish', finishReason: 'error' },
        ]),
      }));
      const model = await provider.languageModel('agent', 'org-123');

      for (let i = 0; i < 5; i++) {
        const response = await (model as any).doStream({ prompt: [] });
        const parts = await drain(response.stream);
        // The part is passed through to the consumer unchanged.
        expect(parts.map((p) => p.type)).toEqual(['text-delta', 'error', 'finish']);
      }

      expect(breaker.getState(circuitBreakerKey('org-123', 'openai'))).toBe('open');
      expect(health.recordError).toHaveBeenCalledTimes(5);
      expect(health.recordSuccess).not.toHaveBeenCalled();
      expect(budget.recordSpend).not.toHaveBeenCalled();
      expect(budget.releaseReservation).toHaveBeenCalledWith('lease-1');
    });

    it('treats a finish part with finishReason error as a failure even without an error part', async () => {
      const breaker = (provider as any)._circuitBreaker;
      (budget.releaseReservation as any).mockClear();
      (health.recordError as any).mockClear();
      (health.recordSuccess as any).mockClear();
      (mockLanguageModel as any).doStream = vi.fn().mockImplementation(async () => ({
        stream: partsStream([{ type: 'finish', finishReason: 'error', usage: { inputTokens: 4, outputTokens: 0 } }]),
      }));
      const model = await provider.languageModel('agent', 'org-123');

      const response = await (model as any).doStream({ prompt: [] });
      await drain(response.stream);

      expect(breaker.getState(circuitBreakerKey('org-123', 'openai'))).toBe('closed');
      expect(health.recordError).toHaveBeenCalledTimes(1);
      expect(health.recordSuccess).not.toHaveBeenCalled();
      expect(budget.recordSpend).not.toHaveBeenCalled();
      expect(budget.releaseReservation).toHaveBeenCalledWith('lease-1');
    });

    it('treats an AI SDK v3 finish part with unified reason error as a failure', async () => {
      const breaker = (provider as any)._circuitBreaker;
      (budget.releaseReservation as any).mockClear();
      (health.recordError as any).mockClear();
      (health.recordSuccess as any).mockClear();
      // v3 adapters (deepseek, togetherai, fireworks, gateway, …) report the
      // finish reason as `{ unified, raw }` and may map an upstream outage to
      // `unified: 'error'` without emitting a separate error part.
      (mockLanguageModel as any).doStream = vi.fn().mockImplementation(async () => ({
        stream: partsStream([
          { type: 'text-delta', delta: 'partial' },
          {
            type: 'finish',
            finishReason: { unified: 'error', raw: 'insufficient_system_resource' },
            usage: { inputTokens: 4, outputTokens: 0 },
          },
        ]),
      }));
      const model = await provider.languageModel('agent', 'org-123');

      for (let i = 0; i < 5; i++) {
        const response = await (model as any).doStream({ prompt: [] });
        await drain(response.stream);
      }

      expect(breaker.getState(circuitBreakerKey('org-123', 'openai'))).toBe('open');
      expect(health.recordError).toHaveBeenCalledTimes(5);
      expect(health.recordSuccess).not.toHaveBeenCalled();
      expect(budget.recordSpend).not.toHaveBeenCalled();
      expect(budget.releaseReservation).toHaveBeenCalledWith('lease-1');
    });
  });

  describe('imageModel', () => {
    it('returns a model with a generate method', async () => {
      const model = await provider.imageModel('utility', 'org-123');
      const result = await model.generate('test prompt');
      expect(typeof result).toBe('string');
    });

    it('uses the fallback image provider image model instead of the primary text model', async () => {
      const createFallbackImageModel = vi.fn().mockReturnValue({
        doGenerate: vi.fn().mockResolvedValue({ images: ['fallback-image'] }),
      });
      const primaryAdapter = {
        identifier: 'anthropic',
        name: 'Anthropic',
        credentialFields: [{ key: 'apiKey' }],
        createLanguageModel: vi.fn(),
        createLangchainModel: vi.fn(),
      };
      const fallbackAdapter = {
        identifier: 'openai',
        name: 'OpenAI',
        credentialFields: [{ key: 'apiKey' }],
        createImageModel: createFallbackImageModel,
      };

      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'anthropic') return primaryAdapter;
        if (id === 'openai') return fallbackAdapter;
        return undefined;
      });
      (settingsManager.getSettings as any).mockResolvedValue({
        ...mockSettings,
        fallbackImageProvider: 'openai',
      });
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'anthropic',
        defaultModel: 'claude-sonnet-4-20250514',
        credentials: { apiKey: 'sk-anthropic' },
      });
      // The fallback provider differs from the active one → its own org config
      // supplies the credentials; the model is the surface image default (the
      // active provider's text defaultModel must NOT leak across providers).
      mockGetByIdentifier.mockImplementation((_orgId: string, id: string) =>
        id === 'openai'
          ? { credentials: { apiKey: 'sk-openai-own' }, defaultModel: 'gpt-4o' }
          : null,
      );

      const model = await provider.imageModel('utility', 'org-123');
      const result = await model.generate('test prompt');

      expect(result).toBe('fallback-image');
      // KAN-1229: the image fallback must be budget-gated against its own
      // provider id, not just the primary's.
      expect(budget.checkBudget).toHaveBeenCalledWith('utility', 'org-123', 'openai', {
        reservationUsd: expect.any(Number),
      });
      expect(createFallbackImageModel).toHaveBeenCalledWith(
        { apiKey: 'sk-openai-own' },
        'chatgpt-image-latest',
      );
    });

    it('reports the fallback provider/model in generateWithMetadata so callers never misattribute the artifact', async () => {
      const createFallbackImageModel = vi.fn().mockReturnValue({
        doGenerate: vi.fn().mockResolvedValue({ images: ['fallback-image'] }),
      });
      const primaryAdapter = {
        identifier: 'anthropic',
        name: 'Anthropic',
        credentialFields: [{ key: 'apiKey', required: true }],
        createLanguageModel: vi.fn(),
        createLangchainModel: vi.fn(),
      };
      const fallbackAdapter = {
        identifier: 'openai',
        name: 'OpenAI',
        credentialFields: [{ key: 'apiKey', required: true }],
        createImageModel: createFallbackImageModel,
      };
      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'anthropic') return primaryAdapter;
        if (id === 'openai') return fallbackAdapter;
        return undefined;
      });
      (settingsManager.getSettings as any).mockResolvedValue({
        ...mockSettings,
        fallbackImageProvider: 'openai',
      });
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'anthropic',
        defaultModel: 'claude-sonnet-4-20250514',
        credentials: { apiKey: 'sk-anthropic' },
      });
      mockGetByIdentifier.mockImplementation((_orgId: string, id: string) =>
        id === 'openai'
          ? { credentials: { apiKey: 'sk-openai-own' }, defaultModel: 'gpt-4o' }
          : null,
      );

      const model = await provider.imageModel('utility', 'org-123');
      const generated = await model.generateWithMetadata('test prompt');

      expect(generated).toEqual({
        image: 'fallback-image',
        providerId: 'openai',
        modelId: 'chatgpt-image-latest',
      });
    });

    it('does not construct an unconfigured fallback image model, even with OPENAI_API_KEY in the environment', async () => {
      const createFallbackImageModel = vi.fn();
      const primaryAdapter = {
        identifier: 'anthropic',
        name: 'Anthropic',
        credentialFields: [{ key: 'apiKey', required: true }],
        createLanguageModel: vi.fn(),
        createLangchainModel: vi.fn(),
      };
      const fallbackAdapter = {
        identifier: 'openai',
        name: 'OpenAI',
        credentialFields: [{ key: 'apiKey', required: true }],
        createImageModel: createFallbackImageModel,
      };
      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'anthropic') return primaryAdapter;
        if (id === 'openai') return fallbackAdapter;
        return undefined;
      });
      (settingsManager.getSettings as any).mockResolvedValue({
        ...mockSettings,
        fallbackImageProvider: 'openai',
      });
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'anthropic',
        defaultModel: 'claude-sonnet-4-20250514',
        credentials: { apiKey: 'sk-anthropic' },
      });
      // The org has never configured OpenAI, so the platform fallback must not
      // be built with empty credentials and pick up the deployment env key.
      mockGetByIdentifier.mockResolvedValue(null);
      const prev = process.env.OPENAI_API_KEY;
      process.env.OPENAI_API_KEY = 'sk-deployment-env';
      try {
        await expect(provider.imageModel('utility', 'org-123')).rejects.toThrow(
          'Image generation is not available',
        );
      } finally {
        if (prev === undefined) delete process.env.OPENAI_API_KEY;
        else process.env.OPENAI_API_KEY = prev;
      }

      expect(createFallbackImageModel).not.toHaveBeenCalled();
    });

    it('skips a switched-off fallback image provider instead of using its retained credentials', async () => {
      const createFallbackImageModel = vi.fn();
      const primaryAdapter = {
        identifier: 'anthropic',
        name: 'Anthropic',
        credentialFields: [{ key: 'apiKey', required: true }],
        createLanguageModel: vi.fn(),
        createLangchainModel: vi.fn(),
      };
      const fallbackAdapter = {
        identifier: 'openai',
        name: 'OpenAI',
        credentialFields: [{ key: 'apiKey', required: true }],
        createImageModel: createFallbackImageModel,
      };
      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'anthropic') return primaryAdapter;
        if (id === 'openai') return fallbackAdapter;
        return undefined;
      });
      (settingsManager.getSettings as any).mockResolvedValue({
        ...mockSettings,
        fallbackImageProvider: 'openai',
      });
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'anthropic',
        defaultModel: 'claude-sonnet-4-20250514',
        credentials: { apiKey: 'sk-anthropic' },
      });
      mockGetByIdentifier.mockResolvedValue({
        identifier: 'openai',
        enabled: false,
        credentials: { apiKey: 'sk-disabled-openai' },
      });

      await expect(provider.imageModel('utility', 'org-123')).rejects.toThrow(
        'Image generation is not available',
      );
      expect(createFallbackImageModel).not.toHaveBeenCalled();
    });

    it('normalizes an upstream failure from the fallback image provider', async () => {
      const upstreamError: any = new Error('No credits');
      upstreamError[Symbol.for('vercel.ai.error.AI_APICallError')] = true;
      upstreamError.statusCode = 429;
      upstreamError.responseBody = '{"error":{"message":"You have no credits remaining."}}';
      upstreamError.isRetryable = false;
      const createFallbackImageModel = vi.fn().mockReturnValue({
        doGenerate: vi.fn().mockRejectedValue(upstreamError),
      });
      const primaryAdapter = {
        identifier: 'anthropic',
        name: 'Anthropic',
        credentialFields: [{ key: 'apiKey' }],
        createLanguageModel: vi.fn(),
        createLangchainModel: vi.fn(),
      };
      const fallbackAdapter = {
        identifier: 'openai',
        name: 'OpenAI',
        credentialFields: [{ key: 'apiKey' }],
        createImageModel: createFallbackImageModel,
      };
      (resolution.resolveAI as any).mockImplementation((id: string) =>
        id === 'anthropic' ? primaryAdapter : id === 'openai' ? fallbackAdapter : undefined
      );
      (settingsManager.getSettings as any).mockResolvedValue({
        ...mockSettings,
        fallbackImageProvider: 'openai',
      });
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'anthropic',
        defaultModel: 'claude-sonnet-4-20260514',
        credentials: { apiKey: 'sk-anthropic' },
      });
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'sk-openai-own' },
        defaultModel: 'gpt-4o',
      });

      const model = await provider.imageModel('utility', 'org-123');
      const caught = await model.generate('test prompt').catch((error: unknown) => error);

      expect(caught).toBeInstanceOf(ProviderUpstreamError);
      expect(caught).toMatchObject({
        kind: 'quota',
        upstreamStatus: 429,
        ctx: { domain: 'ai', providerId: 'openai', providerName: 'OpenAI' },
      });
    });

    it('uses the org-resolved text-to-image media default when it belongs to the active provider', async () => {
      const createGatewayImageModel = vi.fn().mockReturnValue({
        doGenerate: vi.fn().mockResolvedValue({ images: ['hub-image'] }),
      });
      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'gateway') {
          return {
            identifier: 'gateway',
            name: 'Vercel AI',
            credentialFields: [{ key: 'apiKey', required: true }],
            createLanguageModel: vi.fn(),
            createImageModel: createGatewayImageModel,
          };
        }
        return undefined;
      });
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'gateway',
        defaultModel: 'openai/gpt-4o',
        credentials: { apiKey: 'gw-key' },
      });
      (defaultsResolution.resolve as any).mockImplementation((domain: string, category: string) =>
        domain === 'media' && category === 'text-to-image'
          ? { providerId: 'gateway', version: 'v1', model: 'openai/gpt-image-1', source: 'stored' }
          : null,
      );

      const model = await provider.imageModel('utility', 'org-123');
      const result = await model.generate('test prompt');

      expect(result).toBe('hub-image');
      // Not the hardcoded surface default — the hub's own resolved image model.
      expect(createGatewayImageModel).toHaveBeenCalledWith(
        { apiKey: 'gw-key' },
        'openai/gpt-image-1',
      );
    });

    it('ignores a text-to-image media default owned by a different provider', async () => {
      const createGatewayImageModel = vi.fn().mockReturnValue({
        doGenerate: vi.fn().mockResolvedValue({ images: ['hub-image'] }),
      });
      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'gateway') {
          return {
            identifier: 'gateway',
            name: 'Vercel AI',
            credentialFields: [{ key: 'apiKey', required: true }],
            createLanguageModel: vi.fn(),
            createImageModel: createGatewayImageModel,
          };
        }
        return undefined;
      });
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'gateway',
        defaultModel: 'openai/gpt-4o',
        credentials: { apiKey: 'gw-key' },
      });
      // Replicate owns the media default — its model ID is foreign to the
      // gateway adapter, so the surface default applies instead.
      (defaultsResolution.resolve as any).mockImplementation((domain: string, category: string) =>
        domain === 'media' && category === 'text-to-image'
          ? { providerId: 'replicate', version: 'v1', model: 'black-forest-labs/flux-schnell', source: 'stored' }
          : null,
      );

      const model = await provider.imageModel('utility', 'org-123');
      await model.generate('test prompt');

      expect(createGatewayImageModel).toHaveBeenCalledWith(
        { apiKey: 'gw-key' },
        'chatgpt-image-latest',
      );
    });

    // KAN-1921: construction is not a provider request. A model that is built
    // but never used must not mark the provider healthy in the breaker/health
    // trackers, and a failure at generate() must be accounted for and fall
    // back instead of only being converted to a ProviderUpstreamError.
    it('does not record a provider success at construction', async () => {
      const breaker = (provider as any)._circuitBreaker;
      const breakerSuccess = vi.spyOn(breaker, 'recordSuccess');

      await provider.imageModel('utility', 'org-123');

      expect(health.recordSuccess).not.toHaveBeenCalled();
      expect(breakerSuccess).not.toHaveBeenCalled();
      breakerSuccess.mockRestore();
    });

    it('records success only when generate() succeeds', async () => {
      const breaker = (provider as any)._circuitBreaker;
      const breakerSuccess = vi.spyOn(breaker, 'recordSuccess');

      const model = await provider.imageModel('utility', 'org-123');
      const result = await model.generate('test prompt');

      expect(result).toBe('b64-image-data');
      expect(health.recordSuccess).toHaveBeenCalledWith('openai');
      expect(breakerSuccess).toHaveBeenCalledWith(circuitBreakerKey('org-123', 'openai'));
      breakerSuccess.mockRestore();
    });

    it('falls back to the image fallback provider after a generate failure', async () => {
      const upstreamError: any = new Error('primary image provider is down');
      upstreamError[Symbol.for('vercel.ai.error.AI_APICallError')] = true;
      upstreamError.statusCode = 503;
      upstreamError.responseBody = 'upstream overloaded';
      upstreamError.isRetryable = true;
      const primaryDoGenerate = vi.fn().mockRejectedValue(upstreamError);
      const fallbackDoGenerate = vi.fn().mockResolvedValue({ images: ['fallback-image'] });
      const createFallbackImageModel = vi.fn().mockReturnValue({ doGenerate: fallbackDoGenerate });
      const primaryAdapter = {
        identifier: 'openai',
        name: 'OpenAI',
        credentialFields: [{ key: 'apiKey', required: true }],
        createImageModel: vi.fn().mockReturnValue({ doGenerate: primaryDoGenerate }),
      };
      const fallbackAdapter = {
        identifier: 'gateway',
        name: 'Vercel AI',
        credentialFields: [{ key: 'apiKey', required: true }],
        createImageModel: createFallbackImageModel,
      };
      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'openai') return primaryAdapter;
        if (id === 'gateway') return fallbackAdapter;
        return undefined;
      });
      (settingsManager.getSettings as any).mockResolvedValue({
        ...mockSettings,
        fallbackImageProvider: 'gateway',
      });
      mockGetByIdentifier.mockImplementation((_orgId: string, id: string) =>
        id === 'gateway'
          ? { credentials: { apiKey: 'gw-own' }, defaultModel: 'openai/gpt-4o' }
          : null,
      );

      const model = await provider.imageModel('utility', 'org-123');
      expect(health.recordSuccess).not.toHaveBeenCalled();

      const result = await model.generate('test prompt');

      expect(result).toBe('fallback-image');
      expect(primaryDoGenerate).toHaveBeenCalledTimes(1);
      // The fallback uses its OWN org credentials — never the active provider's.
      expect(createFallbackImageModel).toHaveBeenCalledWith(
        { apiKey: 'gw-own' },
        'chatgpt-image-latest',
      );
      expect(health.recordError).toHaveBeenCalledWith('openai');
      expect(health.recordSuccess).toHaveBeenCalledWith('gateway');
    });

    it('surfaces the primary error and records a failure when there is no image fallback', async () => {
      const upstreamError: any = new Error('primary image provider is down');
      upstreamError[Symbol.for('vercel.ai.error.AI_APICallError')] = true;
      upstreamError.statusCode = 503;
      upstreamError.responseBody = 'upstream overloaded';
      upstreamError.isRetryable = true;
      const doGenerate = vi.fn().mockRejectedValue(upstreamError);
      (resolution.resolveAI as any).mockReturnValue({
        identifier: 'openai',
        name: 'OpenAI',
        credentialFields: [{ key: 'apiKey', required: true }],
        createImageModel: vi.fn().mockReturnValue({ doGenerate }),
      });
      const breaker = (provider as any)._circuitBreaker;
      const breakerFailure = vi.spyOn(breaker, 'recordFailure');

      const model = await provider.imageModel('utility', 'org-123');
      const caught = await model.generate('test prompt').catch((error: unknown) => error);

      expect(caught).toBeInstanceOf(ProviderUpstreamError);
      expect((caught as ProviderUpstreamError).kind).toBe('unavailable');
      expect(health.recordError).toHaveBeenCalledWith('openai');
      expect(breakerFailure).toHaveBeenCalledWith(circuitBreakerKey('org-123', 'openai'));
      breakerFailure.mockRestore();
    });

    it('opens the breaker after repeated generate failures and stops calling the provider', async () => {
      const upstreamError: any = new Error('primary image provider is down');
      upstreamError[Symbol.for('vercel.ai.error.AI_APICallError')] = true;
      upstreamError.statusCode = 503;
      upstreamError.responseBody = 'upstream overloaded';
      upstreamError.isRetryable = true;
      const doGenerate = vi.fn().mockRejectedValue(upstreamError);
      (resolution.resolveAI as any).mockReturnValue({
        identifier: 'openai',
        name: 'OpenAI',
        credentialFields: [{ key: 'apiKey', required: true }],
        createImageModel: vi.fn().mockReturnValue({ doGenerate }),
      });

      const model = await provider.imageModel('utility', 'org-123');
      for (let attempt = 0; attempt < 5; attempt++) {
        await model.generate('test prompt').catch(() => undefined);
      }
      expect(doGenerate).toHaveBeenCalledTimes(5);

      const caught = await model.generate('test prompt').catch((error: unknown) => error);

      expect(caught).toBeInstanceOf(ProviderUpstreamError);
      expect((caught as ProviderUpstreamError).kind).toBe('unavailable');
      expect((caught as Error).message).toContain('circuit breaker open');
      expect(doGenerate).toHaveBeenCalledTimes(5);
    });

    it('does not count a caller cancellation as a provider failure and does not retry the fallback', async () => {
      const controller = new AbortController();
      const primaryDoGenerate = vi.fn().mockImplementation(() => {
        controller.abort();
        const abortErr: any = new Error('The operation was aborted');
        abortErr.name = 'AbortError';
        return Promise.reject(abortErr);
      });
      const createFallbackImageModel = vi.fn().mockReturnValue({
        doGenerate: vi.fn().mockResolvedValue({ images: ['fallback-image'] }),
      });
      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'openai') {
          return {
            identifier: 'openai',
            name: 'OpenAI',
            credentialFields: [{ key: 'apiKey', required: true }],
            createImageModel: vi.fn().mockReturnValue({ doGenerate: primaryDoGenerate }),
          };
        }
        if (id === 'gateway') {
          return {
            identifier: 'gateway',
            name: 'Vercel AI',
            credentialFields: [{ key: 'apiKey', required: true }],
            createImageModel: createFallbackImageModel,
          };
        }
        return undefined;
      });
      (settingsManager.getSettings as any).mockResolvedValue({
        ...mockSettings,
        fallbackImageProvider: 'gateway',
      });
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'gw-own' },
        defaultModel: 'openai/gpt-4o',
      });
      const breaker = (provider as any)._circuitBreaker;
      const breakerFailure = vi.spyOn(breaker, 'recordFailure');

      const model = await provider.imageModel('utility', 'org-123');
      const caught = await model
        .generate('test prompt', { signal: controller.signal })
        .catch((error: unknown) => error);

      // The newer kernel leaves a caller abort unconverted so accounting can
      // recognize the cancellation; it must not become a provider failure.
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).name).toBe('AbortError');
      expect(primaryDoGenerate).toHaveBeenCalledTimes(1);
      // The caller cancelled — no fallback with the already-aborted signal.
      expect(createFallbackImageModel).not.toHaveBeenCalled();
      expect(health.recordError).not.toHaveBeenCalled();
      expect(health.recordSuccess).not.toHaveBeenCalled();
      expect(breakerFailure).not.toHaveBeenCalled();
      breakerFailure.mockRestore();
    });

    it('does not count a budget denial toward the breaker or health', async () => {
      const breaker = (provider as any)._circuitBreaker;
      const breakerFailure = vi.spyOn(breaker, 'recordFailure');
      const model = await provider.imageModel('utility', 'org-123');

      budgetAllowed = false;
      const caught = await model.generate('test prompt').catch((error: unknown) => error);

      expect(caught).toBeInstanceOf(BudgetExceeded);
      expect(health.recordError).not.toHaveBeenCalled();
      expect(breakerFailure).not.toHaveBeenCalled();
      breakerFailure.mockRestore();
    });

    it('fails closed when the image fallback provider has no org credentials', async () => {
      const primaryDoGenerate = vi.fn().mockRejectedValue(new Error('primary image provider is down'));
      const createFallbackImageModel = vi.fn();
      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'openai') {
          return {
            identifier: 'openai',
            name: 'OpenAI',
            credentialFields: [{ key: 'apiKey', required: true }],
            createImageModel: vi.fn().mockReturnValue({ doGenerate: primaryDoGenerate }),
          };
        }
        if (id === 'gateway') {
          return {
            identifier: 'gateway',
            name: 'Vercel AI',
            credentialFields: [{ key: 'apiKey', required: true }],
            createImageModel: createFallbackImageModel,
          };
        }
        return undefined;
      });
      (settingsManager.getSettings as any).mockResolvedValue({
        ...mockSettings,
        fallbackImageProvider: 'gateway',
      });
      mockGetByIdentifier.mockResolvedValue(null);

      const model = await provider.imageModel('utility', 'org-123');
      const caught = await model.generate('test prompt').catch((error: unknown) => error);

      expect(primaryDoGenerate).toHaveBeenCalledTimes(1);
      expect(createFallbackImageModel).not.toHaveBeenCalled();
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toBe('primary image provider is down');
    });
  });

  describe('embeddingModel', () => {
    const embeddingCallError = (statusCode: number, body: string) => {
      const err: any = new Error(`Upstream ${statusCode}`);
      err[Symbol.for('vercel.ai.error.AI_APICallError')] = true;
      err.statusCode = statusCode;
      err.responseBody = body;
      err.isRetryable = statusCode === 429 || statusCode >= 500;
      return err;
    };

    it('does not record a provider success at construction', async () => {
      const breaker = (provider as any)._circuitBreaker;
      const breakerSuccess = vi.spyOn(breaker, 'recordSuccess');

      await provider.embeddingModel('utility', 'org-123');

      expect(health.recordSuccess).not.toHaveBeenCalled();
      expect(breakerSuccess).not.toHaveBeenCalled();
      breakerSuccess.mockRestore();
    });

    it('records success only when doEmbed() succeeds', async () => {
      const doEmbed = vi.fn().mockResolvedValue({ embeddings: [[0.1, 0.2]] });
      (resolution.resolveAI as any).mockReturnValue({
        identifier: 'openai',
        name: 'OpenAI',
        credentialFields: [{ key: 'apiKey', required: true }],
        createEmbeddingModel: vi.fn().mockReturnValue({ doEmbed }),
      });
      const breaker = (provider as any)._circuitBreaker;
      const breakerSuccess = vi.spyOn(breaker, 'recordSuccess');

      const model = await provider.embeddingModel('utility', 'org-123');
      const result = await model.doEmbed({ values: ['hello'] });

      expect(result.embeddings).toEqual([[0.1, 0.2]]);
      expect(health.recordSuccess).toHaveBeenCalledWith('openai');
      expect(breakerSuccess).toHaveBeenCalledWith(circuitBreakerKey('org-123', 'openai'));
      breakerSuccess.mockRestore();
    });

    it('falls back to the configured fallback provider after a doEmbed failure', async () => {
      const primaryDoEmbed = vi.fn().mockRejectedValue(embeddingCallError(503, 'upstream overloaded'));
      const fallbackDoEmbed = vi.fn().mockResolvedValue({ embeddings: [[0.3, 0.4]] });
      const createFallbackEmbeddingModel = vi.fn().mockReturnValue({ doEmbed: fallbackDoEmbed });
      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'openai') {
          return {
            identifier: 'openai',
            name: 'OpenAI',
            credentialFields: [{ key: 'apiKey', required: true }],
            createEmbeddingModel: vi.fn().mockReturnValue({ doEmbed: primaryDoEmbed }),
          };
        }
        if (id === 'cohere') {
          return {
            identifier: 'cohere',
            name: 'Cohere',
            credentialFields: [{ key: 'apiKey', required: true }],
            createEmbeddingModel: createFallbackEmbeddingModel,
          };
        }
        return undefined;
      });
      (settingsManager.getSettings as any).mockResolvedValue({
        ...mockSettings,
        fallbackProvider: 'cohere',
      });
      mockGetByIdentifier.mockImplementation((_orgId: string, id: string) =>
        id === 'cohere'
          ? { credentials: { apiKey: 'cohere-own' }, defaultModel: 'embed-english-v3.0' }
          : null,
      );

      const model = await provider.embeddingModel('utility', 'org-123');
      const result = await model.doEmbed({ values: ['hello'] });

      expect(result.embeddings).toEqual([[0.3, 0.4]]);
      expect(primaryDoEmbed).toHaveBeenCalledTimes(1);
      expect(createFallbackEmbeddingModel).toHaveBeenCalledWith(
        { apiKey: 'cohere-own' },
        'embed-english-v3.0',
      );
      expect(health.recordError).toHaveBeenCalledWith('openai');
      expect(health.recordSuccess).toHaveBeenCalledWith('cohere');
    });

    it('exposes the deferred fallback identity and charges it under the serving provider', async () => {
      const primaryDoEmbed = vi.fn().mockRejectedValue(embeddingCallError(503, 'upstream overloaded'));
      const fallbackDoEmbed = vi.fn().mockResolvedValue({
        embeddings: [[0.3, 0.4]],
        usage: { tokens: 7 },
      });
      const createFallbackEmbeddingModel = vi.fn().mockReturnValue({ doEmbed: fallbackDoEmbed });
      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'openai') {
          return {
            identifier: 'openai',
            name: 'OpenAI',
            credentialFields: [{ key: 'apiKey', required: true }],
            createEmbeddingModel: vi.fn().mockReturnValue({ doEmbed: primaryDoEmbed }),
          };
        }
        if (id === 'cohere') {
          return {
            identifier: 'cohere',
            name: 'Cohere',
            credentialFields: [{ key: 'apiKey', required: true }],
            createEmbeddingModel: createFallbackEmbeddingModel,
          };
        }
        return undefined;
      });
      (settingsManager.getSettings as any).mockResolvedValue({
        ...mockSettings,
        fallbackProvider: 'cohere',
      });
      mockGetByIdentifier.mockImplementation((_orgId: string, id: string) =>
        id === 'cohere'
          ? { credentials: { apiKey: 'cohere-own' }, defaultModel: 'embed-english-v3.0' }
          : null,
      );

      const model = await provider.embeddingModel('utility', 'org-123');
      expect(model.providerId).toBe('openai');
      await model.doEmbed({ values: ['hello'] });

      expect(model.providerId).toBe('cohere');
      expect(model.modelId).toBe('embed-english-v3.0');
      expect(budget.recordSpend).toHaveBeenCalledTimes(1);
      expect((budget.recordSpend as any).mock.calls[0][0]).toMatchObject({
        provider: 'cohere',
        model: 'embed-english-v3.0',
        inputTokens: 7,
        outputTokens: 0,
      });
    });

    it('resolves a fallback embedding model from its catalog when defaultModel is unset', async () => {
      const primaryDoEmbed = vi.fn().mockRejectedValue(embeddingCallError(503, 'upstream overloaded'));
      const fallbackDoEmbed = vi.fn().mockResolvedValue({ embeddings: [[0.3, 0.4]] });
      const createFallbackEmbeddingModel = vi.fn().mockReturnValue({ doEmbed: fallbackDoEmbed });
      const embeddingModelInfo = (id: string, dimension: number) => ({
        id,
        label: id,
        kind: 'embedding',
        dimension,
        capabilities: {
          text: false,
          image: false,
          vision: false,
          embeddings: true,
          speech: false,
          tools: false,
        },
      });
      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'openai') {
          return {
            identifier: 'openai',
            name: 'OpenAI',
            credentialFields: [{ key: 'apiKey', required: true }],
            listModels: vi
              .fn()
              .mockResolvedValue([embeddingModelInfo('text-embedding-3-small', 1024)]),
            createEmbeddingModel: vi.fn().mockReturnValue({ doEmbed: primaryDoEmbed }),
          };
        }
        if (id === 'cohere') {
          return {
            identifier: 'cohere',
            name: 'Cohere',
            credentialFields: [{ key: 'apiKey', required: true }],
            listModels: vi.fn().mockResolvedValue([
              {
                id: 'command-r',
                label: 'Command R',
                kind: 'text',
                capabilities: {
                  text: true,
                  image: false,
                  vision: false,
                  embeddings: false,
                  speech: false,
                  tools: true,
                },
              },
              embeddingModelInfo('embed-english-v3.0', 1024),
            ]),
            createEmbeddingModel: createFallbackEmbeddingModel,
          };
        }
        return undefined;
      });
      (settingsManager.getSettings as any).mockResolvedValue({
        ...mockSettings,
        fallbackProvider: 'cohere',
      });
      mockGetByIdentifier.mockImplementation((_orgId: string, id: string) =>
        id === 'cohere' ? { credentials: { apiKey: 'cohere-own' } } : null,
      );

      const model = await provider.embeddingModel('utility', 'org-123', { dimension: 1024 });
      const result = await model.doEmbed({ values: ['hello'] });

      expect(result.embeddings).toEqual([[0.3, 0.4]]);
      expect(createFallbackEmbeddingModel).toHaveBeenCalledWith(
        { apiKey: 'cohere-own' },
        'embed-english-v3.0',
      );
      expect(createFallbackEmbeddingModel).not.toHaveBeenCalledWith(expect.anything(), 'gpt-4.1');
    });

    it('forwards an explicit embedding model override to the fallback provider', async () => {
      const primaryDoEmbed = vi.fn().mockRejectedValue(embeddingCallError(503, 'upstream overloaded'));
      const fallbackDoEmbed = vi.fn().mockResolvedValue({ embeddings: [[0.3, 0.4]] });
      const createFallbackEmbeddingModel = vi.fn().mockReturnValue({ doEmbed: fallbackDoEmbed });
      const embeddingModelInfo = (id: string, dimension: number) => ({
        id,
        label: id,
        kind: 'embedding',
        dimension,
        capabilities: {
          text: false,
          image: false,
          vision: false,
          embeddings: true,
          speech: false,
          tools: false,
        },
      });
      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'openai') {
          return {
            identifier: 'openai',
            name: 'OpenAI',
            credentialFields: [{ key: 'apiKey', required: true }],
            listModels: vi.fn().mockResolvedValue([
              embeddingModelInfo('text-embedding-3-small', 1024),
              embeddingModelInfo('embed-english-v3.0', 1024),
            ]),
            createEmbeddingModel: vi.fn().mockReturnValue({ doEmbed: primaryDoEmbed }),
          };
        }
        if (id === 'cohere') {
          return {
            identifier: 'cohere',
            name: 'Cohere',
            credentialFields: [{ key: 'apiKey', required: true }],
            listModels: vi.fn().mockResolvedValue([
              embeddingModelInfo('embed-multilingual-v3.0', 1024),
              embeddingModelInfo('embed-english-v3.0', 1024),
            ]),
            createEmbeddingModel: createFallbackEmbeddingModel,
          };
        }
        return undefined;
      });
      (settingsManager.getSettings as any).mockResolvedValue({
        ...mockSettings,
        fallbackProvider: 'cohere',
      });
      mockGetByIdentifier.mockImplementation((_orgId: string, id: string) =>
        id === 'cohere' ? { credentials: { apiKey: 'cohere-own' } } : null,
      );

      const model = await provider.embeddingModel('utility', 'org-123', {
        modelId: 'embed-english-v3.0',
        dimension: 1024,
      });
      const result = await model.doEmbed({ values: ['hello'] });

      expect(result.embeddings).toEqual([[0.3, 0.4]]);
      expect(createFallbackEmbeddingModel).toHaveBeenCalledWith(
        { apiKey: 'cohere-own' },
        'embed-english-v3.0',
      );
      expect(createFallbackEmbeddingModel).not.toHaveBeenCalledWith(
        expect.anything(),
        'embed-multilingual-v3.0',
      );
    });

    it('skips a fallback embedding model whose dimension does not fit the vector store', async () => {
      const primaryDoEmbed = vi.fn().mockRejectedValue(embeddingCallError(503, 'upstream overloaded'));
      const fallbackDoEmbed = vi.fn().mockResolvedValue({ embeddings: [[0.3, 0.4]] });
      const createFallbackEmbeddingModel = vi.fn().mockReturnValue({ doEmbed: fallbackDoEmbed });
      const embeddingModelInfo = (id: string, dimension: number) => ({
        id,
        label: id,
        kind: 'embedding',
        dimension,
        capabilities: {
          text: false,
          image: false,
          vision: false,
          embeddings: true,
          speech: false,
          tools: false,
        },
      });
      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'openai') {
          return {
            identifier: 'openai',
            name: 'OpenAI',
            credentialFields: [{ key: 'apiKey', required: true }],
            listModels: vi
              .fn()
              .mockResolvedValue([embeddingModelInfo('text-embedding-3-small', 1536)]),
            createEmbeddingModel: vi.fn().mockReturnValue({ doEmbed: primaryDoEmbed }),
          };
        }
        if (id === 'cohere') {
          return {
            identifier: 'cohere',
            name: 'Cohere',
            credentialFields: [{ key: 'apiKey', required: true }],
            listModels: vi.fn().mockResolvedValue([embeddingModelInfo('embed-english-v3.0', 768)]),
            createEmbeddingModel: createFallbackEmbeddingModel,
          };
        }
        return undefined;
      });
      (settingsManager.getSettings as any).mockResolvedValue({
        ...mockSettings,
        fallbackProvider: 'cohere',
      });
      mockGetByIdentifier.mockImplementation((_orgId: string, id: string) =>
        id === 'cohere' ? { credentials: { apiKey: 'cohere-own' } } : null,
      );

      const model = await provider.embeddingModel('utility', 'org-123', { dimension: 1536 });
      const caught = await model.doEmbed({ values: ['hello'] }).catch((error: unknown) => error);

      expect(caught).toBeInstanceOf(ProviderUpstreamError);
      expect(createFallbackEmbeddingModel).not.toHaveBeenCalled();
      expect(fallbackDoEmbed).not.toHaveBeenCalled();
      expect(health.recordError).toHaveBeenCalledWith('openai');
      expect(health.recordError).not.toHaveBeenCalledWith('cohere');
    });

    it('records a failure when doEmbed fails and there is no fallback', async () => {
      const doEmbed = vi.fn().mockRejectedValue(embeddingCallError(503, 'upstream overloaded'));
      (resolution.resolveAI as any).mockReturnValue({
        identifier: 'openai',
        name: 'OpenAI',
        credentialFields: [{ key: 'apiKey', required: true }],
        createEmbeddingModel: vi.fn().mockReturnValue({ doEmbed }),
      });
      const breaker = (provider as any)._circuitBreaker;
      const breakerFailure = vi.spyOn(breaker, 'recordFailure');

      const model = await provider.embeddingModel('utility', 'org-123');
      const caught = await model.doEmbed({ values: ['hello'] }).catch((error: unknown) => error);

      expect(caught).toBeInstanceOf(ProviderUpstreamError);
      expect(health.recordError).toHaveBeenCalledWith('openai');
      expect(breakerFailure).toHaveBeenCalledWith(circuitBreakerKey('org-123', 'openai'));
      breakerFailure.mockRestore();
    });

    // KAN-1921 review: the embedding request still carries the scope's chat
    // model id (KAN-1604), so the provider deterministically rejects it. That
    // is a configuration error, not an outage, and must not pause text
    // generation for every organization through the shared provider breaker.
    it('does not count a deterministic request rejection toward the breaker or health', async () => {
      const doEmbed = vi
        .fn()
        .mockRejectedValue(embeddingCallError(404, '{"error":{"message":"model not found"}}'));
      (resolution.resolveAI as any).mockReturnValue({
        identifier: 'openai',
        name: 'OpenAI',
        credentialFields: [{ key: 'apiKey', required: true }],
        createEmbeddingModel: vi.fn().mockReturnValue({ doEmbed }),
      });
      const breaker = (provider as any)._circuitBreaker;
      const breakerFailure = vi.spyOn(breaker, 'recordFailure');

      const model = await provider.embeddingModel('utility', 'org-123');
      for (let attempt = 0; attempt < 5; attempt++) {
        const caught = await model.doEmbed({ values: ['hello'] }).catch((error: unknown) => error);
        expect(caught).toBeInstanceOf(ProviderUpstreamError);
        expect((caught as ProviderUpstreamError).kind).toBe('invalid_request');
      }

      expect(doEmbed).toHaveBeenCalledTimes(5);
      expect(health.recordError).not.toHaveBeenCalled();
      expect(breakerFailure).not.toHaveBeenCalled();
      expect(breaker.canAttempt(circuitBreakerKey('org-123', 'openai'))).toBe(true);
      breakerFailure.mockRestore();
    });

    it('does not count a budget denial toward the breaker or health', async () => {
      const model = await provider.embeddingModel('utility', 'org-123');
      const breaker = (provider as any)._circuitBreaker;
      const breakerFailure = vi.spyOn(breaker, 'recordFailure');

      budgetAllowed = false;
      const caught = await model.doEmbed({ values: ['hello'] }).catch((error: unknown) => error);

      expect(caught).toBeInstanceOf(BudgetExceeded);
      expect(health.recordError).not.toHaveBeenCalled();
      expect(breakerFailure).not.toHaveBeenCalled();
      breakerFailure.mockRestore();
    });
  });

  // Upstream provider failures must reach callers as ProviderUpstreamError:
  // the SDK's APICallError carries {statusCode, message}, which Nest's default
  // handler replays as OUR status (a provider 401 logged the user out).
  describe('upstream provider errors', () => {
    const apiCallError = (statusCode: number, body: string) => {
      const err: any = new Error(`Upstream ${statusCode}`);
      err[Symbol.for('vercel.ai.error.AI_APICallError')] = true;
      err.statusCode = statusCode;
      err.responseBody = body;
      err.isRetryable = statusCode === 429 || statusCode >= 500;
      return err;
    };
    const OPENAI_401 = '{"error":{"message":"Incorrect API key provided: sk-abc***","type":"invalid_request_error"}}';

    it('generateText: a 401 from the model becomes ProviderUpstreamError{kind:auth} naming the provider', async () => {
      mockDoGenerate.mockRejectedValueOnce(apiCallError(401, OPENAI_401));
      let caught: any;
      await provider.generateText('utility', 'Hello', { orgId: 'org-123' }).catch((e) => (caught = e));
      expect(caught).toBeInstanceOf(ProviderUpstreamError);
      expect(caught.kind).toBe('auth');
      expect(caught.upstreamStatus).toBe(401);
      expect(caught.ctx).toMatchObject({ domain: 'ai', providerId: 'openai', providerName: 'OpenAI' });
      expect(caught.message).toBe('OpenAI rejected the API key (HTTP 401): Incorrect API key provided: sk-abc***');
      expect('statusCode' in caught).toBe(false);
    });

    it('generateObject: a 429 quota body becomes kind quota', async () => {
      mockDoGenerate.mockRejectedValueOnce(
        apiCallError(429, '{"error":{"message":"You exceeded your current quota, please check your plan and billing details."}}'),
      );
      let caught: any;
      await provider
        .generateObject<any>('utility', 'Extract', { title: 'x' }, { orgId: 'org-123' })
        .catch((e) => (caught = e));
      expect(caught).toBeInstanceOf(ProviderUpstreamError);
      expect(caught.kind).toBe('quota');
    });

    it('imageModel generate: a 429 credit error becomes an attributed quota error', async () => {
      const doGenerate = vi.fn().mockRejectedValue(
        apiCallError(429, '{"error":{"message":"You have no credits remaining."}}')
      );
      (resolution.resolveAI as any).mockReturnValue({
        identifier: 'openai',
        name: 'OpenAI',
        credentialFields: [{ key: 'apiKey', required: true }],
        createImageModel: vi.fn().mockReturnValue({ doGenerate }),
      });

      const model = await provider.imageModel('utility', 'org-123');
      const caught = await model.generate('test prompt').catch((error: unknown) => error);

      expect(caught).toBeInstanceOf(ProviderUpstreamError);
      expect(caught).toMatchObject({
        kind: 'quota',
        upstreamStatus: 429,
        ctx: { domain: 'ai', providerId: 'openai', providerName: 'OpenAI' },
      });
      expect(caught.message).toBe(
        "OpenAI reports the account's quota or billing limit was reached (HTTP 429): You have no credits remaining."
      );
    });

    it('generateTextWithModel / generateObjectWithModel: convert too and record the health error', async () => {
      mockGetByIdentifier.mockResolvedValue({ credentials: { apiKey: 'sk-test' } });
      (health.recordError as any).mockClear();
      mockDoGenerate.mockRejectedValueOnce(apiCallError(503, 'upstream overloaded'));
      let a: any;
      await provider
        .generateTextWithModel('org-123', 'openai', 'v1', 'gpt-4.1', { prompt: 'Hello' })
        .catch((e) => (a = e));
      expect(a).toBeInstanceOf(ProviderUpstreamError);
      expect(a.kind).toBe('unavailable');
      expect(a.retryable).toBe(true);
      expect(health.recordError).toHaveBeenCalledWith('openai');

      mockDoGenerate.mockRejectedValueOnce(apiCallError(400, '{"error":"invalid model"}'));
      let b: any;
      await provider
        .generateObjectWithModel('org-123', 'openai', 'v1', 'gpt-4.1', { prompt: 'JSON' })
        .catch((e) => (b = e));
      expect(b).toBeInstanceOf(ProviderUpstreamError);
      expect(b.kind).toBe('invalid_request');
      expect(b.message).toBe('OpenAI rejected the request (HTTP 400): invalid model');
    });

    it('languageModel proxy: doGenerate failures surface as ProviderUpstreamError for agent callers', async () => {
      mockDoGenerate.mockRejectedValueOnce(apiCallError(401, OPENAI_401));
      const model: any = await provider.languageModel('utility', 'org-123');
      let caught: any;
      await model
        .doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })
        .catch((e: unknown) => (caught = e));
      expect(caught).toBeInstanceOf(ProviderUpstreamError);
      expect(caught.ctx.providerName).toBe('OpenAI');
    });

    it('an open circuit breaker surfaces as a retryable ProviderUpstreamError, not a bare Error', async () => {
      const breaker = (provider as any)._circuitBreaker;
      const spy = vi.spyOn(breaker, 'canAttempt').mockReturnValue(false);
      let caught: any;
      await provider.generateText('utility', 'Hello', { orgId: 'org-123' }).catch((e) => (caught = e));
      spy.mockRestore();
      expect(caught).toBeInstanceOf(ProviderUpstreamError);
      expect(caught.kind).toBe('unavailable');
      expect(caught.retryable).toBe(true);
      expect(caught.message).toBe(
        'OpenAI is unavailable right now: paused after repeated failures (circuit breaker open) — retry in a moment',
      );
    });

    it('does not let five auth failures for org A block org B', async () => {
      const breaker = (provider as any)._circuitBreaker;
      mockGetActiveProvider.mockImplementation(async (orgId: string) => ({
        identifier: 'openai',
        defaultModel: 'gpt-4.1',
        imageModel: undefined,
        credentials: { apiKey: `sk-${orgId}` },
      }));

      for (let i = 0; i < 5; i++) {
        mockDoGenerate.mockRejectedValueOnce(apiCallError(401, OPENAI_401));
        await provider.generateText('utility', 'Hello', { orgId: 'org-a' }).catch(() => undefined);
      }

      // Auth errors are the org's account problem, not a provider outage.
      expect(breaker.getState(circuitBreakerKey('org-a', 'openai'))).toBe('closed');
      expect(breaker.canAttempt(circuitBreakerKey('org-b', 'openai'))).toBe(true);
      // Org B still reaches the provider — on release this throws breaker-open.
      await expect(provider.generateText('utility', 'Hello', { orgId: 'org-b' })).resolves.toBe(
        'Generated response',
      );
    });

    it('opens the breaker for the failing org only, after five unavailable failures', async () => {
      const breaker = (provider as any)._circuitBreaker;
      mockGetActiveProvider.mockImplementation(async (orgId: string) => ({
        identifier: 'openai',
        defaultModel: 'gpt-4.1',
        imageModel: undefined,
        credentials: { apiKey: `sk-${orgId}` },
      }));

      for (let i = 0; i < 5; i++) {
        mockDoGenerate.mockRejectedValueOnce(apiCallError(503, 'upstream overloaded'));
        await provider.generateText('utility', 'Hello', { orgId: 'org-a' }).catch(() => undefined);
      }
      expect(breaker.getState(circuitBreakerKey('org-a', 'openai'))).toBe('open');
      expect(breaker.canAttempt(circuitBreakerKey('org-b', 'openai'))).toBe(true);

      // Org B still reaches the provider and its success does not close org A's breaker.
      await expect(provider.generateText('utility', 'Hello', { orgId: 'org-b' })).resolves.toBe('Generated response');
      expect(breaker.getState(circuitBreakerKey('org-a', 'openai'))).toBe('open');
    });

    it('counts timeouts toward the breaker but ignores rate limits', async () => {
      const breaker = (provider as any)._circuitBreaker;
      mockGetActiveProvider.mockImplementation(async (orgId: string) => ({
        identifier: 'openai',
        defaultModel: 'gpt-4.1',
        imageModel: undefined,
        credentials: { apiKey: `sk-${orgId}` },
      }));

      for (let i = 0; i < 5; i++) {
        mockDoGenerate.mockRejectedValueOnce(
          apiCallError(429, '{"error":{"message":"Rate limit reached, please retry later."}}'),
        );
        await provider.generateText('utility', 'Hello', { orgId: 'org-a' }).catch(() => undefined);
      }
      expect(breaker.getState(circuitBreakerKey('org-a', 'openai'))).toBe('closed');

      for (let i = 0; i < 5; i++) {
        const timeout = Object.assign(new Error('upstream timed out'), { name: 'TimeoutError' });
        mockDoGenerate.mockRejectedValueOnce(timeout);
        await provider.generateText('utility', 'Hello', { orgId: 'org-a' }).catch(() => undefined);
      }
      expect(breaker.getState(circuitBreakerKey('org-a', 'openai'))).toBe('open');
    });

    it('does not count a local invalid-JSON parse failure toward the breaker', async () => {
      const breaker = (provider as any)._circuitBreaker;
      mockDoGenerate.mockResolvedValueOnce({
        content: [{ type: 'text', text: 'this is not json' }],
        usage: { inputTokens: 10, outputTokens: 20 },
        finishReason: 'stop',
      });

      await expect(
        provider.generateObject<any>('utility', 'Extract', { title: 'x' }, { orgId: 'org-123' }),
      ).rejects.toThrow('AI returned invalid JSON for structured output');

      expect(breaker.getState(circuitBreakerKey('org-123', 'openai'))).toBe('closed');
    });

    it('leaves governance and configuration errors untouched', async () => {
      mockDoGenerate.mockRejectedValueOnce(new Error('AI budget exceeded'));
      await expect(provider.generateText('utility', 'Hello', { orgId: 'org-123' })).rejects.toThrow(
        'AI budget exceeded',
      );
      budgetAllowed = false;
      await expect(provider.generateText('utility', 'Hello', { orgId: 'org-123' })).rejects.toThrow(BudgetExceeded);
    });
  });

  describe('generateText', () => {
    it('generates text via the resolved model', async () => {
      const result = await provider.generateText('utility', 'Hello world', { orgId: 'org-123' });
      expect(result).toBeDefined();
    });

    // LanguageModelV2 prompt shapes. A system message's content is a plain
    // string — OpenAI tolerated a parts array, Gemini 400s (`Unknown name
    // "text" at 'system_instruction.parts[0]'`, Sentry POSTMILL-APP-Q).
    it('sends the system prompt as a string and the user prompt as text parts', async () => {
      mockDoGenerate.mockClear();
      await provider.generateText('utility', 'Hello world', {
        orgId: 'org-123',
        system: 'You are terse.',
      });
      const { prompt } = mockDoGenerate.mock.calls.at(-1)![0];
      expect(prompt[0]).toEqual({ role: 'system', content: 'You are terse.' });
      expect(prompt[1]).toEqual({ role: 'user', content: [{ type: 'text', text: 'Hello world' }] });
    });

    it('omits the system message entirely when no system prompt is given', async () => {
      mockDoGenerate.mockClear();
      await provider.generateText('utility', 'Hello world', { orgId: 'org-123' });
      const { prompt } = mockDoGenerate.mock.calls.at(-1)![0];
      expect(prompt.map((m: any) => m.role)).toEqual(['user']);
    });

    it('extracts text from the V2 content[] array (not a top-level result.text)', async () => {
      const result = await provider.generateText('utility', 'Hello world', { orgId: 'org-123' });
      expect(result).toBe('Generated response');
    });

    it('records usage/cost from V2 inputTokens/outputTokens', async () => {
      (budget.recordSpend as any).mockClear();
      await provider.generateText('utility', 'Hello world', { orgId: 'org-123', userId: 'user-1' });
      expect(budget.recordSpend).toHaveBeenCalledTimes(1);
      const spend = (budget.recordSpend as any).mock.calls[0][0];
      // mockDoGenerate returns usage: { inputTokens: 10, outputTokens: 20 }
      expect(spend.inputTokens).toBe(10);
      expect(spend.outputTokens).toBe(20);
      // Model-aware pricing belongs to BudgetService's pricing engine; the
      // provider's flat estimate is only the fallback for unknown models.
      expect(spend.costUsd).toBe(0);
      expect(spend.fallbackCostUsd).toBeCloseTo((10 * 0.00015 + 20 * 0.0006) / 1000);
    });

    it('leases a token-based reservation instead of the 1 USD default (KAN-2724)', async () => {
      (budget.checkBudget as any).mockClear();
      await provider.generateText('utility', 'Hello world', { orgId: 'org-123' });
      const shortReservation = (budget.checkBudget as any).mock.calls.at(-1)![3].reservationUsd;
      expect(shortReservation).toBeGreaterThan(0);
      expect(shortReservation).toBeLessThan(1);

      (budget.checkBudget as any).mockClear();
      await provider.generateText('utility', 'x'.repeat(40_000), { orgId: 'org-123' });
      const longReservation = (budget.checkBudget as any).mock.calls.at(-1)![3].reservationUsd;
      expect(longReservation).toBeGreaterThan(shortReservation);
      expect(longReservation).toBeLessThan(1);
    });

    it('prices a large-model lease with the model-aware pricing-engine rate (KAN-2820)', async () => {
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'openai',
        defaultModel: 'gpt-4',
        imageModel: undefined,
        credentials: { apiKey: 'sk-test-key' },
      });
      (budget.estimateCost as any).mockResolvedValueOnce(0.075);
      (budget.checkBudget as any).mockClear();

      await provider.generateText('utility', 'Hello world', { orgId: 'org-123' });

      expect(budget.estimateCost).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: 'openai',
          model: 'gpt-4',
          outputTokens: 1000,
        }),
      );
      const reservation = (budget.checkBudget as any).mock.calls.at(-1)![3].reservationUsd;
      expect(reservation).toBeCloseTo(0.075);
    });

    it('uses the caller output-token budget when pricing a model-call reservation', async () => {
      const model: any = await provider.languageModel('utility', 'org-123');
      const prompt = [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }];

      (budget.checkBudget as any).mockClear();
      await model.doGenerate({ prompt, maxOutputTokens: 10 });
      const smallReservation = (budget.checkBudget as any).mock.calls.at(-1)![3].reservationUsd;

      (budget.checkBudget as any).mockClear();
      await model.doGenerate({ prompt, maxOutputTokens: 4000 });
      const largeReservation = (budget.checkBudget as any).mock.calls.at(-1)![3].reservationUsd;
      expect(largeReservation).toBeGreaterThan(smallReservation);
    });

    it('records usage and still throws when an output guardrail blocks the response', async () => {
      (budget.recordSpend as any).mockClear();
      (guardrails.checkOutput as any).mockRejectedValueOnce(new GuardrailViolation('blocked output'));

      await expect(provider.generateText('utility', 'Hello world', { orgId: 'org-123' })).rejects.toThrow(
        GuardrailViolation,
      );

      expect(budget.recordSpend).toHaveBeenCalledTimes(1);
      expect((budget.recordSpend as any).mock.calls[0][0]).toMatchObject({
        organizationId: 'org-123',
        provider: 'openai',
        model: 'gpt-4.1',
        inputTokens: 10,
        outputTokens: 20,
      });
    });

    it('normalizes AI SDK v6 object-shaped usage ({inputTokens: {total}}) to plain ints', async () => {
      (budget.recordSpend as any).mockClear();
      mockDoGenerate.mockResolvedValueOnce({
        content: [{ type: 'text', text: 'Generated response' }],
        usage: {
          inputTokens: { total: 191, noCache: 191, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 9, text: 9, reasoning: 0 },
        },
        finishReason: 'stop',
      });
      await provider.generateText('utility', 'Hello world', { orgId: 'org-123' });
      expect(budget.recordSpend).toHaveBeenCalledTimes(1);
      const spend = (budget.recordSpend as any).mock.calls[0][0];
      expect(spend.inputTokens).toBe(191);
      expect(spend.outputTokens).toBe(9);
      expect(Number.isFinite(spend.costUsd)).toBe(true);
    });

    it('does not fail the generation when recordSpend throws', async () => {
      (budget.recordSpend as any).mockClear();
      (budget.recordSpend as any).mockRejectedValueOnce(new Error('Prisma validation'));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const result = await provider.generateText('utility', 'Hello world', { orgId: 'org-123' });
      expect(result).toBe('Generated response');
      warn.mockRestore();
    });

    it('uses the fallback provider default model when the primary model belongs to another provider', async () => {
      const primaryModel = {
        doGenerate: vi.fn().mockRejectedValue(new Error('primary provider failed')),
      };
      // Intentionally V1-shaped (top-level `text`, V1 usage keys) to prove the facade still
      // tolerates older/V1 adapters via the _extractText guard and the V1 usage fallback.
      const fallbackModel = {
        doGenerate: vi.fn().mockResolvedValue({
          text: 'Fallback response',
          usage: { promptTokens: 1, completionTokens: 1 },
        }),
      };
      const createFallbackLanguageModel = vi.fn().mockReturnValue(fallbackModel);

      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'anthropic') {
          return {
            identifier: 'anthropic',
            name: 'Anthropic',
            credentialFields: [{ key: 'apiKey' }],
            createLanguageModel: vi.fn().mockReturnValue(primaryModel),
            createLangchainModel: vi.fn(),
          };
        }
        if (id === 'openai') {
          return {
            identifier: 'openai',
            name: 'OpenAI',
            credentialFields: [{ key: 'apiKey' }],
            createLanguageModel: createFallbackLanguageModel,
            createLangchainModel: vi.fn(),
          };
        }
        return undefined;
      });
      (settingsManager.getSettings as any).mockResolvedValue({
        ...mockSettings,
        fallbackProvider: 'openai',
      });
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'anthropic',
        defaultModel: 'claude-sonnet-4-20250514',
        credentials: { apiKey: 'sk-anthropic' },
      });
      // Fallback provider differs from the active one → the fallback's OWN org
      // config supplies credentials and the default model (not anthropic's).
      mockGetByIdentifier.mockImplementation((_orgId: string, id: string) =>
        id === 'openai'
          ? { credentials: { apiKey: 'sk-openai-own' }, defaultModel: 'gpt-4o-mini' }
          : null,
      );

      const result = await provider.generateText('utility', 'Hello world', { orgId: 'org-123' });

      expect(result).toBe('Fallback response');
      expect(createFallbackLanguageModel).toHaveBeenCalledWith(
        { apiKey: 'sk-openai-own' },
        'gpt-4o-mini',
        expect.any(Object),
      );
    });

    it('rejects when budget is exceeded', async () => {
      budgetAllowed = false;
      await expect(
        provider.generateText('utility', 'Hello', { orgId: 'org-123' })
      ).rejects.toThrow(BudgetExceeded);
    });
  });

  describe('cross-provider fallback credentials', () => {
    const failingGatewayModel = {
      doGenerate: vi.fn().mockRejectedValue(new Error('gateway down')),
    };

    function wireHubPrimaryWithOpenaiFallback() {
      const createOpenaiLanguageModel = vi.fn().mockReturnValue({
        doGenerate: vi.fn().mockResolvedValue({
          content: [{ type: 'text', text: 'OpenAI fallback response' }],
          usage: { inputTokens: 1, outputTokens: 1 },
        }),
      });
      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'gateway') {
          return {
            identifier: 'gateway',
            name: 'Vercel AI',
            credentialFields: [{ key: 'apiKey', required: true }],
            createLanguageModel: vi.fn().mockReturnValue(failingGatewayModel),
            createLangchainModel: vi.fn(),
          };
        }
        if (id === 'openai') {
          return {
            identifier: 'openai',
            name: 'OpenAI',
            credentialFields: [{ key: 'apiKey', required: true }],
            createLanguageModel: createOpenaiLanguageModel,
            createLangchainModel: vi.fn(),
          };
        }
        return undefined;
      });
      (settingsManager.getSettings as any).mockResolvedValue({
        ...mockSettings,
        fallbackProvider: 'openai',
      });
      return createOpenaiLanguageModel;
    }

    it('fetches the fallback provider\'s own credentials when it differs from the active provider', async () => {
      const createOpenaiLanguageModel = wireHubPrimaryWithOpenaiFallback();
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'gateway',
        defaultModel: 'openai/gpt-4o',
        credentials: { apiKey: 'gw-key' },
      });
      mockGetByIdentifier.mockImplementation((_orgId: string, id: string) =>
        id === 'openai'
          ? { credentials: { apiKey: 'sk-openai-own' }, defaultModel: 'gpt-4o-mini' }
          : null,
      );

      const result = await provider.generateText('utility', 'Hello world', { orgId: 'org-123' });

      expect(result).toBe('OpenAI fallback response');
      // Not the gateway key — cross-provider reuse is a guaranteed 401, and the
      // active provider's hub-prefixed defaultModel is foreign to the fallback.
      expect(createOpenaiLanguageModel).toHaveBeenCalledWith(
        { apiKey: 'sk-openai-own' },
        'gpt-4o-mini',
        expect.any(Object),
      );
    });

    it.each([
      ['no provider config', null],
      [
        'an incomplete provider config',
        { credentials: { baseURL: 'https://api.openai.com/v1' }, defaultModel: 'gpt-4o-mini' },
      ],
    ])(
      'fails closed without calling the fallback when the org has %s, even with OPENAI_API_KEY set',
      async (_label, fallbackOrgConfig) => {
        const createOpenaiLanguageModel = wireHubPrimaryWithOpenaiFallback();
        mockGetActiveProvider.mockResolvedValue({
          identifier: 'gateway',
          defaultModel: 'openai/gpt-4o',
          credentials: { apiKey: 'gw-key' },
        });
        mockGetByIdentifier.mockResolvedValue(fallbackOrgConfig);
        const prev = process.env.OPENAI_API_KEY;
        process.env.OPENAI_API_KEY = 'sk-deployment-env';
        try {
          await expect(
            provider.generateText('utility', 'Hello world', { orgId: 'org-123' }),
          ).rejects.toThrow('gateway down');
        } finally {
          if (prev === undefined) delete process.env.OPENAI_API_KEY;
          else process.env.OPENAI_API_KEY = prev;
        }

        expect(createOpenaiLanguageModel).not.toHaveBeenCalled();
      },
    );

    it('skips a switched-off fallback provider instead of using its retained credentials', async () => {
      const createOpenaiLanguageModel = wireHubPrimaryWithOpenaiFallback();
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'gateway',
        defaultModel: 'openai/gpt-4o',
        credentials: { apiKey: 'gw-key' },
      });
      mockGetByIdentifier.mockResolvedValue({
        identifier: 'openai',
        enabled: false,
        isActive: false,
        credentials: { apiKey: 'sk-disabled-openai' },
        defaultModel: 'gpt-4o-mini',
      });

      await expect(
        provider.generateText('utility', 'Hello world', { orgId: 'org-123' }),
      ).rejects.toThrow('gateway down');

      // Disabled means no fallback execution at all — not with the retained key.
      expect(createOpenaiLanguageModel).not.toHaveBeenCalled();
    });

    it('reuses the active provider credentials when the active provider IS the fallback', async () => {
      const createOpenaiLanguageModel = wireHubPrimaryWithOpenaiFallback();
      // The scope default resolves to gateway while the org's ACTIVE provider is
      // openai — fallback "openai" === active provider, so its creds/defaultModel
      // are reused without a per-identifier config fetch.
      (defaultsResolution.resolve as any).mockImplementation((_domain: string, category: string) =>
        category === 'low-reasoning'
          ? { providerId: 'gateway', version: 'v1', model: 'openai/gpt-4o', source: 'stored' }
          : null,
      );
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'openai',
        defaultModel: 'gpt-4.1',
        credentials: { apiKey: 'sk-org-key' },
      });
      mockGetByIdentifier.mockImplementation((_orgId: string, id: string) =>
        id === 'gateway' ? { credentials: { apiKey: 'gw-key' } } : null,
      );

      const result = await provider.generateText('utility', 'Hello world', { orgId: 'org-123' });

      expect(result).toBe('OpenAI fallback response');
      expect(createOpenaiLanguageModel).toHaveBeenCalledWith(
        { apiKey: 'sk-org-key' },
        'gpt-4.1',
        expect.any(Object),
      );
      expect(mockGetByIdentifier).not.toHaveBeenCalledWith('org-123', 'openai', expect.anything());
    });
  });

  // KAN-1236: SURFACE_DEFAULTS text models are OpenAI IDs. A non-OpenAI provider
  // (active row or global fallback) without a stored defaultModel must receive a
  // model from its OWN catalog — never `gpt-4.1` / `gpt-5.2`.
  describe('provider-compatible model resolution (KAN-1236)', () => {
    const anthropicModels = [
      { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', kind: 'text', capabilities: { text: true, vision: true } },
      { id: 'claude-sonnet-5', label: 'Claude Sonnet 5', kind: 'text', capabilities: { text: true, vision: true } },
    ];

    const makeAnthropicAdapter = (models: any[] = anthropicModels) => {
      const createLanguageModel = vi.fn().mockReturnValue({
        doGenerate: vi.fn().mockResolvedValue({
          content: [{ type: 'text', text: 'Anthropic response' }],
          usage: { inputTokens: 1, outputTokens: 1 },
        }),
      });
      return {
        identifier: 'anthropic',
        name: 'Anthropic',
        type: 'direct' as const,
        credentialFields: [{ key: 'apiKey', label: 'API Key', type: 'password', required: true }],
        capabilities: { text: true, vision: true },
        listModels: vi.fn().mockResolvedValue(models),
        createLanguageModel,
        createLangchainModel: vi.fn(),
      };
    };

    const activeAnthropic = (defaultModel = '', apiKey = 'sk-ant') => {
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'anthropic',
        defaultModel,
        reasoningModel: '',
        credentials: { apiKey },
      });
    };

    const wirePrimaryOpenaiWithAnthropicFallback = (anthropicAdapter: any) => {
      const failingOpenai = {
        doGenerate: vi.fn().mockRejectedValue(new Error('primary provider down')),
      };
      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'openai') {
          return {
            identifier: 'openai',
            name: 'OpenAI',
            credentialFields: [{ key: 'apiKey', required: true }],
            createLanguageModel: vi.fn().mockReturnValue(failingOpenai),
            createLangchainModel: vi.fn(),
          };
        }
        if (id === 'anthropic') return anthropicAdapter;
        return undefined;
      });
      (settingsManager.getSettings as any).mockResolvedValue({
        ...mockSettings,
        fallbackProvider: 'anthropic',
      });
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'openai',
        defaultModel: 'gpt-4.1',
        credentials: { apiKey: 'sk-openai' },
      });
    };

    const fallbackAnthropicConfig = (defaultModel: string | null, apiKey = 'sk-ant') => {
      mockGetByIdentifier.mockImplementation((_orgId: string, id: string) =>
        id === 'anthropic' ? { credentials: { apiKey }, defaultModel } : null,
      );
    };

    it('auto-picks from the active non-OpenAI provider catalogue when no model is stored', async () => {
      const adapter = makeAnthropicAdapter();
      (resolution.resolveAI as any).mockImplementation((id: string) => (id === 'anthropic' ? adapter : undefined));
      activeAnthropic('');

      const resolved = await provider.resolveConfigForScope('utility', 'org-123');

      expect(resolved?.providerId).toBe('anthropic');
      expect(resolved?.modelId).toBe('claude-haiku-4-5');
      expect(adapter.listModels).toHaveBeenCalledWith({ apiKey: 'sk-ant' });
    });

    it('honours the provider metadata modelHints when auto-picking', async () => {
      (mockKernel.getMetadata as any).mockReturnValue({
        kind: 'direct',
        modelHints: { 'low-reasoning': ['claude-sonnet-5'] },
      });
      const adapter = makeAnthropicAdapter();
      (resolution.resolveAI as any).mockImplementation((id: string) => (id === 'anthropic' ? adapter : undefined));
      activeAnthropic('');

      const resolved = await provider.resolveConfigForScope('utility', 'org-123');

      expect(resolved?.modelId).toBe('claude-sonnet-5');
    });

    it('keeps a stored model that exists in the active provider catalogue', async () => {
      const adapter = makeAnthropicAdapter();
      (resolution.resolveAI as any).mockImplementation((id: string) => (id === 'anthropic' ? adapter : undefined));
      activeAnthropic('claude-sonnet-5');

      const resolved = await provider.resolveConfigForScope('utility', 'org-123');

      expect(resolved?.modelId).toBe('claude-sonnet-5');
    });

    it('uses a stored active model as is, even when the catalogue does not list it', async () => {
      const adapter = makeAnthropicAdapter();
      (resolution.resolveAI as any).mockImplementation((id: string) => (id === 'anthropic' ? adapter : undefined));
      // e.g. an Azure deployment name, which is valid but absent from the
      // provider's static catalogue.
      activeAnthropic('my-claude-deployment');

      const resolved = await provider.resolveConfigForScope('utility', 'org-123');

      expect(resolved?.modelId).toBe('my-claude-deployment');
      expect(adapter.listModels).not.toHaveBeenCalled();
    });

    it('keeps a stored model when the provider catalog degrades to the placeholder entry', async () => {
      // OpenAI-compatible adapters return a single `default` entry when the live
      // `/models` call fails; that must not overwrite an explicit stored model.
      const adapter = makeAnthropicAdapter([{ id: 'default', label: 'Default', kind: 'text', capabilities: { text: true } }]);
      (resolution.resolveAI as any).mockImplementation((id: string) => (id === 'anthropic' ? adapter : undefined));
      activeAnthropic('claude-sonnet-5', 'sk-ant-placeholder');

      const resolved = await provider.resolveConfigForScope('utility', 'org-123');

      expect(resolved?.modelId).toBe('claude-sonnet-5');
    });

    it('reports a clear missing-model error for an active non-OpenAI provider with no catalogue model', async () => {
      const adapter = makeAnthropicAdapter([]);
      (resolution.resolveAI as any).mockImplementation((id: string) => (id === 'anthropic' ? adapter : undefined));
      activeAnthropic('', 'sk-ant-empty-active');

      const caught: any = await (provider as any)
        ._resolveConfig('utility', 'org-123')
        .catch((err: unknown) => err);

      expect(caught).toBeInstanceOf(Error);
      expect(caught.message).toContain('AI provider "anthropic" has no compatible model');
      expect(caught.message).toContain('low-reasoning');
    });

    it('resolves a compatible model for a non-OpenAI fallback provider with no stored model', async () => {
      const adapter = makeAnthropicAdapter();
      wirePrimaryOpenaiWithAnthropicFallback(adapter);
      fallbackAnthropicConfig(null);

      const result = await provider.generateText('utility', 'Hello', { orgId: 'org-123' });

      expect(result).toBe('Anthropic response');
      expect(adapter.createLanguageModel).toHaveBeenCalledWith(
        { apiKey: 'sk-ant' },
        'claude-haiku-4-5',
        expect.any(Object),
      );
      expect(adapter.createLanguageModel).not.toHaveBeenCalledWith(
        { apiKey: 'sk-ant' },
        'gpt-4.1',
        expect.any(Object),
      );
    });

    it('uses a stored fallback model as is, even when the catalogue does not list it', async () => {
      const adapter = makeAnthropicAdapter();
      wirePrimaryOpenaiWithAnthropicFallback(adapter);
      // Azure deployment names and Bedrock inference-profile ids are valid ids
      // that the provider's static catalogue does not list.
      fallbackAnthropicConfig('my-claude-deployment');

      const result = await provider.generateText('utility', 'Hello', { orgId: 'org-123' });

      expect(result).toBe('Anthropic response');
      expect(adapter.createLanguageModel).toHaveBeenCalledWith(
        { apiKey: 'sk-ant' },
        'my-claude-deployment',
        expect.any(Object),
      );
      expect(adapter.listModels).not.toHaveBeenCalled();
    });

    it('reports a clear missing-model error instead of sending an OpenAI ID to a fallback provider', async () => {
      const adapter = makeAnthropicAdapter([]);
      wirePrimaryOpenaiWithAnthropicFallback(adapter);
      fallbackAnthropicConfig(null, 'sk-ant-empty-fallback');

      const caught: any = await provider
        .generateText('utility', 'Hello', { orgId: 'org-123' })
        .catch((err: unknown) => err);

      expect(caught).toBeInstanceOf(Error);
      expect(caught.message).toContain('primary provider down');
      expect(caught.message).not.toContain('no compatible model');
      expect(adapter.createLanguageModel).not.toHaveBeenCalled();
    });

    it('keeps the primary BudgetExceeded when the fallback has no compatible model', async () => {
      const adapter = makeAnthropicAdapter([]);
      wirePrimaryOpenaiWithAnthropicFallback(adapter);
      fallbackAnthropicConfig(null, 'sk-ant-empty-budget');
      budgetAllowed = false;

      const caught: any = await provider
        .generateText('utility', 'Hello', { orgId: 'org-123' })
        .catch((err: unknown) => err);

      expect(caught).toBeInstanceOf(BudgetExceeded);
      expect(adapter.listModels).toHaveBeenCalled();
      expect(adapter.createLanguageModel).not.toHaveBeenCalled();
    });
  });

  describe('generateObject', () => {
    it('generates structured output via the resolved model', async () => {
      const result = await provider.generateObject<any>(
        'utility',
        'Extract data',
        { title: 'test' },
        { orgId: 'org-123' },
      );
      expect(result).toBeDefined();
    });

    it('folds the JSON instruction into a string system message (LanguageModelV2 shape)', async () => {
      mockDoGenerate.mockClear();
      await provider.generateObject<any>(
        'utility',
        'Extract data',
        { title: 'test' },
        { orgId: 'org-123', system: 'You extract fields.' },
      );
      const { prompt } = mockDoGenerate.mock.calls.at(-1)![0];
      expect(prompt[0].role).toBe('system');
      expect(typeof prompt[0].content).toBe('string');
      expect(prompt[0].content).toContain('You extract fields.');
      expect(prompt[0].content).toContain('Return only valid JSON');
      expect(prompt[1]).toEqual({ role: 'user', content: [{ type: 'text', text: 'Extract data' }] });
    });

    it('parses JSON extracted from the V2 content[] array', async () => {
      const result = await provider.generateObject<any>(
        'utility',
        'Extract data',
        { title: 'test' },
        { orgId: 'org-123' },
      );
      // mockDoGenerate returns content:[{type:'text', text:'{"title":"test"}'}] for JSON prompts
      expect(result).toEqual({ title: 'test' });
    });

    it('records usage and still throws when an output guardrail blocks the response', async () => {
      (budget.recordSpend as any).mockClear();
      (guardrails.checkOutput as any).mockRejectedValueOnce(new GuardrailViolation('blocked output'));

      await expect(
        provider.generateObject<any>('utility', 'Extract data', { title: 'test' }, { orgId: 'org-123' }),
      ).rejects.toThrow(GuardrailViolation);

      expect(budget.recordSpend).toHaveBeenCalledTimes(1);
      expect((budget.recordSpend as any).mock.calls[0][0]).toMatchObject({
        organizationId: 'org-123',
        provider: 'openai',
        model: 'gpt-4.1',
        inputTokens: 10,
        outputTokens: 20,
      });
    });
  });

  describe('abort signal threading', () => {
    it('generateText passes options.signal as abortSignal to doGenerate', async () => {
      mockDoGenerate.mockClear();
      const controller = new AbortController();

      await provider.generateText('utility', 'Hello world', {
        orgId: 'org-123',
        signal: controller.signal,
      });

      expect(mockDoGenerate.mock.calls.at(-1)![0].abortSignal).toBe(controller.signal);
    });

    it('generateObject passes options.signal as abortSignal to doGenerate', async () => {
      mockDoGenerate.mockClear();
      const controller = new AbortController();

      await provider.generateObject<any>(
        'utility',
        'Extract data',
        { title: 'test' },
        { orgId: 'org-123', signal: controller.signal },
      );

      expect(mockDoGenerate.mock.calls.at(-1)![0].abortSignal).toBe(controller.signal);
    });

    it('generateTextWithModel passes args.signal as abortSignal to doGenerate', async () => {
      mockDoGenerate.mockClear();
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'sk-test' },
      });
      const controller = new AbortController();

      await provider.generateTextWithModel('org-123', 'openai', 'v1', 'gpt-4.1', {
        prompt: 'Hello',
        signal: controller.signal,
      });

      expect(mockDoGenerate.mock.calls.at(-1)![0].abortSignal).toBe(controller.signal);
    });

    it('generateTextWithModel sends args.system as a string system message ahead of the user parts', async () => {
      mockDoGenerate.mockClear();
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'sk-test' },
      });

      await provider.generateTextWithModel('org-123', 'openai', 'v1', 'gpt-4.1', {
        prompt: 'Hello',
        system: 'Be brief.',
      });

      const { prompt } = mockDoGenerate.mock.calls.at(-1)![0];
      expect(prompt).toEqual([
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
      ]);
    });

    it('generateObjectWithModel sends args.system and wraps the prompt in text parts (never a bare string)', async () => {
      mockDoGenerate.mockClear();
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'sk-test' },
      });
      mockDoGenerate.mockResolvedValueOnce({
        content: [{ type: 'text', text: '{"title": "test"}' }],
        usage: { inputTokens: 10, outputTokens: 20 },
        finishReason: 'stop',
      });

      await provider.generateObjectWithModel('org-123', 'openai', 'v1', 'gpt-4.1', {
        prompt: 'Extract data',
        system: 'Classify comments.',
      });

      const { prompt } = mockDoGenerate.mock.calls.at(-1)![0];
      expect(prompt).toEqual([
        { role: 'system', content: 'Classify comments.' },
        { role: 'user', content: [{ type: 'text', text: 'Extract data' }] },
      ]);
    });

    it('generateObjectWithModel passes args.signal as abortSignal to doGenerate', async () => {
      mockDoGenerate.mockClear();
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'sk-test' },
      });
      mockDoGenerate.mockResolvedValueOnce({
        content: [{ type: 'text', text: '{"title": "test"}' }],
        usage: { inputTokens: 10, outputTokens: 20 },
        finishReason: 'stop',
      });
      const controller = new AbortController();

      await provider.generateObjectWithModel('org-123', 'openai', 'v1', 'gpt-4.1', {
        prompt: 'Extract data',
        signal: controller.signal,
      });

      expect(mockDoGenerate.mock.calls.at(-1)![0].abortSignal).toBe(controller.signal);
    });
  });

  describe('semantic cache + routing (opt-in, off by default)', () => {
    function makeCache(over: Partial<{ get: any; set: any; setModelProvider: any }> = {}) {
      return {
        get: over.get ?? vi.fn().mockResolvedValue(null),
        set: over.set ?? vi.fn().mockResolvedValue(undefined),
        setModelProvider: over.setModelProvider ?? vi.fn(),
      };
    }
    function makeRouter(modelId?: string) {
      return {
        resolveModel: vi.fn().mockResolvedValue({
          modelId: modelId ?? 'gpt-4.1',
          routed: !!modelId,
          blocked: false,
        }),
      };
    }
    function makeProvider(cache?: any, router?: any) {
      return new AIModelProvider(
        aiSettings as any,
        orgAiSettings as any,
        settingsManager as any,
        telemetry as any,
        health as any,
        budget as any,
        guardrails as any,
        brandsService,
        resolution as any,
        defaultsResolution as any,
        mockKernel as any,
        cache,
        router,
      );
    }

    it('default-off: no cache services injected ⇒ model is still called, behavior unchanged', async () => {
      mockDoGenerate.mockClear();
      const result = await provider.generateText('utility', 'Hello world', { orgId: 'org-123' });
      expect(result).toBe('Generated response');
      expect(mockDoGenerate).toHaveBeenCalledTimes(1);
    });

    it('wires the embedding tier on construction via setModelProvider', () => {
      const cache = makeCache();
      makeProvider(cache, makeRouter());
      expect(cache.setModelProvider).toHaveBeenCalledTimes(1);
    });

    it('cache hit returns the cached value WITHOUT calling the model', async () => {
      mockDoGenerate.mockClear();
      const cache = makeCache({ get: vi.fn().mockResolvedValue('cached!') });
      const p = makeProvider(cache, makeRouter());
      const result = await p.generateText('utility', 'Hello world', { orgId: 'org-123' });
      expect(result).toBe('cached!');
      expect(mockDoGenerate).not.toHaveBeenCalled();
      expect(cache.set).not.toHaveBeenCalled();
    });

    it('cache miss populates the cache after a successful generation', async () => {
      mockDoGenerate.mockClear();
      const cache = makeCache();
      const p = makeProvider(cache, makeRouter());
      const result = await p.generateText('utility', 'Hello world', { orgId: 'org-123' });
      expect(result).toBe('Generated response');
      expect(mockDoGenerate).toHaveBeenCalledTimes(1);
      expect(cache.set).toHaveBeenCalledTimes(1);
      // the cache.set call is scoped per org + scope
      const [orgId, scope] = cache.set.mock.calls[0];
      expect(orgId).toBe('org-123');
      expect(scope).toBe('utility');
    });

    it('uses distinct org ids in cache keys for different orgs (no cross-org collision)', async () => {
      const getA = vi.fn().mockResolvedValue(null);
      const cache = makeCache({ get: getA });
      const p = makeProvider(cache, makeRouter());
      await p.generateText('utility', 'same prompt', { orgId: 'org-A' });
      await p.generateText('utility', 'same prompt', { orgId: 'org-B' });
      const orgsQueried = getA.mock.calls.map((c: any[]) => c[0]);
      expect(orgsQueried).toContain('org-A');
      expect(orgsQueried).toContain('org-B');
    });

    it('routing-off: configured model resolves unchanged even with a router present', async () => {
      const router = makeRouter(); // returns same gpt-4.1, routed:false
      const p = makeProvider(makeCache(), router);
      const resolved = await p.resolveConfigForScope('utility', 'org-123');
      expect(resolved?.modelId).toBe('gpt-4.1');
    });

    it('routing-on: router selects a different model id', async () => {
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'openai',
        defaultModel: 'gpt-4.1',
        credentials: { apiKey: 'sk-x' },
      });
      const router = makeRouter('gpt-4o-mini');
      const p = makeProvider(makeCache(), router);
      const resolved = await p.resolveConfigForScope('utility', 'org-123');
      expect(router.resolveModel).toHaveBeenCalled();
      expect(resolved?.modelId).toBe('gpt-4o-mini');
    });

    it('embedding tier degrades to prompt-hash when embeddings unavailable', async () => {
      // The mock adapter returns an embedding model without a usable doEmbed, so the cache's
      // semantic tier can't compute vectors and silently degrades to prompt-hash only.
      const cache = makeCache();
      const p = makeProvider(cache, makeRouter());
      const result = await p.generateText('utility', 'Hello world', { orgId: 'org-123' });
      expect(result).toBe('Generated response');
      // prompt-hash tier still populates after generation.
      expect(cache.set).toHaveBeenCalled();
    });
  });

  describe('resilience (agent-chaos-core)', () => {
    it('creates a chaos engine with standard injectors', () => {
      const engine = createChaosEngine({
        probability: 0.5,
        seed: 42,
      });
      expect(engine).toBeDefined();
    });

    it('creates standard injectors including timeout and rate-limit', () => {
      const injectors = createStandardInjectors({ probability: 0.5 });
      expect(injectors.length).toBeGreaterThan(0);
      const timeoutInjector = injectors.find((i: any) => i instanceof TimeoutInjector);
      expect(timeoutInjector).toBeDefined();
    });

    it('timeout injector has configurable delay', () => {
      const injector = new TimeoutInjector({ timeoutMs: 5000 });
      expect(injector).toBeDefined();
    });
  });

  describe('category defaults (unconditional)', () => {
    it('uses a stored high-reasoning default for generator/agent/mcp scopes and reasoning:true', async () => {
      (defaultsResolution.resolve as any).mockImplementation(
        (_domain: string, category: string) => {
          if (category === 'high-reasoning') {
            return Promise.resolve({
              providerId: 'openai',
              version: 'v1',
              model: 'gpt-5',
              source: 'stored',
            });
          }
          return Promise.resolve(null);
        },
      );

      for (const scope of ['generator', 'agent', 'mcp'] as const) {
        const resolved = await provider.resolveConfigForScope(scope, 'org-123');
        expect(resolved?.providerId).toBe('openai');
        expect(resolved?.modelId).toBe('gpt-5');
      }

      const reasoningResolved = await provider.resolveConfigForScope('utility', 'org-123', { reasoning: true });
      expect(reasoningResolved?.providerId).toBe('openai');
      expect(reasoningResolved?.modelId).toBe('gpt-5');

      const resolve = vi.spyOn(provider, 'resolveConfigForScope');
      await provider.governedLanguageModel('utility', 'org-123', { reasoning: true });
      expect(resolve).toHaveBeenLastCalledWith('utility', 'org-123', { reasoning: true });
    });

    it('budget-checks the resolved non-active default provider, not the active one', async () => {
      // KAN-1229: a category default may select an enabled provider that is not
      // the org's active row. The budget gate must see that provider so its cap
      // is enforced instead of silently skipped.
      (defaultsResolution.resolve as any).mockResolvedValue({
        providerId: 'anthropic',
        version: 'v1',
        model: 'claude-sonnet',
        source: 'stored',
      });
      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'anthropic') {
          return {
            identifier: 'anthropic',
            name: 'Anthropic',
            credentialFields: [{ key: 'apiKey', label: 'API Key', type: 'password', required: true }],
            createLanguageModel: vi.fn().mockReturnValue(mockLanguageModel),
            createLangchainModel: vi.fn(),
          };
        }
        return undefined;
      });
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'sk-anthropic' },
        defaultModel: 'claude-sonnet',
      });

      await provider.languageModel('generator', 'org-123');

      expect(budget.checkBudget).toHaveBeenCalledWith('generator', 'org-123', 'anthropic', {
        checkOnly: true,
      });
    });

    it('falls back to SURFACE_DEFAULTS when no candidate is resolved', async () => {
      (defaultsResolution.resolve as any).mockResolvedValue(null);
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'openai',
        defaultModel: '',
        credentials: { apiKey: 'sk-test' },
      });

      const resolved = await provider.resolveConfigForScope('agent', 'org-123');
      expect(resolved?.modelId).toBe('gpt-5.2');
    });

    it('consults category defaults even when AI_MODEL_DEFAULTS_ENABLED=false is set (no kill switch)', async () => {
      // v1.0.0 removed the kill switch — the env var must be inert and the
      // category-defaults path always taken.
      vi.stubEnv('AI_MODEL_DEFAULTS_ENABLED', 'false');
      try {
        (defaultsResolution.resolve as any).mockResolvedValue({
          providerId: 'openai',
          version: 'v1',
          model: 'gpt-5',
          source: 'stored',
        });

        const resolved = await provider.resolveConfigForScope('utility', 'org-123');

        expect(defaultsResolution.resolve).toHaveBeenCalledWith('ai', 'low-reasoning', 'org-123');
        expect(resolved?.modelId).toBe('gpt-5');
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  describe('capability checks use the org-pinned version (PV-01)', () => {
    it('resolveProviderRef returns providerId and version from resolved config', async () => {
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'openai',
        defaultModel: 'gpt-4.1',
        version: 'v2',
        credentials: { apiKey: 'sk-test' },
      });

      const ref = await provider.resolveProviderRef('utility', 'org-123');

      expect(ref.providerId).toBe('openai');
      expect(ref.version).toBe('v2');
    });

    it('hasCapability passes version to _resolveAI', () => {
      (resolution.resolveAI as any).mockClear();
      provider.hasCapability('openai', 'vision', 'v2');
      expect(resolution.resolveAI).toHaveBeenCalledWith('openai', {
        version: 'v2',
        credentials: {},
        orgId: undefined,
      });
    });

    it('hasCapability does not hard-default to v1 when no version is supplied', () => {
      (resolution.resolveAI as any).mockClear();
      provider.hasCapability('openai', 'vision');
      expect(resolution.resolveAI).toHaveBeenCalledWith('openai', {
        version: undefined,
        credentials: {},
        orgId: undefined,
      });
    });

    it('modelHasCapability passes version to _resolveAI', async () => {
      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'openai') {
          return {
            identifier: 'openai',
            credentialFields: [{ key: 'apiKey' }],
            listModels: vi.fn().mockResolvedValue([
              { id: 'gpt-4o', capabilities: { vision: true } },
            ]),
          };
        }
        return undefined;
      });

      await provider.modelHasCapability('openai', 'gpt-4o', 'vision', { apiKey: 'k' }, 'v3');

      expect(resolution.resolveAI).toHaveBeenCalledWith('openai', {
        credentials: { apiKey: 'k' },
        version: 'v3',
      });
    });
  });

  describe('generateTextWithModel / generateObjectWithModel', () => {
    it('passes the explicit model id to createLanguageModel', async () => {
      const createLanguageModel = vi.fn().mockReturnValue(mockLanguageModel);
      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'openai') {
          return {
            identifier: 'openai',
            credentialFields: [{ key: 'apiKey', required: true }],
            createLanguageModel,
          };
        }
        return undefined;
      });
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'sk-test' },
      });

      await provider.generateTextWithModel('org-123', 'openai', 'v1', 'custom-model-42', {
        prompt: 'Hello',
      });

      expect(createLanguageModel).toHaveBeenCalledWith(
        { apiKey: 'sk-test' },
        'custom-model-42',
        { temperature: undefined },
      );
    });

    it('runs governance wrappers when generating text with an explicit model', async () => {
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'sk-test' },
      });

      await provider.generateTextWithModel('org-123', 'openai', 'v1', 'gpt-4.1', {
        prompt: 'Hello',
      });

      expect(budget.checkBudget).toHaveBeenCalledWith('utility', 'org-123', 'openai', {
        reservationUsd: expect.any(Number),
      });
      expect(guardrails.checkInput).toHaveBeenCalledWith('Hello', { orgId: 'org-123' });
      expect(telemetry.startSpan).toHaveBeenCalled();
      expect(guardrails.checkOutput).toHaveBeenCalled();
      expect(health.recordSuccess).toHaveBeenCalledWith('openai');
    });

    it('splits a data-URI imageUrl into a raw-base64 file part (no doubled prefix)', async () => {
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'sk-test' },
      });
      // 1x1 transparent PNG — provider adapters prepend their own
      // `data:<mime>;base64,` to a string `data`, so the part must carry the
      // raw payload only ("Invalid base64 image_url" otherwise).
      const b64 =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

      await provider.generateTextWithModel('org-123', 'openai', 'v1', 'gpt-4.1', {
        prompt: 'describe this image',
        imageUrl: `data:image/png;base64,${b64}`,
      });

      const prompt = mockDoGenerate.mock.calls.at(-1)![0].prompt;
      const filePart = prompt[0].content.find((p: any) => p.type === 'file');
      expect(filePart.mediaType).toBe('image/png');
      expect(filePart.data).toBe(b64);
    });

    it('passes a remote imageUrl as a URL file part instead of base64-wrapping it', async () => {
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'sk-test' },
      });

      await provider.generateTextWithModel('org-123', 'openai', 'v1', 'gpt-4.1', {
        prompt: 'describe this image',
        imageUrl: 'https://example.com/sheet.png',
      });

      const prompt = mockDoGenerate.mock.calls.at(-1)![0].prompt;
      const filePart = prompt[0].content.find((p: any) => p.type === 'file');
      expect(filePart.data).toBeInstanceOf(URL);
      expect((filePart.data as URL).toString()).toBe('https://example.com/sheet.png');
    });

    it('builds one file part per imageUrl, in caller order (multi-image critique)', async () => {
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'sk-test' },
      });
      const b64 =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

      await provider.generateTextWithModel('org-123', 'openai', 'v1', 'gpt-4.1', {
        prompt: 'compare Image 1 against Image 2',
        imageUrl: [`data:image/png;base64,${b64}`, 'https://example.com/reference.jpg'],
      });

      const prompt = mockDoGenerate.mock.calls.at(-1)![0].prompt;
      const content = prompt[0].content;
      // Text part first, then file parts in the order the URLs were passed —
      // the critic prompt addresses "Image 1"/"Image 2" by this order.
      expect(content[0].type).toBe('text');
      expect(content[1].type).toBe('file');
      expect(content[1].data).toBe(b64);
      expect(content[2].type).toBe('file');
      expect(content[2].data).toBeInstanceOf(URL);
      expect((content[2].data as URL).toString()).toBe('https://example.com/reference.jpg');
      expect(content).toHaveLength(3);
    });

    it('runs governance wrappers when generating an object with an explicit model', async () => {
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'sk-test' },
      });
      mockDoGenerate.mockResolvedValueOnce({
        content: [{ type: 'text', text: '{"title": "test"}' }],
        usage: { inputTokens: 10, outputTokens: 20 },
        finishReason: 'stop',
      });

      await provider.generateObjectWithModel('org-123', 'openai', 'v1', 'gpt-4.1', {
        prompt: 'Extract data',
      });

      expect(budget.checkBudget).toHaveBeenCalledWith('utility', 'org-123', 'openai', {
        reservationUsd: expect.any(Number),
      });
      expect(guardrails.checkInput).toHaveBeenCalledWith('Extract data', { orgId: 'org-123' });
      expect(telemetry.startSpan).toHaveBeenCalled();
      expect(guardrails.checkOutput).toHaveBeenCalled();
      expect(health.recordSuccess).toHaveBeenCalledWith('openai');
    });

    it('applies input guardrail redactions to workflow message text parts before doGenerate', async () => {
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'sk-test' },
      });
      (guardrails.checkInput as any).mockImplementation(async (text: string) =>
        text.replaceAll('person@example.com', '[REDACTED]'),
      );
      const filePart = {
        type: 'file',
        mediaType: 'image/png',
        data: new URL('https://example.com/image.png'),
      };
      const messages = [
        { role: 'system', content: 'You are a helpful assistant' },
        { role: 'user', content: 'Email person@example.com about the launch' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Forward person@example.com' },
            filePart,
            { type: 'text', text: 'No PII in this part' },
          ],
        },
      ];

      await provider.generateTextWithModel('org-123', 'openai', 'v1', 'gpt-4.1', { messages });

      const prompt = mockDoGenerate.mock.calls.at(-1)![0].prompt;
      expect(prompt).toEqual([
        { role: 'system', content: 'You are a helpful assistant' },
        { role: 'user', content: 'Email [REDACTED] about the launch' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Forward [REDACTED]' },
            filePart,
            { type: 'text', text: 'No PII in this part' },
          ],
        },
      ]);
      expect(JSON.stringify(prompt)).not.toContain('person@example.com');
      // Guardrails must not mutate caller-owned messages.
      expect(messages[1].content).toBe('Email person@example.com about the launch');
      expect(messages[2].content[0].text).toBe('Forward person@example.com');
      (guardrails.checkInput as any).mockImplementation(async (text: string) => text);
    });

    it('applies input guardrail redactions to object-call message text parts before doGenerate', async () => {
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'sk-test' },
      });
      mockDoGenerate.mockResolvedValueOnce({
        content: [{ type: 'text', text: '{"title": "test"}' }],
        usage: { inputTokens: 10, outputTokens: 20 },
        finishReason: 'stop',
      });
      (guardrails.checkInput as any).mockImplementation(async (text: string) =>
        text.replaceAll('person@example.com', '[REDACTED]'),
      );
      const messages = [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Extract a title from person@example.com' },
            { type: 'file', mediaType: 'image/png', data: 'abc' },
          ],
        },
      ];

      await provider.generateObjectWithModel('org-123', 'openai', 'v1', 'gpt-4.1', { messages });

      const prompt = mockDoGenerate.mock.calls.at(-1)![0].prompt;
      expect(prompt).toEqual([
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Extract a title from [REDACTED]' },
            { type: 'file', mediaType: 'image/png', data: 'abc' },
          ],
        },
      ]);
      expect(JSON.stringify(prompt)).not.toContain('person@example.com');
      (guardrails.checkInput as any).mockImplementation(async (text: string) => text);
    });

    it('records usage and still throws when an output guardrail blocks generateTextWithModel', async () => {
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'sk-test' },
      });
      (budget.recordSpend as any).mockClear();
      (guardrails.checkOutput as any).mockRejectedValueOnce(new GuardrailViolation('blocked output'));

      await expect(
        provider.generateTextWithModel('org-123', 'openai', 'v1', 'gpt-4.1', { prompt: 'Hello' }),
      ).rejects.toThrow(GuardrailViolation);

      expect(budget.recordSpend).toHaveBeenCalledTimes(1);
      expect((budget.recordSpend as any).mock.calls[0][0]).toMatchObject({
        organizationId: 'org-123',
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 10,
        outputTokens: 20,
      });
    });

    it('records usage and still throws when an output guardrail blocks generateObjectWithModel', async () => {
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'sk-test' },
      });
      mockDoGenerate.mockResolvedValueOnce({
        content: [{ type: 'text', text: '{"title": "test"}' }],
        usage: { inputTokens: 10, outputTokens: 20 },
        finishReason: 'stop',
      });
      (budget.recordSpend as any).mockClear();
      (guardrails.checkOutput as any).mockRejectedValueOnce(new GuardrailViolation('blocked output'));

      await expect(
        provider.generateObjectWithModel('org-123', 'openai', 'v1', 'gpt-4.1', { prompt: 'Extract data' }),
      ).rejects.toThrow(GuardrailViolation);

      expect(budget.recordSpend).toHaveBeenCalledTimes(1);
      expect((budget.recordSpend as any).mock.calls[0][0]).toMatchObject({
        organizationId: 'org-123',
        provider: 'openai',
        model: 'gpt-4.1',
        scope: 'utility',
        inputTokens: 10,
        outputTokens: 20,
      });
    });

    it('rejects with BadRequestException when modelId is omitted', async () => {
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'sk-test' },
      });

      await expect(
        provider.generateTextWithModel('org-123', 'openai', 'v1', undefined as any, { prompt: 'Hello' }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        provider.generateObjectWithModel('org-123', 'openai', 'v1', undefined as any, { prompt: 'JSON' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects with GuardrailViolation when input guardrails reject', async () => {
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'sk-test' },
      });
      (budget.releaseReservation as any).mockClear();
      (guardrails.checkInput as any).mockRejectedValueOnce(new GuardrailViolation('blocked prompt'));

      await expect(
        provider.generateTextWithModel('org-123', 'openai', 'v1', 'gpt-4.1', { prompt: 'bad prompt' }),
      ).rejects.toThrow(GuardrailViolation);

      expect(mockDoGenerate).not.toHaveBeenCalled();
      expect(budget.releaseReservation).toHaveBeenCalledWith('lease-1');
    });

    it('releases the lease when output guardrails reject after a successful call', async () => {
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'sk-test' },
      });
      (budget.releaseReservation as any).mockClear();
      (guardrails.checkOutput as any).mockRejectedValueOnce(
        new GuardrailViolation('blocked output'),
      );

      await expect(
        provider.generateTextWithModel('org-123', 'openai', 'v1', 'gpt-4.1', { prompt: 'Hello' }),
      ).rejects.toThrow(GuardrailViolation);

      expect(budget.releaseReservation).toHaveBeenCalledWith('lease-1');
    });

    it('rejects with BudgetExceeded when budget check disallows text generation', async () => {
      const createLanguageModel = vi.fn();
      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'openai') {
          return {
            identifier: 'openai',
            credentialFields: [{ key: 'apiKey', required: true }],
            createLanguageModel,
          };
        }
        return undefined;
      });
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'sk-test' },
      });
      (budget.checkBudget as any).mockResolvedValueOnce({ allowed: false, reason: 'monthly cap hit' });

      await expect(
        provider.generateTextWithModel('org-123', 'openai', 'v1', 'gpt-4.1', { prompt: 'Hello' }),
      ).rejects.toThrow(BudgetExceeded);

      expect(createLanguageModel).not.toHaveBeenCalled();
    });

    it('rejects with BudgetExceeded when budget check disallows object generation', async () => {
      const createLanguageModel = vi.fn();
      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'openai') {
          return {
            identifier: 'openai',
            credentialFields: [{ key: 'apiKey', required: true }],
            createLanguageModel,
          };
        }
        return undefined;
      });
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'sk-test' },
      });
      (budget.checkBudget as any).mockResolvedValueOnce({ allowed: false, reason: 'daily cap hit' });

      await expect(
        provider.generateObjectWithModel('org-123', 'openai', 'v1', 'gpt-4.1', { prompt: 'JSON' }),
      ).rejects.toThrow(BudgetExceeded);

      expect(createLanguageModel).not.toHaveBeenCalled();
    });

    it('resolves credentials via latest active version when no version is passed (PV-03)', async () => {
      mockGetByIdentifier.mockImplementation((_orgId: string, _id: string, v?: string) => {
        // Simulate OrgAiSettingsService: when version is omitted the service resolves
        // the org's pinned v2 row; a hardcoded v1 default would return null.
        if (v === 'v2' || v === undefined) {
          return { credentials: { apiKey: 'v2-key' } };
        }
        return null;
      });

      const creds = await (provider as any)._credentialsForProvider('org-123', 'openai');

      expect(creds).toEqual({ apiKey: 'v2-key' });
      expect(mockGetByIdentifier).toHaveBeenCalledWith('org-123', 'openai', undefined);
    });
  });

  describe('governedLanguageModel', () => {
    const partsStream = (parts: any[]) =>
      new ReadableStream({
        start(controller) {
          for (const p of parts) controller.enqueue(p);
          controller.close();
        },
      });
    const drain = async (stream: ReadableStream) => {
      const out: any[] = [];
      const reader = stream.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        out.push(value);
      }
      return out;
    };

    it('returns a proxy whose doGenerate runs governance and records usage', async () => {
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'sk-test' },
      });

      const governed = await provider.governedLanguageModel('agent', 'org-123');
      const result = await governed.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
      });

      expect(result.content?.[0]?.text).toBe('Generated response');
      expect(budget.checkBudget).toHaveBeenCalledWith('agent', 'org-123', 'openai', {
        reservationUsd: expect.any(Number),
      });
      expect(guardrails.checkInput).toHaveBeenCalledWith('Hello', { orgId: 'org-123' });
      expect(guardrails.checkOutput).toHaveBeenCalledWith('Generated response', { orgId: 'org-123' });
      expect(health.recordSuccess).toHaveBeenCalledWith('openai');
      // Usage must be recorded exactly once (by the budget wrapper applied in
      // languageModel()); the governance wrapper must not double-record.
      expect(budget.recordSpend).toHaveBeenCalledTimes(1);
    });

    it('proxy doGenerate rejects when the input guardrails reject', async () => {
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'sk-test' },
      });
      (guardrails.checkInput as any).mockRejectedValueOnce(new GuardrailViolation('blocked'));

      const governed = await provider.governedLanguageModel('agent', 'org-123');

      await expect(
        governed.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'bad' }] }],
        }),
      ).rejects.toThrow(GuardrailViolation);
    });

    it('applies output guardrails to streamed text before releasing it', async () => {
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'sk-test' },
      });
      (mockLanguageModel as any).doStream = vi.fn().mockResolvedValue({
        stream: partsStream([
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: '1' },
          { type: 'text-delta', id: '1', delta: 'PO' },
          { type: 'text-delta', id: '1', delta: 'NG' },
          { type: 'text-end', id: '1' },
          { type: 'finish', finishReason: 'stop', usage: { inputTokens: 4, outputTokens: 2 } },
        ]),
      });
      (guardrails.checkOutput as any).mockResolvedValueOnce('[REDACTED]');

      const governed = await provider.governedLanguageModel('agent', 'org-123');
      const response = await governed.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
      });
      const parts = await drain(response.stream);

      expect(guardrails.checkInput).toHaveBeenCalledWith('Hello', { orgId: 'org-123' });
      expect(budget.checkBudget).toHaveBeenCalledWith('agent', 'org-123', 'openai', {
        reservationUsd: expect.any(Number),
      });
      // The guardrail sees the whole response, including matches split across
      // provider chunks, not one delta at a time.
      expect(guardrails.checkOutput).toHaveBeenCalledTimes(1);
      expect(guardrails.checkOutput).toHaveBeenCalledWith('PONG', { orgId: 'org-123' });
      expect(parts.map((p) => p.type)).toEqual([
        'stream-start',
        'text-start',
        'text-delta',
        'text-delta',
        'text-end',
        'finish',
      ]);
      expect(
        parts
          .filter((p) => p.type === 'text-delta')
          .map((p) => p.delta)
          .join(''),
      ).toBe('[REDACTED]');
      expect(health.recordSuccess).toHaveBeenCalledTimes(1);
      // Usage is still recorded exactly once by the budget wrapper.
      expect(budget.recordSpend).toHaveBeenCalledTimes(1);
    });

    it('does not deliver streamed text when an output guardrail blocks it', async () => {
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'sk-test' },
      });
      (mockLanguageModel as any).doStream = vi.fn().mockResolvedValue({
        stream: partsStream([
          { type: 'text-start', id: '1' },
          { type: 'text-delta', id: '1', delta: 'PON' },
          { type: 'text-delta', id: '1', delta: 'G' },
          { type: 'text-end', id: '1' },
          { type: 'finish', finishReason: 'stop', usage: { inputTokens: 4, outputTokens: 2 } },
        ]),
      });
      (guardrails.checkOutput as any).mockRejectedValueOnce(
        new GuardrailViolation('blocked output', 'content-policy', 'block'),
      );

      const governed = await provider.governedLanguageModel('agent', 'org-123');
      const response = await governed.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
      });

      const received: any[] = [];
      const reader = response.stream.getReader();
      await expect(
        (async () => {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            received.push(value);
          }
        })(),
      ).rejects.toThrow(GuardrailViolation);

      expect(guardrails.checkOutput).toHaveBeenCalledWith('PONG', { orgId: 'org-123' });
      expect(received).toEqual([]);
      expect(health.recordSuccess).not.toHaveBeenCalled();
    });

    it('streams parts unbuffered when no output guardrail is enabled', async () => {
      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'sk-test' },
      });
      (guardrails.hasActiveOutputGuardrails as any).mockResolvedValueOnce(false);

      const startPart = { type: 'text-start', id: '1' };
      const deltaPart = { type: 'text-delta', id: '1', delta: 'PONG' };
      const endPart = { type: 'text-end', id: '1' };
      const finishPart = {
        type: 'finish',
        finishReason: 'stop',
        usage: { inputTokens: 4, outputTokens: 2 },
      };
      let closeSource!: () => void;
      (mockLanguageModel as any).doStream = vi.fn().mockResolvedValue({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue(startPart);
            controller.enqueue(deltaPart);
            closeSource = () => {
              controller.enqueue(endPart);
              controller.enqueue(finishPart);
              controller.close();
            };
          },
        }),
      });

      const governed = await provider.governedLanguageModel('agent', 'org-123');
      const response = await governed.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
      });

      const reader = response.stream.getReader();
      // The provider stream is still open, so the first part must be released
      // immediately instead of being held until the response finishes.
      const first = await Promise.race([
        reader.read(),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('first part was buffered')), 50),
        ),
      ]);
      expect(first).toEqual({ done: false, value: startPart });
      expect(guardrails.hasActiveOutputGuardrails).toHaveBeenCalledTimes(1);
      expect(guardrails.checkOutput).not.toHaveBeenCalled();

      closeSource();
      const rest: any[] = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        rest.push(value);
      }

      expect(rest).toEqual([deltaPart, endPart, finishPart]);
      expect(guardrails.checkOutput).not.toHaveBeenCalled();
      expect(budget.recordSpend).toHaveBeenCalledTimes(1);
    });
  });

  describe('provider-scoped budget enforcement', () => {
    it('blocks the capped provider but still allows a different provider', async () => {
      (budget.checkBudget as any).mockImplementation(
        async (_scope: string, _orgId: string, provider: string) => ({
          allowed: provider !== 'openai',
          reason: provider === 'openai' ? 'provider_budget_exceeded' : undefined,
        }),
      );

      (resolution.resolveAI as any).mockImplementation((id: string) => {
        if (id === 'openai') {
          return {
            identifier: 'openai',
            credentialFields: [{ key: 'apiKey', required: true }],
            createLanguageModel: vi.fn().mockReturnValue(mockLanguageModel),
          };
        }
        if (id === 'anthropic') {
          return {
            identifier: 'anthropic',
            credentialFields: [{ key: 'apiKey', required: true }],
            createLanguageModel: vi.fn().mockReturnValue({
              doGenerate: vi.fn().mockResolvedValue({
                content: [{ type: 'text', text: 'Anthropic response' }],
                usage: { inputTokens: 1, outputTokens: 1 },
              }),
            }),
          };
        }
        return undefined;
      });

      mockGetByIdentifier.mockResolvedValue({
        credentials: { apiKey: 'sk-test' },
      });

      await expect(
        provider.generateTextWithModel('org-123', 'openai', 'v1', 'gpt-4.1', {
          prompt: 'Hello',
        }),
      ).rejects.toThrow(BudgetExceeded);

      const anthropicResult = await provider.generateTextWithModel(
        'org-123',
        'anthropic',
        'v1',
        'claude-sonnet',
        { prompt: 'Hello' },
      );
      expect(anthropicResult).toBe('Anthropic response');
    });
  });

  describe('prompt tool-output sanitization (gateway poisoning fix)', () => {
    // Live-verified prod crash (2026-08-27, org on the gateway hub): Mastra's
    // agent-delegation tool stores providerMetadata.mastra.modelOutput =
    // {type:'text', value: output.text}; when the sub-agent result is an error
    // object without `text` (tool-input validation failure), JSONB persistence
    // drops the undefined value and Mastra's MessageList.llmPrompt() later swaps
    // {type:'text'} (no value) into the tool-result output verbatim. The Vercel
    // AI Gateway zod-rejects that shape ("Invalid input" at
    // prompt[N].content[0]), the stream dies, and the poisoned memory row bricks
    // every later turn of the thread. The wrapper must repair the shape before
    // the prompt leaves for the provider.
    const poisonedPrompt = () => [
      { role: 'user', content: [{ type: 'text', text: 'generate a bird image' }] },
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', toolCallId: 'call_1', toolName: 'agent-media', input: { prompt: 'bird' } },
        ],
      },
      {
        role: 'tool',
        content: [
          // The exact shape recalled from mastra_messages for a failed
          // agent-media delegation (value key dropped by JSONB).
          { type: 'tool-result', toolCallId: 'call_1', toolName: 'agent-media', output: { type: 'text' } },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: 'approved, proceed' }] },
    ];

    const sanitize = (prompt: any) =>
      (provider as any)._sanitizePromptToolOutputs(prompt, 'gateway', 'openai/gpt-4.1-mini');

    it('repairs a text output whose value was dropped (the poisoned shape)', () => {
      const result = sanitize(poisonedPrompt());
      expect(result[2].content[0].output).toEqual({ type: 'text', value: '' });
    });

    it('repairs every other value-less / mis-shaped output variant', () => {
      const tool = (output: any) => ({
        role: 'tool',
        content: [{ type: 'tool-result', toolCallId: 'c', toolName: 't', output }],
      });
      // Missing output entirely.
      expect(sanitize([{ role: 'tool', content: [{ type: 'tool-result', toolCallId: 'c', toolName: 't' }] }])[0].content[0].output)
        .toEqual({ type: 'json', value: null });
      // Bare string output.
      expect(sanitize([tool('raw string')])[0].content[0].output).toEqual({ type: 'text', value: 'raw string' });
      // json with undefined value -> null.
      expect(sanitize([tool({ type: 'json' })])[0].content[0].output).toEqual({ type: 'json', value: null });
      // error-text with non-string value.
      expect(sanitize([tool({ type: 'error-text', value: { code: 1 } })])[0].content[0].output)
        .toEqual({ type: 'error-text', value: '{"code":1}' });
      // content with non-array value -> re-homed as json.
      expect(sanitize([tool({ type: 'content', value: 'x' })])[0].content[0].output)
        .toEqual({ type: 'json', value: 'x' });
      // unknown output type -> re-homed as json.
      expect(sanitize([tool({ type: 'weird', value: 7 })])[0].content[0].output)
        .toEqual({ type: 'json', value: 7 });
    });

    it('passes spec-valid prompts through by reference', () => {
      const prompt = [
        { role: 'system', content: 'sys' },
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        {
          role: 'assistant',
          content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 't', input: {} }],
        },
        {
          role: 'tool',
          content: [
            { type: 'tool-result', toolCallId: 'c1', toolName: 't', output: { type: 'json', value: { needsConfirmation: true } } },
            { type: 'tool-result', toolCallId: 'c2', toolName: 't', output: { type: 'text', value: 'done' } },
            { type: 'tool-result', toolCallId: 'c3', toolName: 't', output: { type: 'json', value: null } },
            { type: 'tool-result', toolCallId: 'c4', toolName: 't', output: { type: 'execution-denied', reason: 'no' } },
            { type: 'tool-result', toolCallId: 'c5', toolName: 't', output: { type: 'content', value: [{ type: 'text', text: 'x' }] } },
          ],
        },
      ];
      expect(sanitize(prompt)).toBe(prompt);
    });

    it('returns non-array prompts untouched', () => {
      expect(sanitize(undefined)).toBe(undefined);
      expect(sanitize('plain string prompt')).toBe('plain string prompt');
    });

    it('does not mutate the caller-owned prompt', async () => {
      const prompt = poisonedPrompt();
      const model = await provider.languageModel('agent', 'org-123');
      const doStream = vi.fn().mockResolvedValue({ stream: new ReadableStream() });
      (mockLanguageModel as any).doStream = doStream;

      await (model as any).doStream({ prompt });

      expect(prompt[2].content[0].output).toEqual({ type: 'text' });
      expect(doStream.mock.calls[0][0].prompt[2].content[0].output).toEqual({ type: 'text', value: '' });
    });

    it('repairs the prompt on the doGenerate path too', async () => {
      const model = await provider.languageModel('agent', 'org-123');
      await (model as any).doGenerate({ prompt: poisonedPrompt() });
      const sent = mockDoGenerate.mock.calls.at(-1)?.[0]?.prompt;
      expect(sent[2].content[0].output).toEqual({ type: 'text', value: '' });
    });

    it('sends a gateway-schema-valid payload after repair (mocked fetch, real @ai-sdk/gateway serialization)', async () => {
      const { createGateway } = await import('@ai-sdk/gateway');
      const fetchSpy = vi.fn().mockResolvedValue(
        new Response('data: {"type":"finish","finishReason":"stop","usage":{"inputTokens":1,"outputTokens":1}}\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
      );
      (resolution.resolveAI as any).mockImplementation((id: string) =>
        id === 'gateway'
          ? {
              identifier: 'gateway',
              name: 'Vercel AI',
              credentialFields: [{ key: 'apiKey', label: 'API Key', type: 'password', required: true }],
              capabilities: { text: true, image: true, vision: true, embeddings: true, speech: true, tools: true },
              createLanguageModel: vi.fn().mockImplementation(() =>
                createGateway({ apiKey: 'gw-test', fetch: fetchSpy as any }).languageModel('openai/gpt-4.1-mini'),
              ),
            }
          : undefined,
      );
      mockGetActiveProvider.mockResolvedValue({
        identifier: 'gateway',
        defaultModel: 'openai/gpt-4.1-mini',
        credentials: { apiKey: 'gw-test' },
      });

      const model = await provider.languageModel('agent', 'org-123');
      await (model as any).doStream({ prompt: poisonedPrompt() });

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const body = JSON.parse(fetchSpy.mock.calls[0][1].body as string);
      // The shape the gateway zod-rejected live (output.value undefined) is now
      // a valid text output.
      expect(body.prompt[2].content[0]).toMatchObject({
        type: 'tool-result',
        toolCallId: 'call_1',
        output: { type: 'text', value: '' },
      });
    });
  });

  describe('budget reservation retention on unrecorded spend (KAN-2426)', () => {
    const failNextSpend = () => {
      (budget.recordSpend as any).mockRejectedValue(new Error('Prisma validation'));
      return vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    };
    const restoreSpendMock = () => {
      (budget.recordSpend as any).mockReset().mockResolvedValue(undefined);
    };

    it('retries spend recording with one stable charge id and treats a duplicate as recorded', async () => {
      (budget.releaseReservation as any).mockClear();
      (budget.recordSpend as any)
        .mockRejectedValueOnce(Object.assign(new Error('duplicate'), { code: 'P2002' }));
      try {
        const result = await provider.generateText('utility', 'Hello world', { orgId: 'org-123' });
        expect(result).toBe('Generated response');
        expect(budget.recordSpend).toHaveBeenCalledTimes(1);
        const spend = (budget.recordSpend as any).mock.calls[0][0];
        expect(spend.id).toMatch(/^ai-charge-/);
        expect(budget.releaseReservation).toHaveBeenCalledWith('lease-1');
      } finally {
        restoreSpendMock();
      }
    });

    it('retries transient spend failures with the same charge id', async () => {
      (budget.releaseReservation as any).mockClear();
      (budget.recordSpend as any)
        .mockRejectedValueOnce(new Error('transient'))
        .mockResolvedValueOnce(undefined);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const result = await provider.generateText('utility', 'Hello world', { orgId: 'org-123' });
        expect(result).toBe('Generated response');
        expect(budget.recordSpend).toHaveBeenCalledTimes(2);
        const first = (budget.recordSpend as any).mock.calls[0][0];
        const second = (budget.recordSpend as any).mock.calls[1][0];
        expect(second.id).toBe(first.id);
        expect(budget.releaseReservation).toHaveBeenCalledWith('lease-1');
      } finally {
        warn.mockRestore();
        restoreSpendMock();
      }
    });

    it('keeps the lease when generateText spend recording fails', async () => {
      (budget.releaseReservation as any).mockClear();
      const warn = failNextSpend();
      try {
        const result = await provider.generateText('utility', 'Hello world', { orgId: 'org-123' });
        expect(result).toBe('Generated response');
        expect(budget.recordSpend).toHaveBeenCalledTimes(3);
        expect(budget.releaseReservation).not.toHaveBeenCalledWith('lease-1');
      } finally {
        warn.mockRestore();
        restoreSpendMock();
      }
    });

    it('keeps the lease when generateObject spend recording fails', async () => {
      (budget.releaseReservation as any).mockClear();
      const warn = failNextSpend();
      try {
        const result = await provider.generateObject<any>(
          'utility',
          'Extract data',
          { title: z.string() },
          { orgId: 'org-123' },
        );
        expect(result).toEqual({ title: 'test' });
        expect(budget.recordSpend).toHaveBeenCalledTimes(3);
        expect(budget.releaseReservation).not.toHaveBeenCalledWith('lease-1');
      } finally {
        warn.mockRestore();
        restoreSpendMock();
      }
    });

    it('keeps the lease when image generation spend recording fails', async () => {
      (resolution.resolveAI as any).mockReturnValueOnce({
        identifier: 'openai',
        name: 'OpenAI',
        credentialFields: [{ key: 'apiKey', required: true }],
        createImageModel: vi.fn().mockReturnValue({
          doGenerate: vi.fn().mockResolvedValue({
            images: ['img'],
            usage: { inputTokens: 5, outputTokens: 0 },
          }),
        }),
      });
      (budget.releaseReservation as any).mockClear();
      const warn = failNextSpend();
      try {
        const model = await provider.imageModel('utility', 'org-123');
        const result = await model.generate('a cat');
        expect(result).toBe('img');
        expect(budget.recordSpend).toHaveBeenCalledTimes(3);
        expect(budget.releaseReservation).not.toHaveBeenCalledWith('lease-1');
      } finally {
        warn.mockRestore();
        restoreSpendMock();
      }
    });

    it('keeps the lease when embedding spend recording fails', async () => {
      (resolution.resolveAI as any).mockReturnValueOnce({
        identifier: 'openai',
        name: 'OpenAI',
        credentialFields: [{ key: 'apiKey', required: true }],
        createEmbeddingModel: vi.fn().mockReturnValue({
          doEmbed: vi.fn().mockResolvedValue({
            embeddings: [[0.1, 0.2]],
            usage: { inputTokens: 4, outputTokens: 0 },
          }),
        }),
      });
      (budget.releaseReservation as any).mockClear();
      const warn = failNextSpend();
      try {
        const model = await provider.embeddingModel('utility', 'org-123');
        const result = await model.doEmbed({ values: ['hello'] });
        expect(result.embeddings).toEqual([[0.1, 0.2]]);
        expect(budget.recordSpend).toHaveBeenCalledTimes(3);
        expect(budget.releaseReservation).not.toHaveBeenCalledWith('lease-1');
      } finally {
        warn.mockRestore();
        restoreSpendMock();
      }
    });

    it('keeps the lease when languageModel doGenerate spend recording fails', async () => {
      (budget.releaseReservation as any).mockClear();
      const warn = failNextSpend();
      try {
        const model: any = await provider.languageModel('utility', 'org-123');
        await model.doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] });
        expect(budget.recordSpend).toHaveBeenCalledTimes(3);
        expect(budget.releaseReservation).not.toHaveBeenCalledWith('lease-1');
      } finally {
        warn.mockRestore();
        restoreSpendMock();
      }
    });

    it('keeps the lease when langchain invoke spend recording fails', async () => {
      (budget.releaseReservation as any).mockClear();
      const warn = failNextSpend();
      try {
        const model: any = await provider.langchainModel('utility', 'org-123');
        await model.invoke([{ role: 'user', content: 'hi' }]);
        expect(budget.recordSpend).toHaveBeenCalledTimes(3);
        expect(budget.releaseReservation).not.toHaveBeenCalledWith('lease-1');
      } finally {
        warn.mockRestore();
        restoreSpendMock();
      }
    });

    it('keeps the lease when langchain stream spend recording fails on completion', async () => {
      (resolution.resolveAI as any).mockReturnValueOnce({
        identifier: 'openai',
        name: 'OpenAI',
        credentialFields: [{ key: 'apiKey', required: true }],
        createLangchainModel: vi.fn().mockReturnValue({
          stream: vi.fn().mockResolvedValue({
            async *[Symbol.asyncIterator]() {
              yield { content: 'done', usage_metadata: { input_tokens: 2, output_tokens: 3 } };
            },
          }),
        }),
      });
      (budget.releaseReservation as any).mockClear();
      const warn = failNextSpend();
      try {
        const model: any = await provider.langchainModel('utility', 'org-123');
        const stream = await model.stream([{ role: 'user', content: 'hi' }]);
        for await (const _chunk of stream) {
          // drain
        }
        expect(budget.recordSpend).toHaveBeenCalledTimes(3);
        expect(budget.releaseReservation).not.toHaveBeenCalledWith('lease-1');
      } finally {
        warn.mockRestore();
        restoreSpendMock();
      }
    });

    it('keeps the lease when generateTextWithModel spend recording fails', async () => {
      mockGetByIdentifier.mockResolvedValue({ credentials: { apiKey: 'sk-test' } });
      (budget.releaseReservation as any).mockClear();
      const warn = failNextSpend();
      try {
        const result = await provider.generateTextWithModel('org-123', 'openai', 'v1', 'gpt-4.1', {
          prompt: 'Hello',
        });
        expect(result).toBe('Generated response');
        expect(budget.recordSpend).toHaveBeenCalledTimes(3);
        expect(budget.releaseReservation).not.toHaveBeenCalledWith('lease-1');
      } finally {
        warn.mockRestore();
        restoreSpendMock();
      }
    });

    it('keeps the lease when generateObjectWithModel spend recording fails', async () => {
      mockGetByIdentifier.mockResolvedValue({ credentials: { apiKey: 'sk-test' } });
      (budget.releaseReservation as any).mockClear();
      const warn = failNextSpend();
      try {
        const result = await provider.generateObjectWithModel<any>(
          'org-123',
          'openai',
          'v1',
          'gpt-4.1',
          { prompt: 'Extract data' },
        );
        expect(result).toEqual({ title: 'test' });
        expect(budget.recordSpend).toHaveBeenCalledTimes(3);
        expect(budget.releaseReservation).not.toHaveBeenCalledWith('lease-1');
      } finally {
        warn.mockRestore();
        restoreSpendMock();
      }
    });
  });
});
