import { createAzure } from '@ai-sdk/azure';
import { AzureChatOpenAI } from '@langchain/openai';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { LanguageModelV2, ImageModelV2, EmbeddingModelV2 } from '@ai-sdk/provider-v5';
import { metadata as providerMetadata } from './metadata';
import {
  AZURE_RESOURCE_NAME_PATTERN,
  AZURE_RESOURCE_NAME_SOURCE,
} from './resource-name';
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
  {
    key: 'resourceName',
    label: 'Azure Resource Name',
    type: 'string',
    required: true,
    placeholder: 'my-openai-resource',
    // Enforced by OrgAiSettingsService before the credentials are persisted.
    pattern: AZURE_RESOURCE_NAME_SOURCE,
  },
  { key: 'apiVersion', label: 'API Version', type: 'string', required: false, placeholder: '2024-10-01-preview' },
  // Azure routes inference by DEPLOYMENT name, not by the underlying model id. Deployments
  // are tenant-defined, so a catalog entry such as `gpt-4o` is only the model identity —
  // these optional fields carry the actual deployment name for each model kind. When empty
  // we keep the historic behaviour of using the model id as the deployment name.
  { key: 'deploymentName', label: 'Chat Deployment Name', type: 'string', required: false, placeholder: 'production (defaults to model ID)' },
  { key: 'imageDeploymentName', label: 'Image Deployment Name', type: 'string', required: false, placeholder: 'dall-e-3 (defaults to model ID)' },
  { key: 'embeddingDeploymentName', label: 'Embedding Deployment Name', type: 'string', required: false, placeholder: 'text-embedding-3-small (defaults to model ID)' },
];

const AZURE_DEFAULT_API_VERSION = '2024-10-21';

