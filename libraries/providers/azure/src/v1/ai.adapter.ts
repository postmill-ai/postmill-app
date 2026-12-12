import { createAzure } from '@ai-sdk/azure';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { LanguageModelV2, ImageModelV2, EmbeddingModelV2 } from '@ai-sdk/provider-v5';
import { metadata as providerMetadata } from './metadata';
import {
  type AiCapability as AIProviderAdapter,
  type AiCredentialField as CredentialField,
  type AiModelInfo as ModelInfo,
  type AiCapabilities as AICapabilities,
  type AiModelOptions as AIModelOptions,
  type ProviderModule,
  type SafeFetchPort,
} from '@postmill-ai/provider-kernel';

const AZURE_CAPABILITIES: AICapabilities = {
  text: true,
  image: true,
  vision: true,
  embeddings: true,
  speech: false,
  tools: true,
};

const AZURE_CREDENTIAL_FIELDS: CredentialField[] = [
  { key: 'apiKey', label: 'API Key', type: 'password', required: true, placeholder: '...' },
  { key: 'resourceName', label: 'Azure Resource Name', type: 'string', required: true, placeholder: 'my-openai-resource' },
  { key: 'apiVersion', label: 'API Version', type: 'string', required: false, placeholder: '2024-10-01-preview' },
];

// Only genuine image-generation deployments carry `image`/`kind: 'image'` — chat LLMs
// flagged image-capable would surface in media image dropdowns and fail at imageModel().
const AZURE_MODELS: ModelInfo[] = [
  { id: 'gpt-4o', label: 'GPT-4o', kind: 'text', capabilities: { ...AZURE_CAPABILITIES, image: false } },
  { id: 'gpt-4o-mini', label: 'GPT-4o Mini', kind: 'text', capabilities: { ...AZURE_CAPABILITIES, image: false } },
  { id: 'gpt-4.1', label: 'GPT-4.1', kind: 'text', capabilities: { ...AZURE_CAPABILITIES, image: false, embeddings: false } },
  { id: 'dall-e-3', label: 'DALL·E 3', kind: 'image', capabilities: { text: false, image: true, vision: false, embeddings: false, speech: false, tools: false } },
  { id: 'gpt-image-1', label: 'gpt-image-1', kind: 'image', capabilities: { text: false, image: true, vision: false, embeddings: false, speech: false, tools: false } },
  { id: 'text-embedding-3-small', label: 'Text Embedding 3 Small', kind: 'embedding', dimension: 1536, capabilities: { text: false, image: false, vision: false, embeddings: true, speech: false, tools: false } },
  { id: 'text-embedding-3-large', label: 'Text Embedding 3 Large', kind: 'embedding', dimension: 3072, capabilities: { text: false, image: false, vision: false, embeddings: true, speech: false, tools: false } },
];

export class AzureAdapter implements AIProviderAdapter {
  readonly identifier = 'azure';
  readonly name = 'Azure OpenAI';
  // Hub: hosts OpenAI (and other) models — a cloud aggregator, not a model maker.
  readonly type = 'hub' as const;
  readonly credentialFields = AZURE_CREDENTIAL_FIELDS;
  readonly capabilities = AZURE_CAPABILITIES;
  readonly privacy = {
    dataRetention: 'Data processed in your Azure subscription — governed by your Azure data policy',
    trainingOnData: false,
    description: 'Azure OpenAI Service — OpenAI models via Microsoft Azure',
  };

  // 0.4/5.15: SSRF-safe fetch, injected by the provider module's create/validate.
  private _safeFetch?: SafeFetchPort;

  setSafeFetch(fetch: SafeFetchPort): void {
    this._safeFetch = fetch;
  }

  private _buildProvider(creds: Record<string, string>) {
    return createAzure({
      apiKey: creds.apiKey,
      resourceName: creds.resourceName,
      apiVersion: creds.apiVersion || undefined,
    });
  }

  async listModels(_creds: Record<string, string>): Promise<ModelInfo[]> {
    return AZURE_MODELS;
  }

  async validateCredentials(creds: Record<string, string>): Promise<{ ok: boolean; error?: string }> {
    if (!creds.apiKey) return { ok: false, error: 'API key is required' };
    if (!creds.resourceName) return { ok: false, error: 'Azure resource name is required' };
    // The resource name becomes the request HOST — pin it to a DNS label so a
    // hostile value can't steer the fetch at an arbitrary URL.
    if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i.test(creds.resourceName)) {
      return { ok: false, error: 'Azure resource name is invalid' };
    }
    // 5.15: verify the key with the unmetered deployment-catalog read instead of
    // a `doGenerate` ping. Tokens are billed only on inference, so a valid key
    // restricted from any one hardcoded model still validates successfully.
    if (!this._safeFetch) return { ok: false, error: 'cannot validate' };
    const apiVersion = creds.apiVersion || '2024-10-21';
    try {
      const response = await this._safeFetch(
        `https://${creds.resourceName}.openai.azure.com/openai/models?api-version=${encodeURIComponent(apiVersion)}`,
        { headers: { 'api-key': creds.apiKey } },
      );
      if (response.ok) return { ok: true };
      if (response.status === 401 || response.status === 403) {
        return { ok: false, error: 'Invalid API key' };
      }
      return { ok: false, error: `Unexpected response: ${response.status}` };
    } catch (err: any) {
      return { ok: false, error: err.message || 'Unknown error' };
    }
  }

  createLanguageModel(creds: Record<string, string>, modelId: string, _opts?: AIModelOptions): LanguageModelV2 {
    return this._buildProvider(creds).languageModel(modelId);
  }

  createLangchainModel(_creds: Record<string, string>, _modelId: string, _opts?: AIModelOptions): BaseChatModel {
    throw new Error('Azure OpenAI LangChain integration is not installed. Use languageModel() instead.');
  }

  createImageModel(creds: Record<string, string>, modelId: string): ImageModelV2 | undefined {
    return this._buildProvider(creds).imageModel?.(modelId) as ImageModelV2 | undefined;
  }

  createEmbeddingModel(creds: Record<string, string>, modelId: string): EmbeddingModelV2<string> | undefined {
    return this._buildProvider(creds).textEmbeddingModel?.(modelId) as EmbeddingModelV2<string> | undefined;
  }
}

const adapter = new AzureAdapter();

export const azureAiModule: ProviderModule<any, any> = {
  metadata: providerMetadata,
  manifest: {
    domain: 'ai',
    providerId: adapter.identifier,
    version: 'v1',
    displayName: adapter.name,
    status: 'active',
    credentialFields: (adapter as any).credentialFields || [],
    capabilities: (adapter as any).capabilities,
  },
  create: (ctx) => {
    adapter.setSafeFetch(ctx.fetch);
    return adapter as any;
  },
  validateCredentials: async (ctx) => {
    adapter.setSafeFetch(ctx.fetch);
    return adapter.validateCredentials(ctx.credentials);
  },
};
