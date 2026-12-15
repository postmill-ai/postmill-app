import { metadata as providerMetadata } from './metadata';
import {
  MediaProviderAdapter,
  MediaProviderCapabilities,
  MediaGenerationResult,
  MediaGenerateOptions,
  MediaCredentialOptions,
  MediaJobSubmission,
  MediaPollResult,
  resolveApiKey,
  redactError,
  isTransientStatus,
  SafeFetchPort,
  ProviderModule,
  mediaUpstreamError,
  mediaUpstreamFailure,
  mediaUpstreamFromPoll,
} from '@postmill-ai/provider-kernel';

const BASE = 'https://api.dev.runwayml.com/v1';
const API_VERSION = '2024-11-06';
const DEFAULT_VIDEO_DURATION = 5;

// Runway's image_to_video schema (version 2024-11-06) declares `duration` as an integer.
// The studio's Duration select submits the strings '5'/'10' and the public API's
// `durationSeconds` may be fractional, so normalize before building the body: round to
// the nearest second and fall back to the default when the value is absent or unusable.
function normalizeVideoDuration(value: unknown): number {
  if (value === undefined || value === null || value === '') return DEFAULT_VIDEO_DURATION;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_VIDEO_DURATION;
  const seconds = Math.round(parsed);
  return seconds > 0 ? seconds : DEFAULT_VIDEO_DURATION;
}

type RatioOrientation = 'wide' | 'tall' | 'square';

// gen3a_turbo predates Runway's 720p ratio family and only accepts these two
// values; sending it the newer default (1280:720) is rejected with a 400.
const GEN3A_TURBO_RATIOS = ['1280:768', '768:1280'];
const ORIENTATION_HINTS: Record<string, RatioOrientation> = {
  '16:9': 'wide',
  '9:16': 'tall',
  '1:1': 'square',
};
const NEWER_MODEL_RATIOS: Record<RatioOrientation, string> = {
  wide: '1280:720',
  tall: '720:1280',
  square: '960:960',
};

function ratioOrientation(ratio?: string): RatioOrientation | undefined {
  const match = ratio ? /^(\d+):(\d+)$/.exec(ratio.trim()) : null;
  if (!match) return undefined;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!width || !height) return undefined;
  if (width === height) return 'square';
  return width > height ? 'wide' : 'tall';
}

// Runway's image-to-video models do not share one ratio vocabulary. Pick the
// default per model and translate orientation hints (`aspect` from the public
// API, or the coarse `16:9`/`9:16` aspectRatio it sends) into a documented
// value. Coercing stale saved defaults (e.g. a gen3a_turbo default persisted as
// 1280:720) here keeps an invalid ratio from ever reaching the provider.
function resolveVideoRatio(
  model: string,
  options?: Pick<MediaGenerateOptions, 'aspect' | 'aspectRatio'>,
  inputRatio?: string,
): string {
  // A requested orientation (the public API's `16:9`/`9:16`, or KAN-1207's
  // `aspect`/`aspectRatio` pair) beats a stored org/studio ratio.
  const hinted = options?.aspectRatio ? ORIENTATION_HINTS[options.aspectRatio] : undefined;
  if (hinted) {
    if (model === 'gen3a_turbo') return hinted === 'tall' ? '768:1280' : '1280:768';
    return NEWER_MODEL_RATIOS[hinted];
  }
  const requested = inputRatio || options?.aspectRatio;
  if (model === 'gen3a_turbo') {
    if (requested && GEN3A_TURBO_RATIOS.includes(requested)) return requested;
    const orientation =
      (requested ? ORIENTATION_HINTS[requested] ?? ratioOrientation(requested) : undefined) ??
      options?.aspect;
    return orientation === 'tall' ? '768:1280' : '1280:768';
  }
  if (requested) {
    // An explicit provider ratio (e.g. 1584:672) is already valid for the newer
    // models and must pass through unchanged.
    const orientation = ORIENTATION_HINTS[requested];
    return orientation ? NEWER_MODEL_RATIOS[orientation] : requested;
  }
  return options?.aspect ? NEWER_MODEL_RATIOS[options.aspect] : NEWER_MODEL_RATIOS.wide;
}

interface RunwayTaskCreateResponse {
  id?: string;
}

interface RunwayTaskStatusResponse {
  status?: string;
  output?: string[];
  failure?: string;
  failureCode?: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class RunwayAdapter implements MediaProviderAdapter {
  constructor(private readonly _fetch: SafeFetchPort) {}
  readonly identifier = 'runway';
  readonly name = 'Runway';
  readonly capabilities: MediaProviderCapabilities = {
    image: true,
    video: true,
    audio: false,
    avatar: false,
    tts: false,
    stt: false,
    upscale: false,
    bgRemove: false,
    inpaint: false,
    outpaint: false,
  };

  private _headers(options?: MediaCredentialOptions): Record<string, string> {
    const apiKey = resolveApiKey(options);
    if (!apiKey) throw new Error('Runway API key is required');
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
      'X-Runway-Version': API_VERSION,
    };
  }

