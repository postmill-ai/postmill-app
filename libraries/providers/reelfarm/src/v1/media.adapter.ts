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
  redactError,
  isTransientStatus,
  SafeFetchPort,
  ProviderModule,
  mediaUpstreamError,
  mediaUpstreamFailure,
} from '@postmill-ai/provider-kernel';

// Reel.Farm official developer API (https://reel.farm/api-docs) — own-key Bearer provider
// configured at Settings → Media. Video-only: a natural-language prompt renders an AI TikTok
// slideshow video. Generation is async:
//   POST /slideshows/generate            → { slideshow_id, status }
//   GET  /slideshows/{id}/status         → { status, video_id?, video_status? }   (no mp4 URL here)
//   GET  /videos/{video_id}              → the rendered video object
// There is no completion webhook → it relies on the media-jobs-poll cron (like Runway/LTX). The
// status endpoint does NOT carry the artifact, so pollJob fetches /videos/{video_id} once a video
// export exists. Confirmed live: slideshow exports carry `slideshow_images` (slide JPGs — TikTok
// slideshows are photo carousels) with `video_url: null`; the mp4-bearing `video_url` is only for
// ugc/greenscreen video records.
const BASE = 'https://reel.farm/api/v1';

interface ReelFarmGenerateResponse {
  slideshow_id?: number | string;
  status?: string;
  message?: string;
}

interface ReelFarmStatusResponse {
  slideshow_id?: number | string;
  status?: 'draft' | 'generating' | 'rendering' | 'completed' | 'failed';
  video_id?: string;
  video_status?: string;
  error?: string;
  message?: string;
  failure?: string;
}

interface ReelFarmVideoResponse {
  video_id?: string;
  video_url?: string;
  status?: string;
  finished?: boolean;
  failed?: boolean;
  slideshow_images?: { id?: number; image_url?: string }[];
}

export class ReelFarmAdapter implements MediaProviderAdapter {
  constructor(private readonly _fetch: SafeFetchPort) {}
  readonly identifier = 'reelfarm';
  readonly name = 'Reel.Farm';
  readonly capabilities: MediaProviderCapabilities = {
    image: false,
    video: true,
    audio: false,
    avatar: false,
    tts: false,
    stt: false,
    upscale: false,
    bgRemove: false,
    inpaint: false,
    outpaint: false,
    // Slideshow geometry is a local conversion setting, not a generation input.
    videoOrientation: false,
  };

