import { describe, it, expect, vi, beforeEach } from 'vitest';

// The Vercel Gateway adapter talks to the AI SDK directly; every other adapter uses
// the injected SafeFetchPort below. Mock only the two symbols that adapter imports.
const gatewayMock = vi.hoisted(() => ({
  experimentalGenerateVideo: vi.fn(),
}));

vi.mock('ai', () => ({
  createGateway: () => ({ video: (model: string) => ({ model }) }),
  experimental_generateVideo: gatewayMock.experimentalGenerateVideo,
}));

import falModules from '@postmill-ai/provider-fal';
import qwenModules from '@postmill-ai/provider-qwen';
import wanModules from '@postmill-ai/provider-wan';
import klingModules from '@postmill-ai/provider-kling';
import lumaModules from '@postmill-ai/provider-luma';
import ltxModules from '@postmill-ai/provider-ltx';
import higgsfieldModules from '@postmill-ai/provider-higgsfield';
import togetheraiModules from '@postmill-ai/provider-togetherai';
import siliconflowModules from '@postmill-ai/provider-siliconflow';
import gatewayModules from '@postmill-ai/provider-gateway';
import elevenlabsModules from '@postmill-ai/provider-elevenlabs';
import reelfarmModules from '@postmill-ai/provider-reelfarm';
import genviralModules from '@postmill-ai/provider-genviral';
import deepinfraModules from '@postmill-ai/provider-deepinfra';

// KAN-1248 — AiMediaService passes the current request's image as `sourceUrl`
// while saved org defaults travel separately as `input` (which can never contain
// media inputs). Every provider selectable for image-to-video must place that
// source in its native field instead of silently running text-to-video.
const SOURCE = 'https://cdn.example.test/source.png';

interface MediaAdapterLike {
  generateVideo(prompt: string, options?: Record<string, unknown>): Promise<unknown>;
}

const mediaAdapter = (modules: any[], fetch?: unknown): MediaAdapterLike => {
  const mod = modules.find((m) => m.manifest?.domain === 'media');
  if (!mod) throw new Error('media provider module missing');
  return mod.create({ fetch } as never) as MediaAdapterLike;
};

const okJson = (body: unknown) => ({
  ok: true,
  status: 200,
  headers: { get: () => 'application/json' },
  json: async () => body,
  text: async () => JSON.stringify(body),
});

const okImage = () => ({
  ok: true,
  status: 200,
  headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'image/png' : null) },
  arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
  json: async () => ({}),
  text: async () => '',
});

// Route the source-image download (ElevenLabs/SiliconFlow inline it) separately
// from the provider submission.
const makeFetch = (response: unknown, sourceUrl?: string) =>
  vi.fn(async (url: string, _init?: unknown) =>
    sourceUrl && String(url) === sourceUrl ? okImage() : okJson(response),
  );

const lastCall = (fetchMock: ReturnType<typeof makeFetch>) =>
  fetchMock.mock.calls[fetchMock.mock.calls.length - 1];

const lastBody = (fetchMock: ReturnType<typeof makeFetch>) => {
  const call = lastCall(fetchMock);
  return JSON.parse((call[1] as { body: string }).body);
};

const lastUrl = (fetchMock: ReturnType<typeof makeFetch>) => String(lastCall(fetchMock)[0]);

