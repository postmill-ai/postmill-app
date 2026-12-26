// UNVERIFIED vs live key: fixtures follow BeatAPI's Muse Image 2 and Muse Video 2 API references.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isProviderVerified } from '@postmill-ai/provider-kernel';
import { makeCtx, res } from '@postmill-ai/provider-kernel/testing/media-int-helpers';
import { beatapiMediaModule } from './media.adapter';

const auth = { credentials: { apiKey: 'fixture' } };
const id = 'task_0123456789abcdef0123456789abcdef';
const video = 'https://example.org/clip.mp4';
const image = 'https://example.org/still.png';
const queued = { data: { id, status: 'queued', poll_after_seconds: 6 } };
const failed = {
  data: { id, status: 'failed', error_code: 'processing_failed', error_message: 'private detail' },
};

function setup(...responses: ReturnType<typeof res>[]) {
  const { recs, ctx } = makeCtx((_, __, n) => responses[n - 1] || responses.at(-1));
  return { recs, adapter: beatapiMediaModule.create(ctx) };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('BeatAPI Media Studio', () => {
  it('stays beta and tests only the supplied key with a read-only request', async () => {
    const { recs, adapter } = setup(res({}), res('private detail', false, 401));
    expect(isProviderVerified('media', 'beatapi')).toBe(false);
    expect((await adapter.testConnection()).ok).toBe(false);
    expect((await adapter.testConnection(auth)).ok).toBe(true);
    expect((await adapter.testConnection(auth)).ok).toBe(false);
    expect(recs).toHaveLength(2);
    for (const req of recs) {
      expect(req).toMatchObject({
        method: 'GET',
        url: 'https://api.beatapi.io/v1/usage',
        headers: { Authorization: 'Bearer fixture' },
      });
    }
  });

  it('polls the original image task through throttling and returns the first artifact', async () => {
    vi.useFakeTimers();
    const { recs, adapter } = setup(
      res(queued, true, 201),
      res({}, false, 429),
      res({ data: { id, status: 'processing' } }),
      res({ data: { id, status: 'succeeded', output: { media: [{ url: image }] } } }),
    );
    const result = adapter.generateImage('Rain', {
      ...auth,
      aspect: 'tall',
      input: { resolution: '4K', images: 'ignored' },
    });
    await vi.advanceTimersByTimeAsync(5999);
    expect(recs).toHaveLength(1);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ multi: false, image });
    expect(recs[0]).toMatchObject({ method: 'POST', url: 'https://api.beatapi.io/v1/images/tasks' });
    expect(JSON.parse(recs[0].body)).toEqual({
      model: 'muse-image-2',
      prompt: 'Rain',
      aspect_ratio: '9:16',
    });
    expect(recs.slice(1).map((r) => r.method)).toEqual(['GET', 'GET', 'GET']);
  });

  it.each([
    [failed, /failed/i],
    [queued, /timed out/i],
  ] as const)('bounds image polling and stops on failure or timeout', async (last, message) => {
    vi.useFakeTimers();
    const { recs, adapter } = setup(res(queued), res(last));
    const rejection = expect(adapter.generateImage('Rain', auth)).rejects.toThrow(message);
    await vi.runAllTimersAsync();
    await rejection;
    expect(recs.filter((r) => r.method === 'POST')).toHaveLength(1);
    expect(recs.length).toBeLessThanOrEqual(51);
  });

  it('submits one text-only video, then polls by ID and prefers output.url', async () => {
    const { recs, adapter } = setup(
      res(queued, true, 201),
      res(queued),
      res({ data: { id, status: 'succeeded', output: { url: video } } }),
    );
    expect(await adapter.generateVideo('Rain', auth)).toEqual({ jobId: id });
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({
      method: 'POST',
      url: 'https://api.beatapi.io/v1/videos/tasks',
      headers: { Authorization: 'Bearer fixture', 'Content-Type': 'application/json' },
    });
    expect(JSON.parse(recs[0].body)).toEqual({
      model: 'muse-video-2',
      prompt: 'Rain',
      aspect_ratio: '16:9',
      duration: 10,
      generate_audio: true,
    });
    expect(await adapter.pollJob(id, auth)).toEqual({ status: 'pending' });
    expect(await adapter.pollJob(id, auth)).toEqual({ status: 'completed', artifactUrl: video });
    expect(recs[1]).toMatchObject({
      method: 'GET',
      url: 'https://api.beatapi.io/v1/tasks/task_0123456789abcdef0123456789abcdef',
      headers: { Authorization: 'Bearer fixture' },
    });
  });

  it('maps the picker and prefers a request source and orientation over defaults', async () => {
    const { recs, adapter } = setup(res(queued));
    const input = { reference_image: image, duration: 4, aspect_ratio: '21:9', generate_audio: false };
    await adapter.generateVideo('Animate @Image1', { ...auth, input });
    expect(JSON.parse(recs[0].body)).toEqual({
      model: 'muse-video-2',
      prompt: 'Animate @Image1',
      reference_images: [image],
      duration: 4,
      aspect_ratio: '21:9',
      generate_audio: false,
    });
    const sourceUrl = 'https://example.org/new.jpg';
    await adapter.generateVideo('Animate', {
      ...auth,
      input,
      sourceUrl,
      durationSeconds: 30,
      aspect: 'square',
    });
    expect(JSON.parse(recs[1].body)).toMatchObject({
      reference_images: [sourceUrl],
      duration: 30,
      aspect_ratio: '1:1',
    });
  });

  it('rejects invalid inputs and unsupported operations before any request', async () => {
    const { recs, adapter } = setup(res(queued));
    await expect(adapter.generateImage('Rain')).rejects.toThrow(/key/);
    await expect(adapter.generateImage(' ', auth)).rejects.toThrow(/prompt/);
    await expect(adapter.generateImage('Rain', { ...auth, aspectRatio: '21:9' })).rejects.toThrow(
      /ratio/,
    );
    await expect(adapter.generateVideo('Rain', { ...auth, model: 'unknown' })).rejects.toThrow(/model/);
    for (const durationSeconds of [3, 4.5, 31]) {
      await expect(adapter.generateVideo('Rain', { ...auth, durationSeconds })).rejects.toThrow(
        /duration/,
      );
    }
    await expect(
      adapter.generateVideo('Rain', { ...auth, sourceUrl: 'http://example.org' }),
    ).rejects.toThrow(/HTTPS/);
    await expect(adapter.generateAudio()).rejects.toThrow(/audio/);
    await expect(adapter.generateAvatar()).rejects.toThrow(/avatar/);
    expect((await adapter.pollJob('../usage', auth)).status).toBe('failed');
    expect(recs).toEqual([]);
  });

  it('handles terminal submissions without polling and never echoes moderation details', async () => {
    const { adapter, recs } = setup(
      res({ data: { ...failed.data, error_code: 'content_policy_violation' } }),
      res({ data: { id, status: 'succeeded', output: { url: video } } }),
    );
    await expect(adapter.generateVideo('Rain', auth)).rejects.toThrow(/Content policy/);
    expect(await adapter.generateVideo('Rain', auth)).toEqual({ jobId: id, artifactUrl: video });
    expect(recs.map((r) => r.method)).toEqual(['POST', 'POST']);
  });

  it('rejects mismatched task IDs and malformed or oversized replies', async () => {
    const { adapter } = setup(
      res({ data: { ...queued.data, id: 'task_abcdefghijklmnopqrstuvwxyz123456' } }),
      res({ data: { id: 'bad', status: 'queued' } }),
      res('x'.repeat(1024 * 1024 + 1)),
    );
    await expect(adapter.pollJob(id, auth)).rejects.toThrow(/unexpected task ID/);
    await expect(adapter.generateVideo('Rain', auth)).rejects.toThrow(/invalid task response/);
    await expect(adapter.pollJob(id, auth)).rejects.toThrow(/invalid task response/);
  });

  it('returns a terminal failure without polling when the API key is empty', async () => {
    const { adapter, recs } = setup(res(queued));
    await expect(adapter.pollJob(id, { credentials: { apiKey: '' } })).resolves.toEqual({
      status: 'failed',
      error: 'BeatAPI API key is required',
    });
    expect(recs).toEqual([]);
  });

  it.each([429, 503])('throws for retryable poll status %i', async (status) => {
    const { adapter } = setup(res('private detail', false, status));
    await expect(adapter.pollJob(id, auth)).rejects.toThrow(/BeatAPI/);
  });

  it('keeps provider details out of errors and rejects unusable output', async () => {
    const { adapter } = setup(
      res('private detail', false, 402),
      res('private detail', false, 404),
      res(failed),
      res({ data: { id, status: 'succeeded', output: { url: 'file:///invalid' } } }),
      res('private detail'),
    );
    await expect(adapter.generateVideo('Rain', auth)).rejects.toThrow(/^BeatAPI (?!.*private detail)/);
    for (let i = 0; i < 3; i++) {
      const result = await adapter.pollJob(id, auth);
      expect(result.status).toBe('failed');
      expect(result.error).not.toContain('private detail');
    }
    await expect(adapter.pollJob(id, auth)).rejects.toThrow(/invalid task response/);
  });
});
