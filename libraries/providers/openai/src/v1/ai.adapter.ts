import { createOpenAI } from '@ai-sdk/openai';
import { ChatOpenAI } from '@langchain/openai';

import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { LanguageModelV2, ImageModelV2, EmbeddingModelV2, SpeechModelV2 } from '@ai-sdk/provider-v5';
import { metadata as providerMetadata } from './metadata';
import { openaiAiManifest } from './manifest';
import {
  fetchOpenAIStyleModels,
  isBlockedUrlError,
  mergeLiveModels,
  transportErrorMessage,
  type AiCapability as AIProviderAdapter,
  type AiCredentialField as CredentialField,
  type AiModelInfo as ModelInfo,
  type AiCapabilities as AICapabilities,
  type AiModelOptions as AIModelOptions,
  type ProviderModule,
  type SafeFetchPort,
} from '@postmill-ai/provider-kernel';

const OPENAI_BASE_URL = 'https://api.openai.com/v1';

// GPT-6 tool calling with reasoning requires Responses. Keep the legacy API
// for earlier models and OpenAI-compatible deployments using those model IDs.
const usesResponses = (modelId: string) => /^gpt-6(?:[.-]|$)/.test(modelId);

const OPENAI_CAPABILITIES: AICapabilities = {
  text: true,
  image: true,
  vision: true,
  embeddings: true,
  speech: true,
  tools: true,
};

const OPENAI_CREDENTIAL_FIELDS: CredentialField[] = [
  {
    key: 'apiKey',
    label: 'API Key',
    type: 'password',
    required: true,
    placeholder: 'sk-...',
  },
  {
    key: 'baseURL',
    label: 'Base URL',
    type: 'string',
    required: false,
    placeholder: 'https://api.openai.com/v1',
  },
  {
    key: 'organization',
    label: 'Organization ID',
    type: 'string',
    required: false,
    placeholder: 'org-...',
  },
];