describe('image-to-video adapters carry the request source into the native field', () => {
  beforeEach(() => {
    gatewayMock.experimentalGenerateVideo.mockReset();
    gatewayMock.experimentalGenerateVideo.mockResolvedValue({
      videos: [{ base64: Buffer.from('video').toString('base64'), mediaType: 'video/mp4' }],
    });
  });

  it('fal maps sourceUrl to image_url', async () => {
    const fetchMock = makeFetch({ request_id: 'r' });
    const adapter = mediaAdapter(falModules, fetchMock);

    await adapter.generateVideo('animate', {
      credentials: { apiKey: 'k' },
      model: 'fal-ai/kling-video/v2.5-turbo/pro/image-to-video',
      sourceUrl: SOURCE,
    });

    expect(lastBody(fetchMock).image_url).toBe(SOURCE);
  });

  it('fal defaults to an image-to-video model when a source arrives without a model', async () => {
    const fetchMock = makeFetch({ request_id: 'r' });
    const adapter = mediaAdapter(falModules, fetchMock);

    await adapter.generateVideo('animate', {
      credentials: { apiKey: 'k' },
      sourceUrl: SOURCE,
    });

    expect(lastUrl(fetchMock)).toContain(
      'fal-ai/kling-video/v2.5-turbo/pro/image-to-video',
    );
    expect(lastBody(fetchMock).image_url).toBe(SOURCE);
  });

  it('qwen maps sourceUrl to img_url and defaults to the i2v model', async () => {
    const fetchMock = makeFetch({ output: { task_id: 't' } });
    const adapter = mediaAdapter(qwenModules, fetchMock);

    await adapter.generateVideo('animate', {
      credentials: { apiKey: 'k' },
      sourceUrl: SOURCE,
    });

    const body = lastBody(fetchMock);
    expect(body.model).toBe('wan2.2-i2v-plus');
    expect(body.input.img_url).toBe(SOURCE);
  });

  it('wan maps sourceUrl to img_url and defaults to the i2v model', async () => {
    const fetchMock = makeFetch({ output: { task_id: 't' } });
    const adapter = mediaAdapter(wanModules, fetchMock);

    await adapter.generateVideo('animate', {
      credentials: { apiKey: 'k' },
      sourceUrl: SOURCE,
    });

    const body = lastBody(fetchMock);
    expect(body.model).toBe('wan2.2-i2v-plus');
    expect(body.input.img_url).toBe(SOURCE);
  });

  it('kling maps sourceUrl to first_frame and selects the image-to-video endpoint', async () => {
    const fetchMock = makeFetch({ code: 0, data: { id: 't' } });
    const adapter = mediaAdapter(klingModules, fetchMock);

    await adapter.generateVideo('animate', {
      credentials: { apiKey: 'k' },
      model: 'kling-3.0-turbo',
      sourceUrl: SOURCE,
    });

    expect(lastUrl(fetchMock)).toContain('/image-to-video/');
    expect(lastBody(fetchMock).contents).toEqual(
      expect.arrayContaining([{ type: 'first_frame', url: SOURCE }]),
    );
  });

  it('luma maps sourceUrl to the start keyframe', async () => {
    const fetchMock = makeFetch({ id: 'g' });
    const adapter = mediaAdapter(lumaModules, fetchMock);

    await adapter.generateVideo('animate', {
      credentials: { apiKey: 'k' },
      model: 'ray-2',
      sourceUrl: SOURCE,
    });

    expect(lastBody(fetchMock).keyframes).toEqual({ frame0: { type: 'image', url: SOURCE } });
  });

  it('ltx maps sourceUrl to image_uri and selects image-to-video', async () => {
    const fetchMock = makeFetch({ id: 'j' });
    const adapter = mediaAdapter(ltxModules, fetchMock);

    await adapter.generateVideo('animate', {
      credentials: { apiKey: 'k' },
      model: 'ltx-2-3-pro',
      sourceUrl: SOURCE,
    });

    expect(lastUrl(fetchMock)).toContain('/v2/image-to-video');
    expect(lastBody(fetchMock).image_uri).toBe(SOURCE);
  });

  it('higgsfield maps sourceUrl to input_images', async () => {
    const fetchMock = makeFetch({ request_id: 'r' });
    const adapter = mediaAdapter(higgsfieldModules, fetchMock);

    await adapter.generateVideo('animate', {
      credentials: { keyId: 'id', keySecret: 'secret' },
      model: 'dop-standard',
      sourceUrl: SOURCE,
    });

    expect(lastBody(fetchMock).input_images).toEqual([{ type: 'image_url', image_url: SOURCE }]);
  });

  it('together ai maps sourceUrl to media.frame_images', async () => {
    const fetchMock = makeFetch({ id: 'v' });
    const adapter = mediaAdapter(togetheraiModules, fetchMock);

    await adapter.generateVideo('animate', {
      credentials: { apiKey: 'k' },
      model: 'together/wan',
      sourceUrl: SOURCE,
    });

    expect(lastBody(fetchMock).media).toEqual({ frame_images: [SOURCE] });
  });

  it('siliconflow maps sourceUrl to the base64 image field', async () => {
    const fetchMock = makeFetch({ requestId: 'r' }, SOURCE);
    const adapter = mediaAdapter(siliconflowModules, fetchMock);

    await adapter.generateVideo('animate', {
      credentials: { apiKey: 'k' },
      model: 'Wan-AI/Wan2.2-I2V-A14B',
      sourceUrl: SOURCE,
    });

    expect(lastBody(fetchMock).image).toBe('data:image/png;base64,AQID');
  });

  it('gateway maps sourceUrl into the structured image prompt', async () => {
    const adapter = mediaAdapter(gatewayModules, undefined);

    await adapter.generateVideo('animate', {
      credentials: { apiKey: 'k' },
      model: 'google/veo-3.1',
      sourceUrl: SOURCE,
    });

    expect(gatewayMock.experimentalGenerateVideo).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: { image: SOURCE, text: 'animate' } }),
    );
  });

  it('elevenlabs maps sourceUrl to the inline start_frame', async () => {
    const fetchMock = makeFetch({ id: 'f' }, SOURCE);
    const adapter = mediaAdapter(elevenlabsModules, fetchMock);

    await adapter.generateVideo('animate', {
      credentials: { apiKey: 'k' },
      model: 'veo-3.1-fast-generate-001',
      sourceUrl: SOURCE,
    });

    expect(lastBody(fetchMock).start_frame).toEqual({
      type: 'inline_base64',
      content_base64: 'AQID',
      mime_type: 'image/png',
    });
  });

  it('reel.farm maps sourceUrl to the background image array', async () => {
    const fetchMock = makeFetch({ slideshow_id: 1 });
    const adapter = mediaAdapter(reelfarmModules, fetchMock);

    await adapter.generateVideo('animate', {
      credentials: { apiKey: 'k' },
      sourceUrl: SOURCE,
    });

    expect(lastBody(fetchMock).images).toEqual([SOURCE]);
  });

  it('genviral maps sourceUrl to the top-level image_url', async () => {
    const fetchMock = makeFetch({ data: { video_id: 'v' } });
    const adapter = mediaAdapter(genviralModules, fetchMock);

    await adapter.generateVideo('animate', {
      credentials: { apiKey: 'k' },
      model: 'seedance-1',
      sourceUrl: SOURCE,
    });

    expect(lastBody(fetchMock).image_url).toBe(SOURCE);
  });

  it('deepinfra maps sourceUrl to the native image_url input', async () => {
    const fetchMock = makeFetch({ video_url: 'https://cdn.example.test/out.mp4' });
    const adapter = mediaAdapter(deepinfraModules, fetchMock);

    await adapter.generateVideo('animate', {
      credentials: { apiKey: 'k' },
      model: 'deepinfra/video',
      sourceUrl: SOURCE,
    });

    expect(lastBody(fetchMock).image_url).toBe(SOURCE);
  });

  it('prefers the current request source over a stale saved input field', async () => {
    const fetchMock = makeFetch({ id: 'j' });
    const adapter = mediaAdapter(ltxModules, fetchMock);

    await adapter.generateVideo('animate', {
      credentials: { apiKey: 'k' },
      model: 'ltx-2-3-pro',
      sourceUrl: SOURCE,
      input: { image_uri: 'https://cdn.example.test/stale.png' },
    });

    expect(lastBody(fetchMock).image_uri).toBe(SOURCE);
  });

  it('still accepts the studio path where the image already rides input.image_uri', async () => {
    const fetchMock = makeFetch({ id: 'j' });
    const adapter = mediaAdapter(ltxModules, fetchMock);

    await adapter.generateVideo('animate', {
      credentials: { apiKey: 'k' },
      model: 'ltx-2-3-pro',
      input: { image_uri: 'https://cdn.example.test/studio.png' },
    });

    expect(lastUrl(fetchMock)).toContain('/v2/image-to-video');
    expect(lastBody(fetchMock).image_uri).toBe('https://cdn.example.test/studio.png');
  });
});