  private _headers(options?: MediaCredentialOptions): Record<string, string> {
    const apiKey = resolveApiKey(options);
    if (!apiKey) throw new Error('Reel.Farm API key is required');
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    };
  }

  // Optional background images ride as a 0-indexed `images` URL array. The descriptor exposes a
  // few `image_N` media fields; the studio resolves each to a provider-reachable URL, and we
  // collect the non-empty ones in order.
  private _collectImages(input?: Record<string, MediaInputValue>): string[] {
    const images: string[] = [];
    for (let i = 1; i <= 6; i++) {
      const v = input?.[`image_${i}`];
      if (typeof v === 'string' && v) images.push(v);
    }
    return images;
  }

  async generateImage(_prompt: string, _options?: MediaGenerateOptions): Promise<MediaGenerationResult> {
    throw new Error('Reel.Farm does not support image generation');
  }

  async generateVideo(prompt: string, options?: MediaGenerateOptions): Promise<MediaJobSubmission> {
    const headers = this._headers(options);
    if (!prompt) throw new Error('Reel.Farm requires a prompt');

    const body: Record<string, unknown> = { additional_context: prompt };
    // A request source arrives as `sourceUrl` on the defaults path; the native
    // background-image field is `image_1`, collected into the `images` array.
    const source = resolveSourceUrl(options, ['image_1']);
    const input = source ? { ...options?.input, image_1: source } : options?.input;
    const images = this._collectImages(input);
    if (images.length) body.images = images;

    const res = await this._fetch(`${BASE}/slideshows/generate`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    if (!res.ok) throw await mediaUpstreamError(this, res, 'video');
    const id = ((await res.json()) as ReelFarmGenerateResponse).slideshow_id;
    if (id === undefined || id === null) throw new Error('Reel.Farm returned no slideshow id');
    return { jobId: String(id) };
  }

  async generateAudio(_prompt: string, _options?: MediaGenerateOptions): Promise<MediaJobSubmission> {
    throw new Error('Reel.Farm does not support audio generation');
  }

  async generateAvatar(_prompt: string, _options?: MediaGenerateOptions): Promise<MediaJobSubmission> {
    throw new Error('Reel.Farm does not support avatar generation');
  }

  async pollJob(jobId: string, options?: MediaCredentialOptions): Promise<MediaPollResult> {
    if (!resolveApiKey(options)) return { status: 'failed', error: 'Reel.Farm API key is required' };
    const headers = this._headers(options);

    const statusRes = await this._fetch(`${BASE}/slideshows/${jobId}/status`, { headers });
    if (!statusRes.ok) {
      const body = await statusRes.text();
      // 3.4 — a 429/5xx status poll is transient: THROW so the still-rendering slideshow retries.
      if (isTransientStatus(statusRes.status)) {
        throw new Error(`Reel.Farm status poll transient error ${statusRes.status}: ${redactError(body, 200)}`);
      }
      return { status: 'failed', error: mediaUpstreamFailure(this, statusRes.status, body) };
    }
    const status = (await statusRes.json()) as ReelFarmStatusResponse;

    if (status.status === 'failed') {
      const slideshowId = redactError(String(status.slideshow_id ?? jobId), 100);
      const detail = status.error || status.message || status.failure ||
        `Slideshow ${slideshowId} failed without an upstream error message`;
      return { status: 'failed', error: mediaUpstreamFailure(this, undefined, detail, 'video') };
    }
    if (!status.video_id) {
      if (status.status === 'completed') {
        return {
          status: 'failed',
          error: mediaUpstreamFailure(this, undefined, 'Completed slideshow returned no video id', 'video'),
        };
      }
      return { status: 'pending' };
    }

    const videoRes = await this._fetch(`${BASE}/videos/${status.video_id}`, { headers });
    if (!videoRes.ok) {
      const body = await videoRes.text();
      if (isTransientStatus(videoRes.status)) {
        throw new Error(`Reel.Farm video fetch transient error ${videoRes.status}: ${redactError(body, 200)}`);
      }
      return {
        status: 'failed',
        error: mediaUpstreamFailure(this, videoRes.status, body, 'video'),
      };
    }
    const video = (await videoRes.json()) as ReelFarmVideoResponse;

    if (video.failed || video.status === 'failed') {
      return {
        status: 'failed',
        error: mediaUpstreamFailure(this, undefined, 'Video render failed', 'video'),
      };
    }
    if (video.video_url) {
      return { status: 'completed', artifactUrl: video.video_url, metadata: { provider: this.identifier } };
    }
    if (video.status === 'completed' || video.finished === true) {
      const images = video.slideshow_images;
      if (
        !Array.isArray(images) ||
        images.length === 0 ||
        images.some((slide) => typeof slide?.image_url !== 'string' || !slide.image_url)
      ) {
        return {
          status: 'failed',
          error: mediaUpstreamFailure(
            this,
            undefined,
            'Completed slideshow returned no usable ordered slide images',
            'video',
          ),
        };
      }
      return {
        status: 'completed',
        slideshow: { slides: images.map((slide) => slide.image_url!) },
        metadata: { provider: this.identifier },
      };
    }
    return { status: 'pending' };
  }

  // Auth probe with no generation cost.
  async testConnection(options?: MediaCredentialOptions): Promise<{ ok: boolean; message: string }> {
    let headers: Record<string, string>;
    try {
      headers = this._headers(options);
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    }
    try {
      const res = await this._fetch(`${BASE}/account`, { headers });
      if (res.ok) return { ok: true, message: 'Connection successful' };
      if (res.status === 401 || res.status === 403) return { ok: false, message: 'Invalid Reel.Farm API key' };
      const detail = redactError(await res.text(), 200);
      return {
        ok: false,
        message: `Reel.Farm connection test failed (${res.status})${detail ? `: ${detail}` : ''}`,
      };
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    }
  }
}

const _meta = new ReelFarmAdapter(undefined as unknown as SafeFetchPort);

export const reelfarmMediaModule: ProviderModule<any, any> = {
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
  create: (rt) => new ReelFarmAdapter(rt.fetch),
};
