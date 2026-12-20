import { describe, it, expect } from 'vitest';
import { makeCtx, res } from '@postmill-ai/provider-kernel/testing/media-int-helpers';
import { togetheraiMediaModule } from './media.adapter';

// Recorded-fixture integration test (plan B4) — no network. Together rides the OpenAI-compatible
// base for the synchronous image path (`POST /v1/images/generations`) and overrides video with
// its own async job API (`POST /v1/videos` → poll `GET /v1/videos/{id}`, `outputs.video_url`).

describe('togetherai media adapter (sync image + async video)', () => {
  it('submits video to /v1/videos with Bearer auth and routes a frame_image into media.frame_images[]', async () => {
    const { recs, ctx } = makeCtx(() => res({ id: 'vid-1', status: 'queued' }));
    const adapter: any = togetheraiMediaModule.create(ctx as any);

    const sub = await adapter.generateVideo('a cat surfing', {
      apiKey: 'tg-key',
      model: 'some/video-model',
      input: { duration: 5, frame_image: 'https://cdn/frame.png' },
    });

    expect(sub.jobId).toBe('vid-1');
    const r = recs[0];
    expect(r.url).toBe('https://api.together.ai/v1/videos');
    expect(r.method).toBe('POST');
    expect(r.headers.Authorization).toBe('Bearer tg-key');
    const body = JSON.parse(r.body);
    expect(body.model).toBe('some/video-model');
    expect(body.prompt).toBe('a cat surfing');
    expect(body.duration).toBe(5);
    // frame_image is lifted out and nested under media.frame_images for i2v.
    expect(body.frame_image).toBeUndefined();
    expect(body.media).toEqual({ frame_images: ['https://cdn/frame.png'] });
  });

  it('pollJob parses an in-progress status → pending and completed → completed with outputs.video_url', async () => {
    const pendingCtx = makeCtx(() => res({ status: 'in_progress' }));
    const pendingAdapter: any = togetheraiMediaModule.create(pendingCtx.ctx as any);
    const pending = await pendingAdapter.pollJob('vid-1', { apiKey: 'tg-key' });
    expect(pending.status).toBe('pending');
    expect(pendingCtx.recs[0].url).toBe('https://api.together.ai/v1/videos/vid-1');

    const doneCtx = makeCtx(() =>
      res({ status: 'completed', outputs: { video_url: 'https://cdn.together/out.mp4' } }),
    );
    const doneAdapter: any = togetheraiMediaModule.create(doneCtx.ctx as any);
    const done = await doneAdapter.pollJob('vid-1', { apiKey: 'tg-key' });
    expect(done.status).toBe('completed');
    expect(done.artifactUrl).toBe('https://cdn.together/out.mp4');
  });

  it('generateImage POSTs synchronously to /v1/images/generations and parses data[].url', async () => {
    const { recs, ctx } = makeCtx(() => res({ data: [{ url: 'https://cdn.together/img.png' }] }));
    const adapter: any = togetheraiMediaModule.create(ctx as any);
    const out = await adapter.generateImage('a fox', { apiKey: 'tg-key', model: 'flux' });
    expect(recs[0].url).toBe('https://api.together.ai/v1/images/generations');
    const body = JSON.parse(recs[0].body);
    expect(body.model).toBe('flux');
    expect(body.prompt).toBe('a fox');
    expect(out.image).toBe('https://cdn.together/img.png');
  });

  it('rejects a generic image-to-image sourceUrl before any paid request', async () => {
    const { recs, ctx } = makeCtx(() => res({ data: [{ url: 'https://cdn.together/img.png' }] }));
    const adapter: any = togetheraiMediaModule.create(ctx as any);
    await expect(
      adapter.generateImage('make it blue', {
        apiKey: 'tg-key',
        model: 'black-forest-labs/FLUX.1-schnell',
        sourceUrl: 'https://cdn.example/source.png',
      }),
    ).rejects.toThrow('Together AI does not support image-to-image generation');
    expect(recs).toHaveLength(0);
  });

  it('rejects a missing key, a video without a model, and unsupported avatar generation', async () => {
    const { ctx } = makeCtx(() => res({}));
    const adapter: any = togetheraiMediaModule.create(ctx as any);
    await expect(adapter.generateImage('x', {})).rejects.toThrow('Together AI API key is required');
    await expect(adapter.generateVideo('x', { apiKey: 'k' })).rejects.toThrow(
      'requires a model',
    );
    await expect(adapter.generateAvatar('x', { apiKey: 'k' })).rejects.toThrow();
  });
});