  // Runway image generation is task-based; bounded internal polling keeps the
  // synchronous image contract (§11.2) — near-real-time or fail.
  async generateImage(prompt: string, options?: MediaGenerateOptions): Promise<MediaGenerationResult> {
    const model = options?.model || 'gen4_image';
    const input = (options?.input || {}) as Record<string, unknown>;
    const res = await this._fetch(`${BASE}/text_to_image`, {
      method: 'POST',
      headers: this._headers(options),
      body: JSON.stringify({
        promptText: prompt,
        model,
        ratio: '1360:768',
        ...(options?.aspectRatio ? { ratio: options.aspectRatio } : {}),
        ...input,
      }),
    });
    if (!res.ok) throw await mediaUpstreamError(this, res, 'image');
    const { id } = (await res.json()) as RunwayTaskCreateResponse;
    if (!id) throw new Error('Runway returned no task id');

    for (let attempt = 0; attempt < 30; attempt++) {
      await sleep(2000);
      const poll = await this.pollJob(id, options);
      if (poll.status === 'completed' && poll.artifactUrl) {
        return {
          multi: false,
          image: poll.artifactUrl,
          images: [poll.artifactUrl],
          metadata: { provider: this.identifier, model },
        };
      }
      if (poll.status === 'failed') {
        throw mediaUpstreamFromPoll(this, poll.error || 'unknown error', 'image');
      }
    }
    throw new Error('Runway image generation timed out');
  }

  async generateVideo(prompt: string, options?: MediaGenerateOptions): Promise<MediaJobSubmission> {
    // Source image arrives as the native `promptImage` field in `options.input` (the
    // studio's media picker) or the legacy `options.sourceUrl`. Other native params
    // (ratio, seed) ride `options.input` straight into the body; `duration` is normalized
    // below because its studio select value is a string.
    const input = (options?.input || {}) as Record<string, unknown>;
    const {
      promptImage: inputImage,
      ratio: inputRatio,
      duration: inputDuration,
      ...rest
    } = input;
    const promptImage =
      (typeof inputImage === 'string' ? inputImage : undefined) || options?.sourceUrl;
    if (!promptImage) {
      throw new Error('Runway video generation requires a source image');
    }
    const duration = normalizeVideoDuration(inputDuration ?? options?.durationSeconds);
    const model = options?.model || 'gen4_turbo';
    const res = await this._fetch(`${BASE}/image_to_video`, {
      method: 'POST',
      headers: this._headers(options),
      body: JSON.stringify({
        promptImage,
        promptText: prompt,
        model,
        duration,
        ratio: resolveVideoRatio(
          model,
          options,
          typeof inputRatio === 'string' ? inputRatio : undefined,
        ),
        ...rest,
      }),
    });
    if (!res.ok) throw await mediaUpstreamError(this, res, 'video');
    const { id } = (await res.json()) as RunwayTaskCreateResponse;
    if (!id) throw new Error('Runway returned no task id');
    return { jobId: id };
  }

  async generateAudio(_prompt: string, _options?: MediaGenerateOptions): Promise<MediaJobSubmission> {
    throw new Error('Runway does not support audio generation');
  }

  async generateAvatar(_prompt: string, _options?: MediaGenerateOptions): Promise<MediaJobSubmission> {
    throw new Error('Runway does not support avatar generation');
  }

  async pollJob(jobId: string, options?: MediaCredentialOptions): Promise<MediaPollResult> {
    if (!resolveApiKey(options)) return { status: 'failed', error: 'Runway API key is required' };

    const res = await this._fetch(`${BASE}/tasks/${jobId}`, {
      headers: this._headers(options),
    });
    if (!res.ok) {
      const body = await res.text();
      // 3.4 — a 429/5xx poll is transient: THROW so the lifecycle retries rather than
      // permanently failing a still-rendering task.
      if (isTransientStatus(res.status)) {
        throw new Error(`Runway poll transient error ${res.status}: ${redactError(body, 200)}`);
      }
      return { status: 'failed', error: mediaUpstreamFailure(this, res.status, body) };
    }
    const data = (await res.json()) as RunwayTaskStatusResponse;

    if (data.status === 'SUCCEEDED') {
      const artifactUrl = data.output?.[0];
      if (!artifactUrl) return { status: 'failed', error: 'Runway task succeeded without output' };
      return { status: 'completed', artifactUrl, metadata: { provider: this.identifier } };
    }
    if (data.status === 'FAILED' || data.status === 'CANCELLED') {
      return { status: 'failed', error: mediaUpstreamFailure(this, undefined, data.failure || data.failureCode || 'Runway task failed') };
    }
    return { status: 'pending' };
  }

  // Free auth check: GET /v1/organization returns the org's tier/credit balance (an
  // unmetered account read) — the settings Test button must not fall back to a billed task.
  async testConnection(options?: MediaCredentialOptions): Promise<{ ok: boolean; message: string }> {
    const apiKey = resolveApiKey(options);
    if (!apiKey) return { ok: false, message: 'Runway API key is required' };
    const res = await this._fetch(`${BASE}/organization`, {
      headers: { Authorization: `Bearer ${apiKey}`, 'X-Runway-Version': API_VERSION },
    });
    if (res.ok) return { ok: true, message: 'Connection successful' };
    if (res.status === 401 || res.status === 403) return { ok: false, message: 'Invalid API key' };
    throw new Error(`Runway connection test failed (${res.status}): ${redactError(await res.text(), 200)}`);
  }
}

const _meta = new RunwayAdapter(undefined as unknown as SafeFetchPort);

export const runwayMediaModule: ProviderModule<any, any> = {
  metadata: providerMetadata,
  manifest: {
    domain: 'media',
    providerId: _meta.identifier,
    version: 'v1',
    displayName: _meta.name,
    status: 'active',
    credentialFields: (_meta as any).credentialFields || [],
    capabilities: (_meta as any).capabilities,
  },
  create: (rt) => new RunwayAdapter(rt.fetch),
};
