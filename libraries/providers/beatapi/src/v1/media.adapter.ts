import {
  BearerTokenMediaAdapter,
  isTransientStatus,
  MediaCredentialOptions,
  MediaGenerateOptions,
  MediaGenerationResult,
  MediaJobSubmission,
  MediaPollResult,
  MediaProviderCapabilities,
  mediaUpstreamFailure,
  mediaUpstreamFromBody,
  mediaUpstreamFromPoll,
  ProviderModule,
  readCappedArrayBuffer,
  resolveApiKey,
  resolveSourceUrl,
} from '@postmill-ai/provider-kernel';
import { metadata } from './metadata';

const BASE = 'https://api.beatapi.io/v1';
const IMAGE = 'muse-image-2';
const VIDEO = 'muse-video-2';
const capabilities: MediaProviderCapabilities = {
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

interface Task {
  id: string;
  status: string;
  poll_after_seconds?: number;
  output?: { url?: string; media?: { url?: string }[] };
  error_code?: string;
}

function validId(id: unknown): id is string {
  return typeof id === 'string' && /^task_[a-zA-Z0-9]{32}$/.test(id);
}

function httpsUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password;
}

// Do not surface raw responses (including signed URLs, prompts or account data).
async function readTask(response: Response): Promise<Task> {
  try {
    const bytes = await readCappedArrayBuffer(response, 1024 * 1024);
    const task = JSON.parse(bytes.toString('utf8'))?.data;
    if (validId(task?.id) && typeof task.status === 'string') return task;
  } catch {
    // JSON parse errors can include fragments of the original response.
  }
  throw new Error('BeatAPI returned an invalid task response.');
}

function requestFields(model: string, prompt: string, options: MediaGenerateOptions) {
  if (options.model && options.model !== model) throw new Error('Unsupported BeatAPI model.');
  if (!prompt.trim() || Array.from(prompt).length > 5000) {
    throw new Error('Enter a prompt of 1 to 5000 characters.');
  }
  const hint = options.aspect && { wide: '16:9', tall: '9:16', square: '1:1' }[options.aspect];
  const extra = model === IMAGE ? 'auto' : '21:9';
  const ratio =
    options.aspectRatio || hint || options.input?.aspect_ratio || (model === IMAGE ? 'auto' : '16:9');
  if (typeof ratio !== 'string' || ![extra, '16:9', '9:16', '1:1', '4:3', '3:4'].includes(ratio)) {
    throw new Error('Unsupported BeatAPI aspect ratio.');
  }
  return { model, prompt, aspect_ratio: ratio };
}

class BeatApiAdapter extends BearerTokenMediaAdapter {
  readonly identifier = 'beatapi';
  readonly name = 'BeatAPI';
  readonly capabilities = capabilities;

  async testConnection(options?: MediaCredentialOptions) {
    if (!resolveApiKey(options)) return { ok: false, message: 'BeatAPI API key is required' };
    const res = await this._fetch(BASE + '/usage', { headers: this._headers(options) });
    await res.body?.cancel();
    if (res.ok) return { ok: true, message: 'Connection successful' };
    return { ok: false, message: mediaUpstreamFailure(this, res.status, 'Connection test failed') };
  }

