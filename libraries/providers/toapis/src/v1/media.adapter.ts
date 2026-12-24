import { metadata as providerMetadata } from './metadata';
import {
  BearerTokenMediaAdapter,
  MediaProviderCapabilities,
  MediaGenerationResult,
  MediaGenerateOptions,
  MediaCredentialOptions,
  MediaJobSubmission,
  MediaPollResult,
  MediaOperation,
  MediaModelOption,
  resolveApiKey,
  resolveSourceUrl,
  validateModelId,
  isTransientStatus,
  SafeFetchPort,
  ProviderModule,
  mediaUpstreamError,
  mediaUpstreamFailure,
  mediaUpstreamFromPoll,
} from '@postmill-ai/provider-kernel';

// ToAPIs — hub for many third-party image and video models behind one Bearer key.
// Image and video generation are both asynchronous: POST returns a task id, then
// GET the matching generations/{task_id} endpoint until completed or failed.
// Image keeps the synchronous MediaCapability contract via bounded internal
// polling; video returns `{ jobId }` and completes through pollJob.
const BASE = 'https://api.toapis.com';
const DEFAULT_IMAGE_MODEL = 'gpt-image-2';
const DEFAULT_VIDEO_MODEL = 'seedance-2';
const IMAGE_POLL_ATTEMPTS = 90;
const IMAGE_POLL_INTERVAL_MS = 2000;
const TASK_ID_RE = /^[A-Za-z0-9._-]+$/;
const PENDING_STATUSES = new Set(['queued', 'in_progress', 'pending', 'processing']);
const FAILED_STATUSES = new Set(['failed', 'error', 'cancelled', 'canceled']);

type TaskKind = 'image' | 'video';

interface ToApisTaskCreate {
  id?: string;
  task_id?: string;
  status?: string;
}

interface ToApisTaskStatus {
  id?: string;
  status?: string;
  url?: string;
  error?: { message?: string; code?: string | number } | string;
  result?: {
    url?: string;
    data?: Array<{ url?: string } | string> | { url?: string };
  };
}

interface ToApisModelsResponse {
  data?: Array<{ id?: string }>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function encodeJobId(kind: TaskKind, taskId: string): string {
  return `${kind}:${taskId}`;
}

function decodeJobId(jobId: string): { kind: TaskKind; taskId: string } | undefined {
  const prefixed = /^(image|video):(.+)$/.exec(jobId);
  if (prefixed && TASK_ID_RE.test(prefixed[2])) {
    return { kind: prefixed[1] as TaskKind, taskId: prefixed[2] };
  }
  // Unprefixed ids are treated as video tasks so a stored lifecycle id still polls.
  if (TASK_ID_RE.test(jobId)) return { kind: 'video', taskId: jobId };
  return undefined;
}

function taskIdFromCreate(body: ToApisTaskCreate): string | undefined {
  const id = body.id || body.task_id;
  return typeof id === 'string' && TASK_ID_RE.test(id) ? id : undefined;
}

function artifactUrls(body: ToApisTaskStatus): string[] {
  const urls: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === 'string' && value.trim()) urls.push(value);
  };
  const data = body.result?.data;
  if (Array.isArray(data)) {
    for (const item of data) {
      if (typeof item === 'string') push(item);
      else push(item?.url);
    }
  } else if (data && typeof data === 'object') {
    push(data.url);
  }
  push(body.result?.url);
  push(body.url);
  return [...new Set(urls)];
}

function errorMessage(body: ToApisTaskStatus, fallback: string): string {
  if (typeof body.error === 'string' && body.error.trim()) return body.error;
  if (body.error && typeof body.error === 'object' && typeof body.error.message === 'string') {
    return body.error.message;
  }
  return fallback;
}

function isSeedanceModel(model: string): boolean {
  return /(?:^|[-_/])seedance(?:$|[-_/])/i.test(model);
}

// ToAPIs image models take an aspect-ratio token in `size` (`1:1`, `16:9`, …).
// Postmill's defaults path may pass a pixel size such as `1024x1536`; map that
// onto the nearest supported ratio instead of forwarding a value the API rejects.
const IMAGE_RATIO_TOKENS = new Set([
  '1:1',
  '3:2',
  '2:3',
  '4:3',
  '3:4',
  '5:4',
  '4:5',
  '16:9',
  '9:16',
  '2:1',
  '1:2',
  '21:9',
  '9:21',
  'auto',
  'match_input_image',
]);

const IMAGE_RATIO_CANDIDATES: Array<[string, number]> = [
  ['1:1', 1],
  ['16:9', 16 / 9],
  ['9:16', 9 / 16],
  ['4:3', 4 / 3],
  ['3:4', 3 / 4],
  ['3:2', 3 / 2],
  ['2:3', 2 / 3],
  ['5:4', 5 / 4],
  ['4:5', 4 / 5],
  ['2:1', 2],
  ['1:2', 0.5],
  ['21:9', 21 / 9],
  ['9:21', 9 / 21],
];

