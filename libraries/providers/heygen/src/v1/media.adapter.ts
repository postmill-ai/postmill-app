import { metadata as providerMetadata } from './metadata';
import {
  MediaProviderAdapter,
  MediaProviderCapabilities,
  MediaGenerationResult,
  MediaGenerateOptions,
  MediaCredentialOptions,
  MediaJobSubmission,
  MediaModelOption,
  MediaOperation,
  MediaPollResult,
  resolveApiKey,
  SafeFetchPort,
  ProviderModule,
  mediaUpstreamError,
  mediaUpstreamFailure,
  isTransientStatus,
} from '@postmill-ai/provider-kernel';
import { generateHeyGenTts } from './tts';
import {
  heyGenHeaders,
  heyGenVideoOutput,
  listHeyGenAvatarLooks,
  listHeyGenVoices,
} from './v3';

interface HeyGenGenerateResponse {
  data?: { video_id?: string };
}

interface HeyGenStatusResponse {
  data?: {
    status?: string;
    video_url?: string;
    duration?: number;
    failure_message?: string;
  };
}

interface HeyGenTranslateStatusResponse {
  data?: {
    status?: string;
    video_url?: string;
    duration?: number;
    failure_message?: string;
  };
}

// 2.1 — a 429/5xx on a status poll is transient: THROW so the lifecycle retries the render
// rather than permanently failing a job whose generation may still be fine. 4xx / a
// provider-reported terminal state stays a returned { status: 'failed' }.

// 5.11 — the poll id is namespaced `<op>:<id>`; an unrecognized prefix must be treated as a
// BARE avatar-video id (never silently routed with the prefix stripped).
const HEYGEN_OPS = new Set(['video', 'translate', 'tts']);

export class HeyGenAdapter implements MediaProviderAdapter {
  constructor(private readonly _fetch: SafeFetchPort) {}
  readonly identifier = 'heygen';
  readonly name = 'HeyGen';
  readonly capabilities: MediaProviderCapabilities = {
    image: false,
    video: false,
    audio: false,
    avatar: true,
    tts: true,
    stt: false,
    upscale: false,
    bgRemove: false,
    inpaint: false,
    outpaint: false,
  };

  private _headers(options?: MediaCredentialOptions): Record<string, string> {
    const apiKey = resolveApiKey(options);
    if (!apiKey) throw new Error('HeyGen API key is required');
    return heyGenHeaders(apiKey);
  }

  async generateImage(_prompt: string, _options?: MediaGenerateOptions): Promise<MediaGenerationResult> {
    throw new Error('HeyGen does not support image generation');
  }

  // Validate the key with HeyGen's free authenticated account probe so the
  // Settings → Media "Test connection" never starts a render or downloads a catalog.
  async testConnection(options?: MediaCredentialOptions): Promise<{ ok: boolean; message: string }> {
    try {
      const res = await this._fetch('https://api.heygen.com/v3/users/me', { headers: this._headers(options) });
      if (res.ok) return { ok: true, message: 'Connection successful' };
      if (res.status === 401 || res.status === 403) return { ok: false, message: 'Invalid HeyGen API key' };
      return { ok: false, message: `HeyGen returned ${res.status}` };
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    }
  }

  /**
   * The org's avatar catalog, exposed as the provider's "model list" so Settings →
   * Content → Media Defaults can offer avatars in the model dropdown (the avatar
   * id is stored as the default's `model`). The generic model-list API uses the
   * video operation for this avatar catalog; other operations get an empty list.
   * Never throws — an unreachable API returns [] so callers fall back to a
   * provider-level option.
   */
  async listModels(operation: MediaOperation, options?: MediaCredentialOptions): Promise<MediaModelOption[]> {
    if (operation !== 'video') return [];
    try {
      const looks = await listHeyGenAvatarLooks(this._fetch, options);
      return looks.map((look) => ({ id: look.id, label: look.name }));
    } catch {
      return [];
    }
  }

  async listVoices(options?: MediaCredentialOptions): Promise<Array<{ id: string; label: string; previewUrl?: string }>> {
    const voices = await listHeyGenVoices(this._fetch, options);
    return voices.map((voice) => ({
      id: voice.id,
      label: voice.name,
      previewUrl: voice.previewUrl || undefined,
    }));
  }

  async textToSpeech(text: string, options?: MediaGenerateOptions): Promise<Buffer> {
    const voiceId = options?.voiceId || options?.voice;
    if (!voiceId) throw new Error('HeyGen voice is required');
    return generateHeyGenTts(this._fetch, { ...options, voiceId, text });
  }

  async generateVideo(_prompt: string, _options?: MediaGenerateOptions): Promise<MediaJobSubmission> {
    throw new Error('HeyGen does not support video generation; use generateAvatar for avatar videos');
  }

  async generateAudio(_prompt: string, _options?: MediaGenerateOptions): Promise<MediaJobSubmission> {
    throw new Error('HeyGen does not support standalone audio generation');
  }

  generateAvatar(prompt: string, options?: MediaGenerateOptions): Promise<MediaJobSubmission> {
    return this._submitAvatar(prompt, options);
  }