  private async submit(kind: 'image' | 'video', options: MediaGenerateOptions, body: object) {
    const res = await this._fetch(BASE + '/' + kind + 's/tasks', {
      method: 'POST',
      headers: this._headers(options),
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw mediaUpstreamFromBody(this, res.status, 'Task submission rejected', kind);
    }
    return readTask(res);
  }

  async generateVideo(prompt: string, options: MediaGenerateOptions = {}): Promise<MediaJobSubmission> {
    const fields = requestFields(VIDEO, prompt, options);
    const source = resolveSourceUrl(options, ['reference_image']);
    if (
      (options.sourceUrl !== undefined || options.input?.reference_image !== undefined) &&
      !httpsUrl(source)
    ) {
      throw new Error('BeatAPI needs a reference image accessible over HTTPS.');
    }
    const duration = Number(options.durationSeconds ?? options.input?.duration ?? 10);
    if (!Number.isInteger(duration) || duration < 4 || duration > 30) {
      throw new Error('Muse Video 2 duration must be 4 to 30 whole seconds.');
    }
    const audio = options.input?.generate_audio ?? true;
    if (typeof audio !== 'boolean') throw new Error('Invalid BeatAPI audio setting.');
    const task = await this.submit('video', options, {
      ...fields,
      duration,
      generate_audio: audio,
      ...(source && { reference_images: [source] }),
    });
    const result = this.result(task);
    if (result.status === 'failed')
      throw mediaUpstreamFromPoll(this, result.error || 'Video generation failed', 'video');
    return result.artifactUrl ? { jobId: task.id, artifactUrl: result.artifactUrl } : { jobId: task.id };
  }

  private result(task: Task): MediaPollResult {
    if (task.status === 'succeeded') {
      const artifactUrl = task.output?.url || task.output?.media?.[0]?.url;
      if (httpsUrl(artifactUrl)) return { status: 'completed', artifactUrl };
      return { status: 'failed', error: 'BeatAPI returned no usable output URL.' };
    }
    if (task.status === 'queued' || task.status === 'processing') return { status: 'pending' };
    const message =
      task.error_code === 'content_policy_violation'
        ? 'Content policy rejected the request. Review the prompt and source media.'
        : 'Generation failed. Check the task in BeatAPI before retrying.';
    return { status: 'failed', error: mediaUpstreamFailure(this, undefined, message) };
  }

  private async check(
    id: string,
    options?: MediaCredentialOptions,
  ): Promise<MediaPollResult & { delay?: number }> {
    if (!validId(id)) return { status: 'failed', error: 'Invalid BeatAPI task ID.' };
    if (!resolveApiKey(options)) return { status: 'failed', error: 'BeatAPI API key is required' };
    const res = await this._fetch(BASE + '/tasks/' + id, { headers: this._headers(options) });
    if (!res.ok) {
      await res.body?.cancel();
      if (isTransientStatus(res.status) || res.status === 408) {
        throw mediaUpstreamFromBody(this, res.status, 'Task status temporarily unavailable');
      }
      return {
        status: 'failed',
        error: mediaUpstreamFailure(this, res.status, 'Cannot read task status'),
      };
    }
    const task = await readTask(res);
    if (task.id !== id) throw new Error('BeatAPI returned an unexpected task ID.');
    const result = this.result(task);
    return result.status === 'pending' ? { ...result, delay: task.poll_after_seconds } : result;
  }

  async pollJob(id: string, options?: MediaCredentialOptions): Promise<MediaPollResult> {
    const result = await this.check(id, options);
    return result.status === 'pending' ? { status: 'pending' } : result;
  }

  // Images must resolve to an artifact here. Retry status reads only, never the paid POST.
  async generateImage(
    prompt: string,
    options: MediaGenerateOptions = {},
  ): Promise<MediaGenerationResult> {
    const task = await this.submit('image', options, requestFields(IMAGE, prompt, options));
    const deadline = Date.now() + 5 * 60_000;
    let state: MediaPollResult & { delay?: number } = {
      ...this.result(task),
      delay: task.poll_after_seconds,
    };
    while (state.status === 'pending') {
      const wait = Math.min(30, Math.max(5, Number(state.delay) || 5)) * 1000;
      if (Date.now() + wait > deadline) {
        throw new Error('BeatAPI image timed out. Check the task in BeatAPI before submitting again.');
      }
      await new Promise((resolve) => setTimeout(resolve, wait));
      state = await this.check(task.id, options).catch(() => ({ status: 'pending' as const }));
    }
    if (!state.artifactUrl)
      throw mediaUpstreamFromPoll(this, state.error || 'Image generation failed', 'image');
    return {
      multi: false,
      image: state.artifactUrl,
      metadata: { provider: this.identifier, model: IMAGE },
    };
  }

  async generateAudio(): Promise<never> {
    throw new Error('BeatAPI Studio does not support standalone audio.');
  }

  async generateAvatar(): Promise<never> {
    throw new Error('BeatAPI Studio does not support avatars.');
  }
}

export const beatapiMediaModule: ProviderModule<MediaProviderCapabilities, BeatApiAdapter> = {
  metadata,
  manifest: {
    domain: 'media',
    providerId: 'beatapi',
    version: 'v1',
    displayName: 'BeatAPI',
    status: 'active',
    credentialFields: [],
    capabilities,
  },
  create: (rt) => new BeatApiAdapter(rt.fetch),
};