describe('togetherai media adapter testConnection', () => {
  it('GETs /v1/models with Bearer auth — 200 ok, 401 Invalid API key, 500 throws, missing key', async () => {
    const okCtx = makeCtx(() => res({ data: [] }));
    const a1: any = togetheraiMediaModule.create(okCtx.ctx as any);
    expect(await a1.testConnection({ apiKey: 'tg-key' })).toEqual({ ok: true, message: 'Connection successful' });
    expect(okCtx.recs[0].url).toBe('https://api.together.ai/v1/models');
    expect(okCtx.recs[0].method).toBe('GET');
    expect(okCtx.recs[0].headers.Authorization).toBe('Bearer tg-key');

    const bad = makeCtx(() => res('unauthorized', false, 401));
    const a2: any = togetheraiMediaModule.create(bad.ctx as any);
    expect(await a2.testConnection({ apiKey: 'wrong' })).toEqual({ ok: false, message: 'Invalid API key' });

    const err = makeCtx(() => res('boom', false, 500));
    const a3: any = togetheraiMediaModule.create(err.ctx as any);
    await expect(a3.testConnection({ apiKey: 'tg-key' })).rejects.toThrow(/connection test failed \(500\)/);

    const noKey = makeCtx(() => res({}));
    const a4: any = togetheraiMediaModule.create(noKey.ctx as any);
    expect(await a4.testConnection({})).toEqual({ ok: false, message: 'Together AI API key is required' });
    expect(noKey.recs).toHaveLength(0);
  });
});

describe('togetherai video orientation', () => {
  it('keeps stored landscape dimensions for horizontal and swaps them for vertical', async () => {
    const { recs, ctx } = makeCtx(() => res({ id: 'vid-1' }));
    const adapter: any = togetheraiMediaModule.create(ctx as any);
    await adapter.generateVideo('p', {
      apiKey: 'together-key', model: 'minimax/video-01', aspectRatio: '16:9', input: { width: 1920, height: 1080 },
    });
    await adapter.generateVideo('p', {
      apiKey: 'together-key', model: 'minimax/video-01', aspectRatio: '9:16', input: { width: 1920, height: 1080 },
    });
    const horizontal = JSON.parse(recs[0].body);
    const vertical = JSON.parse(recs[1].body);
    expect([horizontal.width, horizontal.height]).toEqual([1920, 1080]);
    expect([vertical.width, vertical.height]).toEqual([1080, 1920]);
  });

  it('uses the fixed dimensions when no stored size is present', async () => {
    const { recs, ctx } = makeCtx(() => res({ id: 'vid-1' }));
    const adapter: any = togetheraiMediaModule.create(ctx as any);
    await adapter.generateVideo('p', {
      apiKey: 'together-key', model: 'minimax/video-01', aspectRatio: '16:9',
    });
    await adapter.generateVideo('p', {
      apiKey: 'together-key', model: 'minimax/video-01', aspectRatio: '9:16',
    });
    const horizontal = JSON.parse(recs[0].body);
    const vertical = JSON.parse(recs[1].body);
    expect([horizontal.width, horizontal.height]).toEqual([1280, 720]);
    expect([vertical.width, vertical.height]).toEqual([720, 1280]);
  });

  it('falls back to the fixed dimensions when the stored size is square', async () => {
    const { recs, ctx } = makeCtx(() => res({ id: 'vid-1' }));
    const adapter: any = togetheraiMediaModule.create(ctx as any);
    await adapter.generateVideo('p', {
      apiKey: 'together-key', model: 'minimax/video-01', aspectRatio: '16:9', input: { width: 960, height: 960 },
    });
    await adapter.generateVideo('p', {
      apiKey: 'together-key', model: 'minimax/video-01', aspectRatio: '9:16', input: { width: 960, height: 960 },
    });
    const horizontal = JSON.parse(recs[0].body);
    const vertical = JSON.parse(recs[1].body);
    expect([horizontal.width, horizontal.height]).toEqual([1280, 720]);
    expect([vertical.width, vertical.height]).toEqual([720, 1280]);
  });
});