  private async _submitAvatar(prompt: string, options?: MediaGenerateOptions): Promise<MediaJobSubmission> {
    // The avatar IS the model for HeyGen: the Media Defaults dropdown lists
    // avatar looks via listModels, and the resolved default's `model` arrives here.
    const avatarId = options?.avatarId ?? options?.model;
    if (!avatarId) throw new Error('HeyGen avatar is required');
    const size = options?.size?.match(/^(\d+)x(\d+)$/);
    const aspectRatio = options?.aspectRatio || {
      wide: '16:9',
      tall: '9:16',
      square: '1:1',
    }[options?.aspect || ''];
    const output = size
      ? heyGenVideoOutput({ width: Number(size[1]), height: Number(size[2]) })
      : aspectRatio && ['16:9', '9:16', '4:5', '5:4', '1:1'].includes(aspectRatio)
        ? { aspect_ratio: aspectRatio }
        : {};

    const res = await this._fetch('https://api.heygen.com/v3/videos', {
      method: 'POST',
      headers: this._headers(options),
      body: JSON.stringify({
        type: 'avatar',
        avatar_id: avatarId,
        script: prompt,
        ...(options?.voiceId || options?.voice ? { voice_id: options.voiceId || options.voice } : {}),
        ...output,
        ...(options?.webhookUrl ? { callback_url: options.webhookUrl } : {}),
      }),
    });

    if (!res.ok) throw await mediaUpstreamError(this, res, 'video');
    const { data } = (await res.json()) as HeyGenGenerateResponse;
    if (!data?.video_id) throw new Error('HeyGen returned no video id');
    return { jobId: data.video_id };
  }

  // HeyGen has distinct status endpoints per operation (avatar video, video translation,
  // text-to-speech). The HeyGen Studio stores the provider reference as `<op>:<id>` so a
  // single pollJob can route to the right one. A bare id (no `:`) is an avatar-video job —
  // this preserves the generic media-provider path (governance/grid), which stores the raw id.
  async pollJob(jobId: string, options?: MediaCredentialOptions): Promise<MediaPollResult> {
    // Missing key is a config error → terminal failed (matches the openai adapter convention),
    // not a thrown error the lifecycle would retry to the 24h timeout.
    if (!resolveApiKey(options)) return { status: 'failed', error: 'HeyGen API key is required' };

    const sep = jobId.indexOf(':');
    const prefix = sep > 0 ? jobId.slice(0, sep) : '';
    const known = HEYGEN_OPS.has(prefix);
    const op = known ? prefix : 'video';
    const id = known ? jobId.slice(sep + 1) : jobId;

    switch (op) {
      case 'translate':
        return this._pollTranslate(id, options);
      case 'tts':
        return this._pollTts(id, options);
      case 'video':
      default:
        return this._pollVideo(id, options);
    }
  }

  private async _pollVideo(videoId: string, options?: MediaCredentialOptions): Promise<MediaPollResult> {
    const res = await this._fetch(`https://api.heygen.com/v3/videos/${encodeURIComponent(videoId)}`, {
      headers: this._headers(options),
    });

    if (!res.ok) {
      const body = await res.text();
      if (isTransientStatus(res.status)) throw new Error(`HeyGen video poll transient error ${res.status}: ${body.slice(0, 200)}`);
      return { status: 'failed', error: mediaUpstreamFailure(this, res.status, body) };
    }
    const { data } = (await res.json()) as HeyGenStatusResponse;

    if (data?.status === 'completed') {
      if (!data.video_url) return { status: 'failed', error: 'HeyGen video completed without a URL' };
      return {
        status: 'completed',
        artifactUrl: data.video_url,
        metadata: { provider: this.identifier, mime: 'video/mp4', durationSeconds: data.duration },
      };
    }
    if (data?.status === 'failed') return { status: 'failed', error: mediaUpstreamFailure(this, undefined, data.failure_message) };
    return { status: 'pending' };
  }

  private async _pollTranslate(translateId: string, options?: MediaCredentialOptions): Promise<MediaPollResult> {
    const res = await this._fetch(`https://api.heygen.com/v3/video-translations/${encodeURIComponent(translateId)}`, {
      headers: this._headers(options),
    });

    if (!res.ok) {
      const body = await res.text();
      if (isTransientStatus(res.status)) throw new Error(`HeyGen translate poll transient error ${res.status}: ${body.slice(0, 200)}`);
      return { status: 'failed', error: mediaUpstreamFailure(this, res.status, body) };
    }
    const { data } = (await res.json()) as HeyGenTranslateStatusResponse;
    const status = data?.status;

    if (status === 'completed') {
      if (!data?.video_url) return { status: 'failed', error: 'HeyGen translation completed without a URL' };
      return {
        status: 'completed',
        artifactUrl: data.video_url,
        metadata: { provider: this.identifier, mime: 'video/mp4', durationSeconds: data.duration },
      };
    }
    if (status === 'failed') return { status: 'failed', error: mediaUpstreamFailure(this, undefined, data?.failure_message || 'Translation failed') };
    return { status: 'pending' };
  }

  private async _pollTts(_audioId: string, _options?: MediaCredentialOptions): Promise<MediaPollResult> {
    return {
      status: 'failed',
      error: 'HeyGen no longer supports this legacy asynchronous audio job; resubmit the voiceover',
    };
  }
}

const _meta = new HeyGenAdapter(undefined as unknown as SafeFetchPort);

export const heygenMediaModule: ProviderModule<any, any> = {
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
  create: (rt) => new HeyGenAdapter(rt.fetch),
};
