import { describe, it, expect, vi } from 'vitest';
import { ProviderUpstreamError } from '@postmill-ai/provider-kernel';
import { makeCtx, res } from '@postmill-ai/provider-kernel/testing/media-int-helpers';
import { heygenMediaModule } from './media.adapter';
import { heyGenVideoOutput, listHeyGenAvatarLooks } from './v3';

// UNVERIFIED vs live key: recorded fixtures follow HeyGen's official v3 OpenAPI schemas.
// No network. The stub ctx.fetch records each request and returns the documented response shape.

describe('heygen media adapter (v3 avatar video, translation, and speech)', () => {
  it('POSTs avatar video to /v3/videos with the x-api-key header and v3 body', async () => {
    const { recs, ctx } = makeCtx(() => res({ data: { video_id: 'vid-123', status: 'pending' } }));
    const adapter: any = heygenMediaModule.create(ctx as any);

    const sub = await adapter.generateAvatar('hello there', {
      apiKey: 'heygen-key',
      avatarId: 'avatar-7',
      voiceId: 'voice-1',
      size: '1280x720',
      webhookUrl: 'https://postmill.example/media-jobs/webhook/job/token',
    });

    expect(sub.jobId).toBe('vid-123');
    const r = recs[0];
    expect(r.url).toBe('https://api.heygen.com/v3/videos');
    expect(r.method).toBe('POST');
    expect(r.headers['x-api-key']).toBe('heygen-key');
    expect(JSON.parse(r.body)).toEqual({
      type: 'avatar',
      avatar_id: 'avatar-7',
      script: 'hello there',
      voice_id: 'voice-1',
      aspect_ratio: '16:9',
      resolution: '720p',
      callback_url: 'https://postmill.example/media-jobs/webhook/job/token',
    });
  });

  it('declares avatar video and TTS without enabling ordinary video or music generation', () => {
    expect(heygenMediaModule.metadata?.mediaCategories).toEqual(['text-to-speech', 'video-avatar']);
    expect(heygenMediaModule.manifest.capabilities).toMatchObject({ video: false, audio: false, avatar: true, tts: true });
  });

  it('rejects ordinary video before credential resolution or network I/O', async () => {
    const { recs, ctx } = makeCtx(() => res({}));
    const adapter: any = heygenMediaModule.create(ctx as any);

    await expect(adapter.generateVideo('x', {})).rejects.toThrow('does not support video generation');
    expect(recs).toHaveLength(0);
  });

  it('polls a bare avatar id through /v3/videos/{id} and parses completed video_url', async () => {
    const { recs, ctx } = makeCtx((_url, _init, n) =>
      n === 1
        ? res({ data: { id: 'vid-123', status: 'processing' } })
        : res({ data: { id: 'vid-123', status: 'completed', video_url: 'https://cdn.heygen/out.mp4', duration: 2.5 } }),
    );
    const adapter: any = heygenMediaModule.create(ctx as any);

    const pending = await adapter.pollJob('vid-123', { apiKey: 'heygen-key' });
    expect(pending.status).toBe('pending');
    expect(recs[0].url).toBe('https://api.heygen.com/v3/videos/vid-123');

    const done = await adapter.pollJob('vid-123', { apiKey: 'heygen-key' });
    expect(done).toMatchObject({
      status: 'completed',
      artifactUrl: 'https://cdn.heygen/out.mp4',
      metadata: { durationSeconds: 2.5 },
    });
  });

  it('routes translate refs to v3 and parses completed video_url and running status', async () => {
    const { recs, ctx } = makeCtx((_url, _init, n) =>
      n === 1
        ? res({ data: { id: 'tr-9', status: 'running' } })
        : res({ data: { id: 'tr-9', status: 'completed', video_url: 'https://cdn.heygen/translated.mp4' } }),
    );
    const adapter: any = heygenMediaModule.create(ctx as any);

    await expect(adapter.pollJob('translate:tr-9', { apiKey: 'heygen-key' })).resolves.toEqual({ status: 'pending' });
    const done = await adapter.pollJob('translate:tr-9', { apiKey: 'heygen-key' });
    expect(recs[0].url).toBe('https://api.heygen.com/v3/video-translations/tr-9');
    expect(done.status).toBe('completed');
    expect(done.artifactUrl).toBe('https://cdn.heygen/translated.mp4');
  });

  it('throws on transient poll statuses so the lifecycle retries', async () => {
    const { ctx } = makeCtx(() => res('temporarily unavailable', false, 503));
    const adapter: any = heygenMediaModule.create(ctx as any);
    await expect(adapter.pollJob('vid-123', { apiKey: 'k' })).rejects.toThrow(/transient/i);
  });

  it('uses v3 failure_message for provider-terminal video and translation failures', async () => {
    const { ctx } = makeCtx((url) => res({
      data: url.includes('video-translations')
        ? { status: 'failed', failure_message: 'translation failed' }
        : { status: 'failed', failure_message: 'render error' },
    }));
    const adapter: any = heygenMediaModule.create(ctx as any);

    const video = await adapter.pollJob('vid-123', { apiKey: 'k' });
    expect(video).toMatchObject({ status: 'failed', error: 'HeyGen returned an error: render error' });
    const translation = await adapter.pollJob('translate:tr-1', { apiKey: 'k' });
    expect(translation).toMatchObject({ status: 'failed', error: 'HeyGen returned an error: translation failed' });
  });

  it('keeps 4xx polls terminal and missing keys non-retryable', async () => {
    const { ctx } = makeCtx(() => res('bad request', false, 400));
    const adapter: any = heygenMediaModule.create(ctx as any);
    expect((await adapter.pollJob('vid-123', { apiKey: 'k' })).status).toBe('failed');
    expect(await adapter.pollJob('vid-123', {})).toMatchObject({
      status: 'failed',
      error: 'HeyGen API key is required',
    });
  });

  it('treats an unknown prefix as a bare avatar id and URL-encodes the full id', async () => {
    const { recs, ctx } = makeCtx(() => res({ data: { status: 'completed', video_url: 'https://cdn/x.mp4' } }));
    const adapter: any = heygenMediaModule.create(ctx as any);
    const done = await adapter.pollJob('weird:abc', { apiKey: 'k' });
    expect(done.status).toBe('completed');
    expect(recs[0].url).toBe('https://api.heygen.com/v3/videos/weird%3Aabc');
  });

  it('requires an avatar and key and rejects unsupported image/audio operations', async () => {
    const { ctx } = makeCtx(() => res({}));
    const adapter: any = heygenMediaModule.create(ctx as any);
    await expect(adapter.generateAvatar('x', { apiKey: 'k' })).rejects.toThrow('avatar is required');
    await expect(adapter.generateAvatar('x', { avatarId: 'a-1' })).rejects.toThrow('HeyGen API key is required');
    await expect(adapter.generateImage('x', { apiKey: 'k' })).rejects.toThrow();
    await expect(adapter.generateAudio('x', { apiKey: 'k' })).rejects.toThrow();
  });

  it('lists v3 avatar looks across cursor pages and filters incomplete looks', async () => {
    const { recs, ctx } = makeCtx((url) => {
      const parsed = new URL(url);
      return parsed.searchParams.get('token') === 'next-1'
        ? res({ data: [{ id: 'av-2', name: 'Bob', status: 'completed' }], has_more: false, next_token: null })
        : res({
            data: [
              { id: 'av-1', name: 'Ann', status: 'completed' },
              { id: 'av-processing', name: 'Not ready', status: 'processing' },
            ],
            has_more: true,
            next_token: 'next-1',
          });
    });
    const adapter: any = heygenMediaModule.create(ctx as any);

    const models = await adapter.listModels('video', { apiKey: 'heygen-key' });

    expect(models).toEqual([{ id: 'av-1', label: 'Ann' }, { id: 'av-2', label: 'Bob' }]);
    expect(recs.map((r) => r.url)).toEqual([
      'https://api.heygen.com/v3/avatars/looks?limit=50',
      'https://api.heygen.com/v3/avatars/looks?limit=50&token=next-1',
    ]);
    expect(recs[0].headers['x-api-key']).toBe('heygen-key');
  });

  it('tests the connection with the free /v3/users/me account probe', async () => {
    const { recs, ctx } = makeCtx(() => res({ data: { username: 'postmill' } }));
    const adapter: any = heygenMediaModule.create(ctx as any);

    const result = await adapter.testConnection({ apiKey: 'heygen-key' });

    expect(result).toEqual({ ok: true, message: 'Connection successful' });
    expect(recs[0].url).toBe('https://api.heygen.com/v3/users/me');
    expect(recs[0].headers['x-api-key']).toBe('heygen-key');
  });

  it.each([401, 403])('reports an invalid key for connection status %i', async (status) => {
    const { ctx } = makeCtx(() => res({ error: { message: 'unauthorized' } }, false, status));
    const adapter: any = heygenMediaModule.create(ctx as any);
    await expect(adapter.testConnection({ apiKey: 'bad' })).resolves.toEqual({
      ok: false,
      message: 'Invalid HeyGen API key',
    });
  });

  it('does not report success when the connection probe returns a retired-style 410', async () => {
    const { ctx } = makeCtx(() => res({ error: { message: 'gone' } }, false, 410));
    const adapter: any = heygenMediaModule.create(ctx as any);
    await expect(adapter.testConnection({ apiKey: 'k' })).resolves.toEqual({
      ok: false,
      message: 'HeyGen returned 410',
    });
  });

  it('uses the extended timeout for paginated avatar catalog requests', async () => {
    let seenTimeout: number | undefined;
    const { ctx } = makeCtx((_url, init) => {
      seenTimeout = init?.timeoutMs;
      return res({ data: [], has_more: false });
    });
    const adapter: any = heygenMediaModule.create(ctx as any);

    await adapter.listModels('video', { apiKey: 'k' });

    expect(seenTimeout).toBe(120_000);
  });

  it('returns no models for non-video operations and on API failure', async () => {
    const { ctx } = makeCtx(() => res('nope', false, 500));
    const adapter: any = heygenMediaModule.create(ctx as any);

    expect(await adapter.listModels('image', { apiKey: 'k' })).toEqual([]);
    expect(await adapter.listModels('video', { apiKey: 'k' })).toEqual([]);
  });

  it('falls back to options.model and maps coarse aspect hints', async () => {
    const { recs, ctx } = makeCtx(() => res({ data: { video_id: 'vid-9' } }));
    const adapter: any = heygenMediaModule.create(ctx as any);

    await adapter.generateAvatar('hi', { apiKey: 'heygen-key', model: 'av-1', aspect: 'square' });

    expect(JSON.parse(recs[0].body)).toMatchObject({
      type: 'avatar',
      avatar_id: 'av-1',
      aspect_ratio: '1:1',
    });
  });

  it('lists active private and public v3 voices with mapped previews and no duplicates', async () => {
    const { recs, ctx } = makeCtx((url) => {
      const type = new URL(url).searchParams.get('type');
      return type === 'private'
        ? res({
            data: [{ voice_id: 'voice-1', name: 'Private Ava', status: 'ACTIVE', preview_audio_url: 'https://cdn.heygen/private.wav' }],
            has_more: false,
          })
        : res({
            data: [
              { voice_id: 'voice-1', name: 'Duplicate', status: 'ACTIVE' },
              { voice_id: 'voice-2', name: 'Public Nadine', status: 'ACTIVE', language: 'en', preview_audio_url: 'https://cdn.heygen/nadine.wav' },
              { voice_id: 'voice-pending', name: 'Pending', status: 'PENDING' },
            ],
            has_more: false,
          });
    });
    const adapter: any = heygenMediaModule.create(ctx as any);

    await expect(adapter.listVoices({ apiKey: 'heygen-key' })).resolves.toEqual([
      { id: 'voice-1', label: 'Private Ava', previewUrl: 'https://cdn.heygen/private.wav' },
      { id: 'voice-2', label: 'Public Nadine', previewUrl: 'https://cdn.heygen/nadine.wav' },
    ]);
    expect(recs.map((r) => r.url)).toEqual([
      'https://api.heygen.com/v3/models/audio/voices?type=private&limit=100',
      'https://api.heygen.com/v3/models/audio/voices?type=public&limit=50',
    ]);
  });

  it('submits v3 speech as MP3 and downloads audio without forwarding the API key', async () => {
    const { recs, ctx } = makeCtx((url) => {
      if (url.includes('/v3/models/audio/tts')) {
        return res({ data: { audio_url: 'https://cdn.heygen/voice.mp3', duration: 2.5 } });
      }
      return res('mp3-audio');
    });
    const adapter: any = heygenMediaModule.create(ctx as any);

    const audio = await adapter.textToSpeech('A faceless product ad', { apiKey: 'heygen-key', voice: 'voice-1' });

    expect(audio.toString()).toBe('mp3-audio');
    expect(recs).toHaveLength(2);
    expect(recs[0].url).toBe('https://api.heygen.com/v3/models/audio/tts');
    expect(recs[0].method).toBe('POST');
    expect(recs[0].headers['x-api-key']).toBe('heygen-key');
    expect(JSON.parse(recs[0].body)).toEqual({
      voice_id: 'voice-1',
      text: 'A faceless product ad',
      output_format: { encoding: 'mp3' },
    });
    expect(recs[1].url).toBe('https://cdn.heygen/voice.mp3');
    expect(recs[1].headers?.['x-api-key']).toBeUndefined();
  });

  it('retries a transient speech submission failure instead of aborting the request', async () => {
    let submitCalls = 0;
    const { recs, ctx } = makeCtx((url) => {
      if (url.includes('/v3/models/audio/tts')) {
        submitCalls++;
        return submitCalls === 1
          ? res('temporary', false, 503)
          : res({ data: { audio_url: 'https://cdn.heygen/voice.mp3' } });
      }
      return res('mp3-audio');
    });
    const adapter: any = heygenMediaModule.create(ctx as any);

    const audio = await adapter.textToSpeech('hello', { apiKey: 'heygen-key', voice: 'voice-1' });

    expect(audio.toString()).toBe('mp3-audio');
    expect(submitCalls).toBe(2);
    expect(recs).toHaveLength(3);
  }, 10_000);

  it('classifies a transient failure on the final speech submission attempt as a provider outage', async () => {
    vi.useFakeTimers();
    try {
      const { ctx } = makeCtx(() => res('unavailable', false, 503));
      const adapter: any = heygenMediaModule.create(ctx as any);
      const pending = adapter.textToSpeech('hello', { apiKey: 'heygen-key', voice: 'voice-1' });
      const assertion = expect(pending).rejects.toMatchObject({ kind: 'unavailable' });
      await vi.advanceTimersByTimeAsync(3_000);

      await assertion;
      expect(await pending.catch((err) => err)).toBeInstanceOf(ProviderUpstreamError);
    } finally {
      vi.useRealTimers();
    }
  }, 10_000);

  it('fails legacy async TTS refs with an actionable error and no retired request', async () => {
    const { recs, ctx } = makeCtx(() => res({}));
    const adapter: any = heygenMediaModule.create(ctx as any);

    await expect(adapter.pollJob('tts:audio-1', { apiKey: 'heygen-key' })).resolves.toMatchObject({
      status: 'failed',
      error: expect.stringContaining('resubmit the voiceover'),
    });
    expect(recs).toHaveLength(0);
  });

  it('rejects a repeated catalog cursor instead of looping forever', async () => {
    const { ctx } = makeCtx(() => res({
      data: [{ id: 'av-1', name: 'Ann', status: 'completed' }],
      has_more: true,
      next_token: 'same-token',
    }));

    await expect(listHeyGenAvatarLooks(ctx.fetch, { apiKey: 'k' })).rejects.toThrow('repeated pagination token');
  });

  it('rejects a malformed catalog response instead of returning partial data', async () => {
    const { ctx } = makeCtx(() => res({ data: { looks: [] }, has_more: false }));

    await expect(listHeyGenAvatarLooks(ctx.fetch, { apiKey: 'k' })).rejects.toThrow('invalid catalog response');
  });

  it('continues past 100 catalog pages and returns the complete usable list', async () => {
    const { recs, ctx } = makeCtx((url) => {
      const token = new URL(url).searchParams.get('token');
      const page = token ? Number(token) : 0;
      return res({
        data: [{ id: `av-${page}`, name: `Avatar ${page}`, status: 'completed' }],
        has_more: page < 100,
        next_token: page < 100 ? String(page + 1) : null,
      });
    });

    const looks = await listHeyGenAvatarLooks(ctx.fetch, { apiKey: 'k' });

    expect(looks).toHaveLength(101);
    expect(looks[100].id).toBe('av-100');
    expect(recs).toHaveLength(101);
  });

  it('maps all supported aspect ratios and caps output at 1080p without assuming 4k support', () => {
    expect(heyGenVideoOutput({ width: 800, height: 1000 })).toEqual({ aspect_ratio: '4:5', resolution: '1080p' });
    expect(heyGenVideoOutput({ width: 1000, height: 800 })).toEqual({ aspect_ratio: '5:4', resolution: '1080p' });
    expect(heyGenVideoOutput({ width: 1280, height: 720 })).toEqual({ aspect_ratio: '16:9', resolution: '720p' });
    expect(heyGenVideoOutput({ width: 721, height: 721 })).toEqual({ aspect_ratio: '1:1', resolution: '1080p' });
    expect(heyGenVideoOutput({ width: 4096, height: 4096 })).toEqual({ aspect_ratio: '1:1', resolution: '1080p' });
  });

  it('requires an explicit voice and preserves TTS upstream errors', async () => {
    const { ctx } = makeCtx(() => res({ detail: 'invalid voice' }, false, 400));
    const adapter: any = heygenMediaModule.create(ctx as any);

    await expect(adapter.textToSpeech('hello', { apiKey: 'heygen-key' })).rejects.toThrow('voice is required');
    await expect(adapter.textToSpeech('hello', { apiKey: 'heygen-key', voice: 'bad' })).rejects.toThrow('HeyGen rejected');
  });
});