// Deployment names are interpolated into a URL path by the LangChain client, so constrain
// them to Azure's deployment-name alphabet before they reach it.
const AZURE_DEPLOYMENT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const AZURE_DEPLOYMENT_KEYS = [
  'deploymentName',
  'imageDeploymentName',
  'embeddingDeploymentName',
] as const;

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

  // Every Azure call is tenant-bound: the resource name is user-controlled and becomes
  // the request host. Validation probes, AI-SDK inference, and the LangChain client all
  // go over the injected SSRF-safe fetch — never the global fetch.
  private _safeFetch?: SafeFetchPort;

  setSafeFetch(fetch: SafeFetchPort): void {
    this._safeFetch = fetch;
  }

  // The resource name becomes the request host. Reject anything that is not a DNS label
  // before it reaches the SDK or the LangChain client, including a hostile value already
  // persisted by an older release (the save-time check only protects new writes).
  private _assertResourceName(creds: Record<string, string>): string {
    if (!creds.resourceName) throw new Error('Azure resource name is required');
    if (!AZURE_RESOURCE_NAME_PATTERN.test(creds.resourceName)) {
      throw new Error('Azure resource name is invalid');
    }
    return creds.resourceName;
  }

  // A fetch-compatible wrapper around the SSRF-safe port. The Azure SDK and LangChain
  // both accept a fetch option, so passing this is what closes the SSRF hole while
  // preserving `SSRF_ALLOWED_PRIVATE_CIDRS` for self-hosted instances.
  private _sdkFetch(): typeof globalThis.fetch {
    const safeFetch = this._safeFetch;
    if (!safeFetch) throw new Error('Azure OpenAI requires the SSRF-safe fetch');
    return async (input, init) => {
      if (input instanceof Request) {
        const request = new Request(input, init);
        return safeFetch(request.url, {
          method: request.method,
          headers: request.headers,
          body: request.body ? await request.arrayBuffer() : undefined,
          signal: request.signal,
          redirect: request.redirect,
          timeoutMs: 300_000,
        }) as unknown as Response;
      }
      return safeFetch(String(input), {
        ...(init as Record<string, unknown>),
        timeoutMs: 300_000,
      }) as unknown as Response;
    };
  }

  private _buildProvider(creds: Record<string, string>) {
    return createAzure({
      apiKey: creds.apiKey,
      resourceName: this._assertResourceName(creds),
      apiVersion: creds.apiVersion || undefined,
      fetch: this._sdkFetch(),
    });
  }

  // The AI SDK's Azure model factories take a deployment name, which can differ from
  // the underlying model id. An explicit per-kind deployment wins; otherwise fall back
  // to the catalog id (the behaviour before deployment names were configurable).
  private _deploymentName(
    creds: Record<string, string>,
    key: (typeof AZURE_DEPLOYMENT_KEYS)[number],
    modelId: string,
  ): string {
    const configured = creds[key]?.trim();
    if (!configured) return modelId;
    // LangChain interpolates the deployment name into the URL path; reject path/query
    // metacharacters and over-long names before they reach the client.
    if (!AZURE_DEPLOYMENT_NAME_PATTERN.test(configured)) {
      throw new Error(`Azure ${key} is invalid`);
    }
    return configured;
  }

  async listModels(_creds: Record<string, string>): Promise<ModelInfo[]> {
    return AZURE_MODELS;
  }

  async validateCredentials(creds: Record<string, string>): Promise<{ ok: boolean; error?: string }> {
    if (!creds.apiKey) return { ok: false, error: 'API key is required' };
    if (!creds.resourceName) return { ok: false, error: 'Azure resource name is required' };
    if (!AZURE_RESOURCE_NAME_PATTERN.test(creds.resourceName)) {
      return { ok: false, error: 'Azure resource name is invalid' };
    }
    for (const key of AZURE_DEPLOYMENT_KEYS) {
      const configured = creds[key]?.trim();
      if (configured && !AZURE_DEPLOYMENT_NAME_PATTERN.test(configured)) {
        return { ok: false, error: `Azure ${key} is invalid` };
      }
    }
    if (!this._safeFetch) return { ok: false, error: 'cannot validate' };

    // Authenticated model-catalog read: it proves key/resource access without depending
    // on a deployment that may not exist (the old probe hardcoded `gpt-4o-mini`) and
    // without spending inference quota on every save.
    const apiVersion = creds.apiVersion || AZURE_DEFAULT_API_VERSION;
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
    return this._buildProvider(creds).languageModel(
      this._deploymentName(creds, 'deploymentName', modelId),
    );
  }

  createLangchainModel(creds: Record<string, string>, modelId: string, opts?: AIModelOptions): BaseChatModel {
    const resourceName = this._assertResourceName(creds);
    return new AzureChatOpenAI({
      azureOpenAIApiKey: creds.apiKey,
      azureOpenAIApiInstanceName: resourceName,
      azureOpenAIApiDeploymentName: this._deploymentName(creds, 'deploymentName', modelId),
      azureOpenAIBasePath: `https://${resourceName}.openai.azure.com/openai/deployments`,
      azureOpenAIApiVersion: creds.apiVersion || AZURE_DEFAULT_API_VERSION,
      model: modelId,
      temperature: opts?.temperature,
      topP: opts?.topP,
      maxTokens: opts?.maxTokens,
      // The OpenAI-compatible client LangChain wraps also accepts a custom fetch;
      // route it through safeFetch so the tenant host cannot be swapped at runtime.
      configuration: { fetch: this._sdkFetch() },
    });
  }

  createImageModel(creds: Record<string, string>, modelId: string): ImageModelV2 | undefined {
    return this._buildProvider(creds).imageModel?.(
      this._deploymentName(creds, 'imageDeploymentName', modelId),
    ) as ImageModelV2 | undefined;
  }

  createEmbeddingModel(creds: Record<string, string>, modelId: string): EmbeddingModelV2<string> | undefined {
    return this._buildProvider(creds).textEmbeddingModel?.(
      this._deploymentName(creds, 'embeddingDeploymentName', modelId),
    ) as EmbeddingModelV2<string> | undefined;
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