function toApisImageSize(value?: string): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (IMAGE_RATIO_TOKENS.has(trimmed)) return trimmed;
  const pixels = /^(\d+)\s*[x×]\s*(\d+)$/i.exec(trimmed);
  if (!pixels) return undefined;
  const width = Number(pixels[1]);
  const height = Number(pixels[2]);
  if (!width || !height) return undefined;
  const ratio = width / height;
  let best = IMAGE_RATIO_CANDIDATES[0];
  let bestDelta = Math.abs(ratio - best[1]);
  for (const candidate of IMAGE_RATIO_CANDIDATES) {
    const delta = Math.abs(ratio - candidate[1]);
    if (delta < bestDelta) {
      best = candidate;
      bestDelta = delta;
    }
  }
  return best[0];
}

function aspectHintSize(options?: MediaGenerateOptions): string | undefined {
  if (options?.aspectRatio && IMAGE_RATIO_TOKENS.has(options.aspectRatio)) return options.aspectRatio;
  if (options?.aspect === 'square') return '1:1';
  if (options?.aspect === 'wide') return '16:9';
  if (options?.aspect === 'tall') return '9:16';
  return undefined;
}

export class ToApisMediaAdapter extends BearerTokenMediaAdapter {
  readonly identifier = 'toapis';
  readonly name = 'ToAPIs';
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

  private _imageBody(prompt: string, options?: MediaGenerateOptions): Record<string, unknown> {
    const model = validateModelId(options?.model || DEFAULT_IMAGE_MODEL);
    const input = this._clean(options?.input);
    const source = resolveSourceUrl(options, ['reference_image', 'image_url']);
    const body: Record<string, unknown> = { model, prompt, n: options?.n || 1 };
    for (const [key, value] of Object.entries(input)) {
      if (key === 'reference_image' || key === 'image_url' || key === 'prompt' || key === 'model') continue;
      body[key] = value;
    }
    if (source) {
      // Image-to-image contract: route the source into ToAPIs' native reference field.
      body.reference_images = [source];
    } else if (typeof input.reference_image === 'string' && input.reference_image) {
      body.reference_images = [input.reference_image];
    }
    const mappedInputSize = typeof body.size === 'string' ? toApisImageSize(body.size) : undefined;
    if (mappedInputSize) body.size = mappedInputSize;
    else if (body.size !== undefined) delete body.size;
    if (body.size === undefined) {
      const mappedOptionSize = toApisImageSize(options?.size) || aspectHintSize(options);
      if (mappedOptionSize) body.size = mappedOptionSize;
    }
    return body;
  }

  private _videoBody(prompt: string, options?: MediaGenerateOptions): Record<string, unknown> {
    const source = resolveSourceUrl(options, ['image_url', 'first_frame']);
    const model = validateModelId(options?.model || DEFAULT_VIDEO_MODEL);
    const input = this._clean(options?.input);
    const body: Record<string, unknown> = { model, prompt };
    for (const [key, value] of Object.entries(input)) {
      if (key === 'image_url' || key === 'first_frame' || key === 'prompt' || key === 'model') continue;
      body[key] = value;
    }
    if (options?.durationSeconds && body.duration === undefined) {
      body.duration = options.durationSeconds;
    }
    // Public orientation wins over a stored studio default on text-to-video.
    if (
      !source &&
      (options?.aspectRatio === '9:16' || options?.aspectRatio === '16:9')
    ) {
      body.aspect_ratio = options.aspectRatio;
    }
    if (source) {
      if (isSeedanceModel(model)) {
        body.image_with_roles = [{ url: source, role: 'first_frame' }];
      } else {
        body.image_urls = [source];
      }
    }
    return body;
  }

  async generateImage(prompt: string, options?: MediaGenerateOptions): Promise<MediaGenerationResult> {
    const body = this._imageBody(prompt, options);
    const res = await this._fetch(`${BASE}/v1/images/generations`, {
      method: 'POST',
      headers: this._headers(options),
      body: JSON.stringify(body),
    });
    if (!res.ok) throw await mediaUpstreamError(this, res, 'image');
    const created = (await res.json()) as ToApisTaskCreate;
    const taskId = taskIdFromCreate(created);
    if (!taskId) throw new Error('ToAPIs returned no image task id');

    const jobId = encodeJobId('image', taskId);
    for (let attempt = 0; attempt < IMAGE_POLL_ATTEMPTS; attempt++) {
      if (attempt > 0) await sleep(IMAGE_POLL_INTERVAL_MS);
      const poll = await this.pollJob(jobId, options);
      if (poll.status === 'completed' && poll.artifactUrl) {
        const images = poll.extraArtifactUrls?.length
          ? [poll.artifactUrl, ...poll.extraArtifactUrls]
          : [poll.artifactUrl];
        return {
          multi: images.length > 1,
          image: images[0],
          images,
          metadata: { provider: this.identifier, model: String(body.model) },
        };
      }
      if (poll.status === 'failed') {
        throw mediaUpstreamFromPoll(this, poll.error || 'unknown error', 'image');
      }
    }
    throw new Error('ToAPIs image generation timed out');
  }

