import { metadata as providerMetadata } from './metadata';
import {
  MediaProviderAdapter,
  MediaProviderCapabilities,
  MediaGenerationResult,
  MediaGenerateOptions,
  MediaCredentialOptions,
  MediaJobSubmission,
  MediaPollResult,
  MediaInputValue,
  resolveApiKey,
  resolveSourceUrl,
  SafeFetchPort,
  ProviderModule,
  mediaUpstreamError,
  mediaUpstreamFailure,
  isTransientStatus,
  mediaUpstreamFromPoll,
} from '@postmill-ai/provider-kernel';

// Wan (Tongyi Wanxiang) on Alibaba Cloud Model Studio. Clicking "API" on wan.video lands on
// modelstudio.alibabacloud.com — i.e. this is the Model Studio / DashScope API, with Wan as the
// model family. We point at the INTERNATIONAL DashScope host (the alibabacloud.com console maps to
// the Singapore region), and the org configures a dedicated Wan key at Settings → Media (own-key,
// not the Qwen credential — see UNIVERSAL_AI_CREDENTIAL, which Wan is intentionally NOT part of).
//
// Image (Wan2.2 / Wanx t2i) and video (Wan2.x t2v + i2v) are both async task APIs: POST with
// `X-DashScope-Async: enable` returns a `task_id`, then poll GET /tasks/{id}. There is no completion
// webhook → video relies on the media-jobs-poll cron (like Runway/Veo/Qwen); image keeps the
// synchronous contract (§11.2) via bounded internal polling.
const BASE = 'https://dashscope-intl.aliyuncs.com/api/v1';

// DashScope splits a request into `input` (prompt + source refs) and `parameters` (everything else).
// The studio descriptor is flat, so route these names into `input`; all other native params (size,
// resolution, duration, n, seed, prompt_extend, watermark…) ride into `parameters`.
const INPUT_KEYS = new Set(['negative_prompt', 'img_url', 'audio_url']);

// Image-to-video models derive the frame from `img_url`/`sourceUrl` and declare
// `resolution`, not `size`; only text-to-video accepts the orientation size.
const IMAGE_TO_VIDEO_MODEL = /(?:^|[-_/])i2v(?:$|[-_/])/i;
function isImageToVideoModel(
  model: string,
  input?: MediaGenerateOptions['input'],
  sourceUrl?: string,
): boolean {
  return IMAGE_TO_VIDEO_MODEL.test(model) || Boolean(input?.img_url || sourceUrl);
}

// 2.1 — a 429/5xx on a status poll is transient: THROW so the lifecycle retries the render
// rather than permanently failing a job whose generation may still be fine.

interface DashScopeTaskCreate {
  output?: { task_id?: string; task_status?: string };
}

interface DashScopeTaskStatus {
  output?: {
    task_status?: string;
    video_url?: string;
    results?: { url?: string }[];
    message?: string;
    code?: string;
  };
  message?: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class WanAdapter implements MediaProviderAdapter {
  constructor(private readonly _fetch: SafeFetchPort) {}
  readonly identifier = 'wan';
  readonly name = 'Wan';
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

  private _headers(options?: MediaCredentialOptions, async = false): Record<string, string> {
    const apiKey = resolveApiKey(options);
    if (!apiKey) throw new Error('Wan (Alibaba Model Studio) API key is required');
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    };
    // Mandatory on task creation; omitting it returns "does not support synchronous calls".
    if (async) headers['X-DashScope-Async'] = 'enable';
    return headers;
  }

