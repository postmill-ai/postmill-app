import { describe, it, expect } from 'vitest';
import { makeCtx, res } from '@postmill-ai/provider-kernel/testing/media-int-helpers';
import { runwayMediaModule } from './media.adapter';

// Recorded-fixture integration test (plan B4) — no network. Runway: video is async submit
// (POST /image_to_video → id) then poll (GET /tasks/{id} → status + output[]). Image is
// synchronous via bounded internal polling (POST /text_to_image then poll). Bearer auth +
// X-Runway-Version header.

describe('runway media adapter', () => {
  it('submits video generation to /image_to_video with Bearer auth, the version header, and the source image', async () => {
    const { recs, ctx } = makeCtx(() => res({ id: 'task-123' }));
    const adapter: any = runwayMediaModule.create(ctx as any);

    const sub = await adapter.generateVideo('a cat surfing', {
      apiKey: 'runway-key',
      model: 'gen4_turbo',
      durationSeconds: 10,
      input: { promptImage: 'https://img/me.png', seed: 7 },
    });

    expect(sub.jobId).toBe('task-123');
    const r = recs[0];
    expect(r.url).toBe('https://api.dev.runwayml.com/v1/image_to_video');
    expect(r.method).toBe('POST');
    expect(r.headers.Authorization).toBe('Bearer runway-key');
    expect(r.headers['X-Runway-Version']).toBe('2024-11-06');
    const body = JSON.parse(r.body);
    expect(body.promptImage).toBe('https://img/me.png');
    expect(body.promptText).toBe('a cat surfing');
    expect(body.model).toBe('gen4_turbo');
    expect(body.duration).toBe(10);
    expect(body.ratio).toBe('1280:720');
    // Remaining native input params ride straight into the body.
    expect(body.seed).toBe(7);
  });

  // The studio's Duration select submits strings ('5'/'10'). Runway's 2024-11-06
  // image_to_video schema declares `duration` as an integer, so the adapter must coerce
  // it instead of letting the input spread override the numeric default.
  it('sends the studio string duration as an integer', async () => {
    const { recs, ctx } = makeCtx(() => res({ id: 'task-123' }));
    const adapter: any = runwayMediaModule.create(ctx as any);

    await adapter.generateVideo('a cat surfing', {
      apiKey: 'runway-key',
      model: 'gen4_turbo',
      input: { promptImage: 'https://img/me.png', duration: '10' },
    });

    const body = JSON.parse(recs[0].body);
    expect(body.duration).toBe(10);
    expect(typeof body.duration).toBe('number');
  });

  it('rounds a fractional durationSeconds and falls back to 5 when duration is unusable', async () => {
    const fractional = makeCtx(() => res({ id: 'task-1' }));
    const a1: any = runwayMediaModule.create(fractional.ctx as any);
    await a1.generateVideo('x', {
      apiKey: 'runway-key',
      durationSeconds: 7.6,
      input: { promptImage: 'https://img/me.png' },
    });
    const rounded = JSON.parse(fractional.recs[0].body);
    expect(rounded.duration).toBe(8);
    expect(Number.isInteger(rounded.duration)).toBe(true);

    for (const duration of [undefined, '', 'not-a-number']) {
      const { recs, ctx } = makeCtx(() => res({ id: 'task-1' }));
      const adapter: any = runwayMediaModule.create(ctx as any);
      await adapter.generateVideo('x', {
        apiKey: 'runway-key',
        input: { promptImage: 'https://img/me.png', duration },
      });
      expect(JSON.parse(recs[0].body).duration).toBe(5);
    }
  });

  it('defaults gen3a_turbo to its documented landscape ratio instead of 1280:720', async () => {
    const { recs, ctx } = makeCtx(() => res({ id: 'task-123' }));
    const adapter: any = runwayMediaModule.create(ctx as any);

    await adapter.generateVideo('a cat surfing', {
      apiKey: 'runway-key',
      model: 'gen3a_turbo',
      input: { promptImage: 'https://img/me.png' },
    });

    expect(JSON.parse(recs[0].body).ratio).toBe('1280:768');
  });

  it('maps orientation hints to gen3a_turbo documented ratios in both directions', async () => {
    const landscape = makeCtx(() => res({ id: 'task-1' }));
    const a1: any = runwayMediaModule.create(landscape.ctx as any);
    await a1.generateVideo('x', {
      apiKey: 'runway-key',
      model: 'gen3a_turbo',
      input: { promptImage: 'https://img/me.png' },
      aspectRatio: '16:9',
      aspect: 'wide',
    });
    expect(JSON.parse(landscape.recs[0].body).ratio).toBe('1280:768');

    const portrait = makeCtx(() => res({ id: 'task-2' }));
    const a2: any = runwayMediaModule.create(portrait.ctx as any);
    await a2.generateVideo('x', {
      apiKey: 'runway-key',
      model: 'gen3a_turbo',
      input: { promptImage: 'https://img/me.png' },
      aspectRatio: '9:16',
      aspect: 'tall',
    });
    expect(JSON.parse(portrait.recs[0].body).ratio).toBe('768:1280');
  });

  it('coerces a stale gen3a_turbo 1280:720 default to a documented ratio', async () => {
    const { recs, ctx } = makeCtx(() => res({ id: 'task-123' }));
    const adapter: any = runwayMediaModule.create(ctx as any);

    await adapter.generateVideo('x', {
      apiKey: 'runway-key',
      model: 'gen3a_turbo',
      input: { promptImage: 'https://img/me.png', ratio: '1280:720' },
    });

    expect(JSON.parse(recs[0].body).ratio).toBe('1280:768');
  });

  it('lets a requested orientation beat a stored ratio for gen3a_turbo and newer models', async () => {
    const gen3 = makeCtx(() => res({ id: 'task-1' }));
    const a1: any = runwayMediaModule.create(gen3.ctx as any);
    await a1.generateVideo('x', {
      apiKey: 'runway-key',
      model: 'gen3a_turbo',
      aspectRatio: '9:16',
      aspect: 'tall',
      input: { promptImage: 'https://img/me.png', ratio: '1280:768' },
    });
    expect(JSON.parse(gen3.recs[0].body).ratio).toBe('768:1280');

    const newerPortrait = makeCtx(() => res({ id: 'task-2' }));
    const a2: any = runwayMediaModule.create(newerPortrait.ctx as any);
    await a2.generateVideo('x', {
      apiKey: 'runway-key',
      model: 'gen4_turbo',
      aspectRatio: '9:16',
      input: { promptImage: 'https://img/me.png', ratio: '1280:720' },
    });
    expect(JSON.parse(newerPortrait.recs[0].body).ratio).toBe('720:1280');

    const newerLandscape = makeCtx(() => res({ id: 'task-3' }));
    const a3: any = runwayMediaModule.create(newerLandscape.ctx as any);
    await a3.generateVideo('x', {
      apiKey: 'runway-key',
      model: 'gen4_turbo',
      aspectRatio: '16:9',
      input: { promptImage: 'https://img/me.png', ratio: '720:1280' },
    });
    expect(JSON.parse(newerLandscape.recs[0].body).ratio).toBe('1280:720');
  });

  it('keeps newer models on the 720p ratio family', async () => {
    const explicit = makeCtx(() => res({ id: 'task-1' }));
    const a1: any = runwayMediaModule.create(explicit.ctx as any);
    await a1.generateVideo('x', {
      apiKey: 'runway-key',
      model: 'gen4_turbo',
      input: { promptImage: 'https://img/me.png', ratio: '1584:672' },
    });
    expect(JSON.parse(explicit.recs[0].body).ratio).toBe('1584:672');

    const portrait = makeCtx(() => res({ id: 'task-2' }));
    const a2: any = runwayMediaModule.create(portrait.ctx as any);
    await a2.generateVideo('x', {
      apiKey: 'runway-key',
      model: 'gen4_turbo',
      input: { promptImage: 'https://img/me.png' },
      aspectRatio: '9:16',
      aspect: 'tall',
    });
    expect(JSON.parse(portrait.recs[0].body).ratio).toBe('720:1280');
  });

  it('pollJob parses RUNNING → pending and SUCCEEDED → completed with output[0]', async () => {
    const { ctx } = makeCtx((_url, _init, n) =>
      n === 1
        ? res({ status: 'RUNNING' })
        : res({ status: 'SUCCEEDED', output: ['https://cdn.runway/out.mp4'] }),
    );
    const adapter: any = runwayMediaModule.create(ctx as any);

    const pending = await adapter.pollJob('task-123', { apiKey: 'runway-key' });
    expect(pending.status).toBe('pending');

    const done = await adapter.pollJob('task-123', { apiKey: 'runway-key' });
    expect(done.status).toBe('completed');
    expect(done.artifactUrl).toBe('https://cdn.runway/out.mp4');
  });

  it('generateImage POSTs to /text_to_image and bounded-polls to completed', async () => {
    const { recs, ctx } = makeCtx((url) => {
      if (url.endsWith('/text_to_image')) return res({ id: 'img-1' });
      return res({ status: 'SUCCEEDED', output: ['https://cdn.runway/img.png'] });
    });
    const adapter: any = runwayMediaModule.create(ctx as any);
    const out = await adapter.generateImage('a sunset', { apiKey: 'runway-key', model: 'gen4_image' });
    expect(recs[0].url).toBe('https://api.dev.runwayml.com/v1/text_to_image');
    expect(out.image).toBe('https://cdn.runway/img.png');
  }, 15000);

  it('rejects unsupported audio/avatar and a missing key', async () => {
    const { ctx } = makeCtx(() => res({}));
    const adapter: any = runwayMediaModule.create(ctx as any);
    await expect(adapter.generateAudio('x', { apiKey: 'k' })).rejects.toThrow();
    await expect(adapter.generateAvatar('x', { apiKey: 'k' })).rejects.toThrow();
    await expect(adapter.generateVideo('x', { input: { promptImage: 'https://i/x.png' } })).rejects.toThrow(
      'API key is required',
    );
  });

  // 3.4 — a transient 5xx poll must THROW (lifecycle retries); a 4xx returns terminal failed.
  it('pollJob throws on a 503 (transient → retry)', async () => {
    const { ctx } = makeCtx(() => res('upstream down', false, 503));
    const adapter: any = runwayMediaModule.create(ctx as any);
    await expect(adapter.pollJob('task-1', { apiKey: 'runway-key' })).rejects.toThrow(/transient/);
  });

  it('pollJob returns terminal failed on a 400', async () => {
    const { ctx } = makeCtx(() => res('bad request', false, 400));
    const adapter: any = runwayMediaModule.create(ctx as any);
    const out = await adapter.pollJob('task-1', { apiKey: 'runway-key' });
    expect(out.status).toBe('failed');
  });

  it('pollJob returns failed (not throw) when the key is missing', async () => {
    const { ctx } = makeCtx(() => res({}));
    const adapter: any = runwayMediaModule.create(ctx as any);
    const out = await adapter.pollJob('task-1', {});
    expect(out.status).toBe('failed');
    expect(out.error).toMatch(/API key/);
  });
});