  videoOrientationApplies(options: MediaGenerateOptions): boolean {
    return !resolveSourceUrl(options, ['image_url', 'first_frame']);
  }

  async generateVideo(prompt: string, options?: MediaGenerateOptions): Promise<MediaJobSubmission> {
    const body = this._videoBody(prompt, options);
    const res = await this._fetch(`${BASE}/v1/videos/generations`, {
      method: 'POST',
      headers: this._headers(options),
      body: JSON.stringify(body),
    });
    if (!res.ok) throw await mediaUpstreamError(this, res, 'video');
    const created = (await res.json()) as ToApisTaskCreate;
    const taskId = taskIdFromCreate(created);
    if (!taskId) throw new Error('ToAPIs returned no video task id');
    return { jobId: encodeJobId('video', taskId) };
  }

  async generateAudio(_prompt: string, _options?: MediaGenerateOptions): Promise<MediaJobSubmission> {
    throw new Error('ToAPIs does not support audio generation');
  }

  async generateAvatar(_prompt: string, _options?: MediaGenerateOptions): Promise<MediaJobSubmission> {
    throw new Error('ToAPIs does not support avatar generation');
  }

  async pollJob(jobId: string, options?: MediaCredentialOptions): Promise<MediaPollResult> {
    if (!resolveApiKey(options)) return { status: 'failed', error: 'ToAPIs API key is required' };
    const decoded = decodeJobId(jobId);
    if (!decoded) return { status: 'failed', error: 'ToAPIs job id is invalid' };

    const path =
      decoded.kind === 'image'
        ? `/v1/images/generations/${decoded.taskId}`
        : `/v1/videos/generations/${decoded.taskId}`;
    const res = await this._fetch(`${BASE}${path}`, { headers: this._headers(options) });
    if (!res.ok) {
      const body = await res.text();
      if (isTransientStatus(res.status)) {
        throw new Error(`ToAPIs poll transient error ${res.status}: ${body.slice(0, 200)}`);
      }
      return { status: 'failed', error: mediaUpstreamFailure(this, res.status, body) };
    }

    const data = (await res.json()) as ToApisTaskStatus;
    const status = (data.status || '').toLowerCase();
    if (status === 'completed') {
      const urls = artifactUrls(data);
      if (!urls.length) return { status: 'failed', error: 'ToAPIs task completed without an artifact URL' };
      return {
        status: 'completed',
        artifactUrl: urls[0],
        extraArtifactUrls: urls.length > 1 ? urls.slice(1) : undefined,
        metadata: { provider: this.identifier },
      };
    }
    if (FAILED_STATUSES.has(status)) {
      return {
        status: 'failed',
        error: mediaUpstreamFailure(this, undefined, errorMessage(data, 'ToAPIs task failed')),
      };
    }
    if (!status || PENDING_STATUSES.has(status)) return { status: 'pending' };
    return { status: 'pending' };
  }

  async listModels(operation: MediaOperation, options?: MediaCredentialOptions): Promise<MediaModelOption[]> {
    if (operation !== 'image' && operation !== 'video') return [];
    if (!resolveApiKey(options)) return [];
    const res = await this._fetch(`${BASE}/v1/models?type=${operation}`, {
      headers: this._headers(options),
    });
    if (!res.ok) return [];
    const body = (await res.json()) as ToApisModelsResponse;
    return (body.data || [])
      .filter((model) => typeof model.id === 'string' && model.id.length > 0)
      .map((model) => ({ id: model.id as string, label: model.id as string }));
  }

  async testConnection(options?: MediaCredentialOptions): Promise<{ ok: boolean; message: string }> {
    const apiKey = resolveApiKey(options);
    if (!apiKey) return { ok: false, message: 'ToAPIs API key is required' };
    try {
      const res = await this._fetch(`${BASE}/v1/models?type=image`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      if (res.ok) return { ok: true, message: 'Connection successful' };
      if (res.status === 401 || res.status === 403) return { ok: false, message: 'Invalid API key' };
      return { ok: false, message: `ToAPIs connection failed: ${await res.text()}` };
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    }
  }
}

const _meta = new ToApisMediaAdapter(undefined as unknown as SafeFetchPort);

export const toapisMediaModule: ProviderModule<any, any> = {
  metadata: providerMetadata,
  manifest: {
    domain: 'media',
    providerId: _meta.identifier,
    version: 'v1',
    displayName: _meta.name,
    status: 'active',
    credentialFields: (_meta as any).credentialFields || [],
    capabilities: (_meta as any).capabilities,
    docsUrl: 'https://docs.toapis.com',
    keysUrl: 'https://toapis.com',
  },
  create: (rt) => new ToApisMediaAdapter(rt.fetch),
};