  // Split the flat descriptor params into DashScope's { model, input, parameters } shape.
  private _body(model: string, prompt: string, raw: Record<string, MediaInputValue>) {
    const input: Record<string, MediaInputValue> = { prompt };
    const parameters: Record<string, MediaInputValue> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (value === undefined || value === '') continue;
      if (INPUT_KEYS.has(key)) input[key] = value;
      else parameters[key] = value;
    }
    return { model, input, parameters };
  }

  // Wan2.2 / Wanx text-to-image is task-based; bounded internal polling keeps the synchronous image
  // contract (§11.2) — near-real-time or fail.
  async generateImage(prompt: string, options?: MediaGenerateOptions): Promise<MediaGenerationResult> {
    const model = options?.model || 'wan2.2-t2i-flash';
    const res = await this._fetch(`${BASE}/services/aigc/text2image/image-synthesis`, {
      method: 'POST',
      headers: this._headers(options, true),
      body: JSON.stringify(this._body(model, prompt, options?.input || {})),
    });
    if (!res.ok) throw await mediaUpstreamError(this, res, 'image');
    const taskId = ((await res.json()) as DashScopeTaskCreate).output?.task_id;
    if (!taskId) throw new Error('Wan returned no task id');

    for (let attempt = 0; attempt < 40; attempt++) {
      await sleep(1500);
      const poll = await this.pollJob(taskId, options);
      if (poll.status === 'completed' && poll.artifactUrl) {
        return {
          multi: (poll.extraArtifactUrls?.length ?? 0) > 0,
          image: poll.artifactUrl,
          images: [poll.artifactUrl, ...(poll.extraArtifactUrls || [])],
          metadata: { provider: this.identifier, model },
        };
      }
      if (poll.status === 'failed') {
        throw mediaUpstreamFromPoll(this, poll.error || 'unknown error', 'image');
      }
    }
    throw new Error('Wan image generation timed out');
  }

  // Only text-to-video accepts an orientation; image-to-video is fixed by its
  // source frame (and declares `resolution`, not `size`).
  videoOrientationApplies(options: MediaGenerateOptions): boolean {
    const model = options?.model || 'wan2.2-t2v-plus';
    return !isImageToVideoModel(model, options?.input, options?.sourceUrl);
  }

  // Wan2.x text-to-video and image-to-video share one endpoint — the model id and the presence of
  // `input.img_url` (resolved server-side from the studio media picker) select the mode. No webhook →
  // completion comes from pollJob via the poll cron.
  async generateVideo(prompt: string, options?: MediaGenerateOptions): Promise<MediaJobSubmission> {
    // A request source arrives as `sourceUrl` on the defaults path; DashScope reads
    // the native `img_url` input. Without a saved i2v model, pick the i2v default so
    // a source-driven call is never submitted to a text-to-video model.
    const source = resolveSourceUrl(options, ['img_url']);
    const model = options?.model || (source ? 'wan2.2-i2v-plus' : 'wan2.2-t2v-plus');
    const input: Record<string, MediaInputValue> = source ? { ...options?.input, img_url: source } : { ...(options?.input || {}) };
    // DashScope takes explicit `size` dimensions. Keep a non-square stored size
    // that already matches the caller's orientation, swap width/height otherwise;
    // a missing, invalid, or square stored size falls back to the fixed oriented
    // frame. Image-to-video must keep the source frame.
    if (
      !isImageToVideoModel(model, input, options?.sourceUrl) &&
      (options?.aspectRatio === '9:16' || options?.aspectRatio === '16:9')
    ) {
      const vertical = options.aspectRatio === '9:16';
      const stored =
        typeof input.size === 'string'
          ? input.size.match(/^(\d+)\s*([*x])\s*(\d+)$/i)
          : null;
      const width = stored ? Number(stored[1]) : 0;
      const height = stored ? Number(stored[3]) : 0;
      if (width > 0 && height > 0 && width !== height) {
        const matches = vertical ? height > width : width > height;
        const separator = stored?.[2] || '*';
        input.size = matches
          ? `${width}${separator}${height}`
          : `${height}${separator}${width}`;
      } else {
        input.size = vertical ? '720*1280' : '1280*720';
      }
    }
    const res = await this._fetch(`${BASE}/services/aigc/video-generation/video-synthesis`, {
      method: 'POST',
      headers: this._headers(options, true),
      body: JSON.stringify(this._body(model, prompt, input)),
    });
    if (!res.ok) throw await mediaUpstreamError(this, res, 'video');
    const taskId = ((await res.json()) as DashScopeTaskCreate).output?.task_id;
    if (!taskId) throw new Error('Wan returned no task id');
    return { jobId: taskId };
  }

  async generateAudio(_prompt: string, _options?: MediaGenerateOptions): Promise<MediaJobSubmission> {
    throw new Error('Wan does not support audio generation');
  }

  async generateAvatar(_prompt: string, _options?: MediaGenerateOptions): Promise<MediaJobSubmission> {
    throw new Error('Wan does not support avatar generation');
  }

  async pollJob(jobId: string, options?: MediaCredentialOptions): Promise<MediaPollResult> {
    // Missing key is a config error → terminal failed (matches the openai adapter), not a thrown
    // error the lifecycle would retry to the 24h timeout.
    if (!resolveApiKey(options)) return { status: 'failed', error: 'Wan (Alibaba Model Studio) API key is required' };
    const res = await this._fetch(`${BASE}/tasks/${jobId}`, { headers: this._headers(options) });
    if (!res.ok) {
      const body = await res.text();
      if (isTransientStatus(res.status)) throw new Error(`Wan poll transient error ${res.status}: ${body.slice(0, 200)}`);
      return { status: 'failed', error: mediaUpstreamFailure(this, res.status, body) };
    }
    const data = (await res.json()) as DashScopeTaskStatus;
    const status = data.output?.task_status;

    if (status === 'SUCCEEDED') {
      // Video → output.video_url; image → output.results[].url (n>1 returns several).
      const videoUrl = data.output?.video_url;
      const images = (data.output?.results || [])
        .map((r) => r.url)
        .filter((u): u is string => !!u);
      const artifactUrl = videoUrl || images[0];
      if (!artifactUrl) return { status: 'failed', error: 'Wan task succeeded without output' };
      // Surface extra takes of the same batch via the generic extraArtifactUrls (Suno pattern)
      // so the lifecycle / sync fan-out lands each as its own File instead of dropping them.
      const extras = videoUrl ? [] : images.slice(1);
      return {
        status: 'completed',
        artifactUrl,
        ...(extras.length ? { extraArtifactUrls: extras } : {}),
        metadata: { provider: this.identifier },
      };
    }
    if (status === 'FAILED' || status === 'CANCELED' || status === 'UNKNOWN') {
      return { status: 'failed', error: mediaUpstreamFailure(this, undefined, data.output?.message || data.message || 'Wan task failed') };
    }
    return { status: 'pending' };
  }

  // Cheap auth check (no generation cost) via the OpenAI-compatible models list on the same Model
  // Studio key — the studio's generateImage fallback would otherwise bill a render.
  async testConnection(options?: MediaCredentialOptions): Promise<{ ok: boolean; message: string }> {
    const apiKey = resolveApiKey(options);
    if (!apiKey) return { ok: false, message: 'Wan (Alibaba Model Studio) API key is required' };
    try {
      const res = await this._fetch('https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models', {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      if (res.ok) return { ok: true, message: 'Connection successful' };
      return { ok: false, message: `Wan connection failed: ${await res.text()}` };
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    }
  }
}

const _meta = new WanAdapter(undefined as unknown as SafeFetchPort);

export const wanMediaModule: ProviderModule<any, any> = {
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
  create: (rt) => new WanAdapter(rt.fetch),
};
