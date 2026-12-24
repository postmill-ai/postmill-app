import { describe, it, expect } from 'vitest';
import { makeCtx, res } from '@postmill-ai/provider-kernel/testing/media-int-helpers';
import { toapisMediaModule } from './media.adapter';

// UNVERIFIED vs live key: request/response shapes are taken from the published
// ToAPIs docs (POST /v1/images/generations, POST /v1/videos/generations, and the
// matching GET .../{task_id} status endpoints). No live generation was run.

describe('toapis media adapter (async image + video tasks)', () => {
  it('submits image generation to POST /v1/images/generations and bounded-polls to the result URL', async () => {
    const { recs, ctx } = makeCtx((url) => {
      if (url.endsWith('/v1/images/generations')) {
        return res({ id: 'task_img_abc123', object: 'generation.task', status: 'queued' });
      }
      return res({
        id: 'task_img_abc123',
        status: 'completed',
        result: { type: 'image', data: [{ url: 'https://files.toapis.com/generated/out.jpg' }] },
      });
    });
    const adapter: any = toapisMediaModule.create(ctx as any);

    const out = await adapter.generateImage('a cute panda', {
      apiKey: 'toapis-key',
      model: 'gpt-image-2',
      input: { size: '1:1', resolution: '1k' },
    });

    expect(recs[0].url).toBe('https://api.toapis.com/v1/images/generations');
    expect(recs[0].method).toBe('POST');
    expect(recs[0].headers.Authorization).toBe('Bearer toapis-key');
    const body = JSON.parse(recs[0].body);
    expect(body).toMatchObject({
      model: 'gpt-image-2',
      prompt: 'a cute panda',
      size: '1:1',
      resolution: '1k',
      n: 1,
    });
    expect(recs[1].url).toBe('https://api.toapis.com/v1/images/generations/task_img_abc123');
    expect(recs[1].method).toBe('GET');
    expect(out.image).toBe('https://files.toapis.com/generated/out.jpg');
  });

  it('maps a Postmill pixel size onto a ToAPIs aspect-ratio token', async () => {
    const { recs, ctx } = makeCtx((url) => {
      if (url.endsWith('/v1/images/generations')) return res({ id: 'img-size-1', status: 'queued' });
      return res({
        status: 'completed',
        result: { data: [{ url: 'https://files.toapis.com/generated/tall.jpg' }] },
      });
    });
    const adapter: any = toapisMediaModule.create(ctx as any);
    await adapter.generateImage('a tall poster', {
      apiKey: 'toapis-key',
      model: 'gpt-image-2',
      size: '1024x1536',
    });
    expect(JSON.parse(recs[0].body).size).toBe('2:3');
  });

  it('routes a source image into reference_images for image-to-image', async () => {
    const { recs, ctx } = makeCtx((url) => {
      if (url.endsWith('/v1/images/generations')) return res({ id: 'img-src-1', status: 'queued' });
      return res({
        status: 'completed',
        result: { data: [{ url: 'https://files.toapis.com/generated/edit.jpg' }] },
      });
    });
    const adapter: any = toapisMediaModule.create(ctx as any);
    await adapter.generateImage('make it cyberpunk', {
      apiKey: 'toapis-key',
      model: 'gpt-image-2',
      sourceUrl: 'https://cdn.example/source.png',
    });
    expect(JSON.parse(recs[0].body).reference_images).toEqual(['https://cdn.example/source.png']);
  });

  it('submits video generation to POST /v1/videos/generations and returns a namespaced job id', async () => {
    const { recs, ctx } = makeCtx(() =>
      res({ id: 'tsk_vid_xxx', object: 'generation.task', status: 'queued' }),
    );
    const adapter: any = toapisMediaModule.create(ctx as any);

    const sub = await adapter.generateVideo('waves on the shore', {
      apiKey: 'toapis-key',
      model: 'seedance-2',
      input: { duration: 5, aspect_ratio: '16:9', resolution: '720p' },
    });

    expect(sub.jobId).toBe('video:tsk_vid_xxx');
    expect(recs[0].url).toBe('https://api.toapis.com/v1/videos/generations');
    expect(recs[0].method).toBe('POST');
    expect(recs[0].headers.Authorization).toBe('Bearer toapis-key');
    expect(JSON.parse(recs[0].body)).toMatchObject({
      model: 'seedance-2',
      prompt: 'waves on the shore',
      duration: 5,
      aspect_ratio: '16:9',
      resolution: '720p',
    });
  });

  it('maps a source image onto seedance first_frame and other models onto image_urls', async () => {
    const seedance = makeCtx(() => res({ id: 'vid-1', status: 'queued' }));
    const seedanceAdapter: any = toapisMediaModule.create(seedance.ctx as any);
    await seedanceAdapter.generateVideo('animate', {
      apiKey: 'k',
      model: 'seedance-2',
      input: { image_url: 'https://cdn.example/frame.png' },
    });
    expect(JSON.parse(seedance.recs[0].body).image_with_roles).toEqual([
      { url: 'https://cdn.example/frame.png', role: 'first_frame' },
    ]);
    expect(JSON.parse(seedance.recs[0].body).image_url).toBeUndefined();

    const other = makeCtx(() => res({ id: 'vid-2', status: 'queued' }));
    const otherAdapter: any = toapisMediaModule.create(other.ctx as any);
    await otherAdapter.generateVideo('animate', {
      apiKey: 'k',
      model: 'kling-v3',
      sourceUrl: 'https://cdn.example/frame.png',
    });
    expect(JSON.parse(other.recs[0].body).image_urls).toEqual(['https://cdn.example/frame.png']);
  });

  it('pollJob reads GET /v1/videos/generations/{task_id} and maps pending/completed/failed', async () => {
    const pending = makeCtx(() => res({ status: 'in_progress', progress: 40 }));
    const pendingAdapter: any = toapisMediaModule.create(pending.ctx as any);
    expect((await pendingAdapter.pollJob('video:tsk_vid_xxx', { apiKey: 'k' })).status).toBe('pending');
    expect(pending.recs[0].url).toBe('https://api.toapis.com/v1/videos/generations/tsk_vid_xxx');

    const done = makeCtx(() =>
      res({
        status: 'completed',
        result: { type: 'video', data: [{ url: 'https://files.toapis.com/generated/out.mp4', format: 'mp4' }] },
      }),
    );
    const doneAdapter: any = toapisMediaModule.create(done.ctx as any);
    const completed = await doneAdapter.pollJob('video:tsk_vid_xxx', { apiKey: 'k' });
    expect(completed.status).toBe('completed');
    expect(completed.artifactUrl).toBe('https://files.toapis.com/generated/out.mp4');

    const failed = makeCtx(() =>
      res({ status: 'failed', error: { code: 'generation_failed', message: 'upstream rejected the prompt' } }),
    );
    const failedAdapter: any = toapisMediaModule.create(failed.ctx as any);
    const failedPoll = await failedAdapter.pollJob('video:tsk_vid_xxx', { apiKey: 'k' });
    expect(failedPoll.status).toBe('failed');
    expect(failedPoll.error).toMatch(/upstream rejected the prompt|ToAPIs/i);
  });

  it('2.1: a 503 on poll THROWS (transient); a 4xx or missing key is terminal failed', async () => {
    const transient = makeCtx(() => res('busy', false, 503));
    const transientAdapter: any = toapisMediaModule.create(transient.ctx as any);
    await expect(transientAdapter.pollJob('video:tsk_vid_xxx', { apiKey: 'k' })).rejects.toThrow(/transient/i);

    const four = makeCtx(() => res('bad', false, 400));
    const fourAdapter: any = toapisMediaModule.create(four.ctx as any);
    expect((await fourAdapter.pollJob('video:tsk_vid_xxx', { apiKey: 'k' })).status).toBe('failed');

    const nokey = makeCtx(() => res({}));
    const nokeyAdapter: any = toapisMediaModule.create(nokey.ctx as any);
    const missing = await nokeyAdapter.pollJob('video:tsk_vid_xxx', {});
    expect(missing.status).toBe('failed');
    expect(missing.error).toMatch(/key is required/);
  });

  it('listModels queries GET /v1/models?type= and testConnection uses the free models list', async () => {
    const models = makeCtx(() =>
      res({
        success: true,
        object: 'list',
        data: [{ id: 'gpt-image-2' }, { id: 'flux-2-pro' }],
      }),
    );
    const adapter: any = toapisMediaModule.create(models.ctx as any);
    const listed = await adapter.listModels('image', { apiKey: 'toapis-key' });
    expect(models.recs[0].url).toBe('https://api.toapis.com/v1/models?type=image');
    expect(listed).toEqual([
      { id: 'gpt-image-2', label: 'gpt-image-2' },
      { id: 'flux-2-pro', label: 'flux-2-pro' },
    ]);

    const probe = makeCtx(() => res({ success: true, data: [] }));
    const probeAdapter: any = toapisMediaModule.create(probe.ctx as any);
    expect(await probeAdapter.testConnection({ apiKey: 'toapis-key' })).toEqual({
      ok: true,
      message: 'Connection successful',
    });
    expect(probe.recs[0].url).toBe('https://api.toapis.com/v1/models?type=image');
  });

  it('rejects unsupported audio/avatar and a missing key', async () => {
    const { ctx } = makeCtx(() => res({}));
    const adapter: any = toapisMediaModule.create(ctx as any);
    await expect(adapter.generateAudio('x', { apiKey: 'k' })).rejects.toThrow();
    await expect(adapter.generateAvatar('x', { apiKey: 'k' })).rejects.toThrow();
    await expect(adapter.generateVideo('x', {})).rejects.toThrow('API key is required');
  });
});

describe('toapis video orientation', () => {
  it('applies the public aspect ratio on text-to-video and skips it when a source image is present', async () => {
    const { recs, ctx } = makeCtx(() => res({ id: 'vid-or', status: 'queued' }));
    const adapter: any = toapisMediaModule.create(ctx as any);

    expect(adapter.videoOrientationApplies({ model: 'seedance-2' })).toBe(true);
    expect(
      adapter.videoOrientationApplies({
        model: 'seedance-2',
        sourceUrl: 'https://cdn.example/frame.png',
      }),
    ).toBe(false);

    await adapter.generateVideo('p', {
      apiKey: 'k',
      model: 'seedance-2',
      aspectRatio: '9:16',
      input: { aspect_ratio: '16:9' },
    });
    expect(JSON.parse(recs[0].body).aspect_ratio).toBe('9:16');
  });
});