describe('runway media adapter testConnection', () => {
  it('GETs /v1/organization with Bearer + X-Runway-Version — 200 ok, 401 Invalid API key, 500 throws, missing key', async () => {
    const okCtx = makeCtx(() => res({ creditBalance: 100 }));
    const a1: any = runwayMediaModule.create(okCtx.ctx as any);
    expect(await a1.testConnection({ apiKey: 'runway-key' })).toEqual({ ok: true, message: 'Connection successful' });
    expect(okCtx.recs[0].url).toBe('https://api.dev.runwayml.com/v1/organization');
    expect(okCtx.recs[0].method).toBe('GET');
    expect(okCtx.recs[0].headers.Authorization).toBe('Bearer runway-key');
    expect(okCtx.recs[0].headers['X-Runway-Version']).toBe('2024-11-06');

    const bad = makeCtx(() => res('unauthorized', false, 401));
    const a2: any = runwayMediaModule.create(bad.ctx as any);
    expect(await a2.testConnection({ apiKey: 'wrong' })).toEqual({ ok: false, message: 'Invalid API key' });

    const err = makeCtx(() => res('boom', false, 500));
    const a3: any = runwayMediaModule.create(err.ctx as any);
    await expect(a3.testConnection({ apiKey: 'runway-key' })).rejects.toThrow(/connection test failed \(500\)/);

    const noKey = makeCtx(() => res({}));
    const a4: any = runwayMediaModule.create(noKey.ctx as any);
    expect(await a4.testConnection({})).toEqual({ ok: false, message: 'Runway API key is required' });
    expect(noKey.recs).toHaveLength(0);
  });
});