const OPENAI_MODELS: ModelInfo[] = [
  { id: 'gpt-4.1', label: 'GPT-4.1', kind: 'text', capabilities: { ...OPENAI_CAPABILITIES, text: true, image: false, embeddings: false, speech: false } },
  { id: 'gpt-4o', label: 'GPT-4o', kind: 'text', capabilities: { ...OPENAI_CAPABILITIES, image: true } },
  { id: 'gpt-4o-mini', label: 'GPT-4o Mini', kind: 'text', capabilities: { ...OPENAI_CAPABILITIES, image: true } },
  { id: 'gpt-5.2', label: 'GPT-5.2', kind: 'text', capabilities: { ...OPENAI_CAPABILITIES, image: true } },
  { id: 'o3', label: 'o3', kind: 'text', capabilities: { text: true, image: false, vision: true, embeddings: false, speech: false, tools: true }, reasoning: true },
  { id: 'chatgpt-image-latest', label: 'ChatGPT Image (DALL·E)', kind: 'image', capabilities: { text: false, image: true, vision: false, embeddings: false, speech: false, tools: false } },
  { id: 'dall-e-3', label: 'DALL·E 3', kind: 'image', capabilities: { text: false, image: true, vision: false, embeddings: false, speech: false, tools: false } },
  { id: 'dall-e-2', label: 'DALL·E 2', kind: 'image', capabilities: { text: false, image: true, vision: false, embeddings: false, speech: false, tools: false } },
  { id: 'text-embedding-3-small', label: 'Text Embedding 3 Small', kind: 'embedding', dimension: 1536, capabilities: { text: false, image: false, vision: false, embeddings: true, speech: false, tools: false } },
  { id: 'text-embedding-3-large', label: 'Text Embedding 3 Large', kind: 'embedding', dimension: 3072, capabilities: { text: false, image: false, vision: false, embeddings: true, speech: false, tools: false } },
  { id: 'text-embedding-ada-002', label: 'Text Embedding Ada 002', kind: 'embedding', dimension: 1536, capabilities: { text: false, image: false, vision: false, embeddings: true, speech: false, tools: false } },
  { id: 'tts-1', label: 'TTS-1', kind: 'text', capabilities: { text: false, image: false, vision: false, embeddings: false, speech: true, tools: false } },
  { id: 'tts-1-hd', label: 'TTS-1 HD', kind: 'text', capabilities: { text: false, image: false, vision: false, embeddings: false, speech: true, tools: false } },
  // Whisper is an audio-transcription model (see OpenaiMediaAdapter.speechToText);
  // it is not a chat/text-generation model and must never enter the text defaults catalogs.
  { id: 'whisper-1', label: 'Whisper-1', kind: 'text', capabilities: { text: false, image: false, vision: false, embeddings: false, speech: true, tools: false } },
  ...[
    { id: 'gpt-4.1-mini', label: 'GPT-4.1 Mini' },
    { id: 'gpt-6-luna', label: 'GPT-6 Luna' },
    { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
  ].map(({ id, label }) => ({
    id, label, kind: 'text' as const, reasoning: usesResponses(id),
    capabilities: { ...OPENAI_CAPABILITIES, image: false, embeddings: false, speech: false },
  })),
];

/**
 * Curated non-chat entries (speech/image/embedding) must never be dispatched to
 * the chat-completions or responses endpoints. Live-only ids are not in the
 * static catalog and pass through unchanged.
 */
const isChatTextModel = (modelId: string): boolean => {
  const model = OPENAI_MODELS.find((entry) => entry.id === modelId);
  return !model || model.capabilities.text === true;
};

const assertChatTextModel = (modelId: string): void => {
  if (!isChatTextModel(modelId)) {
    throw new Error(
      `OpenAI model "${modelId}" is not a text-generation model. ` +
        'Choose a chat model in Settings → AI.',
    );
  }
};

export class OpenAIAdapter implements AIProviderAdapter {
  readonly identifier = 'openai';
  readonly name = 'OpenAI';
  readonly type = 'direct' as const;
  readonly credentialFields = OPENAI_CREDENTIAL_FIELDS;
  readonly capabilities = OPENAI_CAPABILITIES;
  readonly privacy = {
    dataRetention: 'API data may be retained for up to 30 days per OpenAI policy',
    trainingOnData: false,
    zeroRetention: true,
    description: 'OpenAI API — data not used for training by default',
  };

  // 0.4: SSRF-safe fetch, injected by the provider module's create(ctx). baseURL
  // is a free-text credential; without the safe fetch we must not validate it.
  private _safeFetch?: SafeFetchPort;

  /** Inject the SSRF-safe fetch (called from the provider module's create/validate). */
  setSafeFetch(fetch: SafeFetchPort): void {
    this._safeFetch = fetch;
  }

  private _sdkFetch(baseURL?: string): typeof globalThis.fetch | undefined {
    if (!baseURL || baseURL.replace(/\/+$/, '') === OPENAI_BASE_URL) return undefined;
    const safeFetch = this._safeFetch;
    if (!safeFetch) throw new Error('OpenAI custom base URL requires safe fetch');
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
        });
      }
      return safeFetch(input, { ...init, timeoutMs: 300_000 });
    };
  }

  private _buildProvider(creds: Record<string, string>) {
    return createOpenAI({
      fetch: this._sdkFetch(creds.baseURL),
      apiKey: creds.apiKey,
      baseURL: creds.baseURL || undefined,
      organization: creds.organization || undefined,
    });
  }

  async listModels(creds: Record<string, string>): Promise<ModelInfo[]> {
    const live = await fetchOpenAIStyleModels(
      this._safeFetch,
      creds.baseURL || OPENAI_BASE_URL,
      creds.apiKey,
    );
    return mergeLiveModels(live, OPENAI_MODELS, this.capabilities);
  }

  async validateCredentials(creds: Record<string, string>): Promise<{ ok: boolean; error?: string }> {
    if (!creds.apiKey) {
      return { ok: false, error: 'API key is required' };
    }
    // 0.4: only over the SSRF-safe fetch — never the global fetch on a tenant baseURL.
    if (!this._safeFetch) return { ok: false, error: 'cannot validate' };
    const baseURL = (creds.baseURL || OPENAI_BASE_URL).replace(/\/+$/, '');
    // 5.15: cheap authenticated GET /models — no paid-generation fallback.
    // 0.4: safeFetch throws on an SSRF/private URL; let that propagate so the
    // caller keeps its deliberate client-error handling. Every other failure
    // (DNS, connection reset, TLS, timeout) is an ordinary transport problem:
    // return a failed-connection result instead of letting the plain Error
    // escape as an unhandled HTTP 500.
    let response: Response;
    try {
      response = await this._safeFetch(`${baseURL}/models`, {
        headers: { Authorization: `Bearer ${creds.apiKey}` },
      });
    } catch (err) {
      if (isBlockedUrlError(err)) throw err;
      return { ok: false, error: transportErrorMessage(err) };
    }
    if (response.ok) return { ok: true };
    if (response.status === 401 || response.status === 403) {
      return { ok: false, error: 'Invalid API key' };
    }
    return { ok: false, error: `Unexpected response: ${response.status}` };
  }

  createLanguageModel(
    creds: Record<string, string>,
    modelId: string,
    _opts?: AIModelOptions,
  ): LanguageModelV2 {
    assertChatTextModel(modelId);
    const provider = this._buildProvider(creds);
    // Both SDK implementations accept LanguageModelV2 prompts and translate text,
    // reasoning, tool calls/results and streaming into the endpoint's wire format.
    if (!usesResponses(modelId)) return provider.chat(modelId);
    const model = provider.responses(modelId);
    // Keep persisted threads independent of OpenAI's response retention. Callers
    // can opt into storage; otherwise replay reasoning and content inline.
    return new Proxy(model, {
      get(target, prop) {
        if (prop === 'doGenerate' || prop === 'doStream') return (options: any) => {
          if (options.providerOptions?.openai?.store !== undefined) return target[prop](options);
          return target[prop]({
            ...options,
            providerOptions: {
              ...options.providerOptions,
              openai: { ...options.providerOptions?.openai, store: false },
            },
          });
        };
        return Reflect.get(target, prop);
      },
    });
  }

  createLangchainModel(
    creds: Record<string, string>,
    modelId: string,
    opts?: AIModelOptions,
  ): BaseChatModel {
    assertChatTextModel(modelId);
    const responses = usesResponses(modelId);
    return new ChatOpenAI({
      useResponsesApi: responses,
      zdrEnabled: responses,
      apiKey: creds.apiKey,
      configuration: {
        fetch: this._sdkFetch(creds.baseURL),
        baseURL: creds.baseURL || undefined,
        organization: creds.organization || undefined,
      },
      model: modelId,
      temperature: responses ? undefined : opts?.temperature,
      topP: responses ? undefined : opts?.topP,
      maxTokens: opts?.maxTokens,
    });
  }

  createImageModel(
    creds: Record<string, string>,
    modelId: string,
  ): ImageModelV2 | undefined {
    const provider = this._buildProvider(creds);
    return provider.imageModel?.(modelId);
  }

  createEmbeddingModel(
    creds: Record<string, string>,
    modelId: string,
  ): EmbeddingModelV2<string> | undefined {
    const provider = this._buildProvider(creds);
    return provider.textEmbeddingModel?.(modelId);
  }

  createSpeechModel(
    creds: Record<string, string>,
    modelId: string,
  ): SpeechModelV2 | undefined {
    const provider = this._buildProvider(creds);
    return provider.speechModel?.(modelId);
  }
}

const adapter = new OpenAIAdapter();

export const openaiAiModule: ProviderModule<any, any> = {
  metadata: providerMetadata,
  manifest: openaiAiManifest,
  create: (ctx) => {
    adapter.setSafeFetch(ctx.fetch);
    return adapter as any;
  },
  validateCredentials: async (ctx) => {
    adapter.setSafeFetch(ctx.fetch);
    return adapter.validateCredentials(ctx.credentials);
  },
};