describe('runway video orientation', () => {
  it('maps the requested orientation to Runway pixel ratios and beats a stored ratio', async () => {
    const { recs, ctx } = makeCtx(() => res({ id: 'task-1' }));
    const adapter: any = runwayMediaModule.create(ctx as any);
    await adapter.generateVideo('p', {
      apiKey: 'runway-key', model: 'gen4_turbo', aspectRatio: '9:16',
      input: { promptImage: 'https://img/me.png', ratio: '1280:720' },
    });
    await adapter.generateVideo('p', {
      apiKey: 'runway-key', model: 'gen4_turbo', aspectRatio: '16:9',
      input: { promptImage: 'https://img/me.png', ratio: '720:1280' },
    });
    expect(JSON.parse(recs[0].body).ratio).toBe('720:1280');
    expect(JSON.parse(recs[1].body).ratio).toBe('1280:720');
  });

  it('keeps the 1280:720 default when no orientation is requested', async () => {
    const { recs, ctx } = makeCtx(() => res({ id: 'task-1' }));
    const adapter: any = runwayMediaModule.create(ctx as any);
    await adapter.generateVideo('p', {
      apiKey: 'runway-key', model: 'gen4_turbo',
      input: { promptImage: 'https://img/me.png' },
    });
    expect(JSON.parse(recs[0].body).ratio).toBe('1280:720');
  });
});
