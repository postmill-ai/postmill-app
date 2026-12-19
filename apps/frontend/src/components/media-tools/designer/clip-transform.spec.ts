import { describe, it, expect, vi } from 'vitest';
import { runClipTransformRequest, VIDEO_BG_REMOVAL_MODELS } from './clip-transform';
import { createDesignerStore, type VideoClip, type VideoOutput } from './designer.store';
import {
  clipSourceFingerprint,
  timelineTargetSourceFields,
} from './timeline-job-reattach';
import { MODEL_ALLOWLIST } from '@postmill-ai/nestjs-libraries/media/replicate-studio/replicate-catalog.allowlist';

const makeStore = (src?: string) => {
  const store = createDesignerStore();
  store.getState().setMode('video');
  const output = store.getState().doc.outputs[0] as VideoOutput;
  const trackId = output.tracks[0].id;
  store.getState().addClip(0, trackId, {
    id: 'clip-1',
    startMs: 0,
    endMs: 4000,
    src,
  } as VideoClip);
  return { store, trackId, target: { outputIndex: 0, trackId, clipId: 'clip-1' } };
};

const makeMockStore = (
  clip: { src?: string } | undefined,
  track: Record<string, unknown> = {},
) => {
  const updateClipSilent = vi.fn().mockReturnValue(true);
  const pushHistory = vi.fn();
  const store = {
    getState: () => ({
      doc: {
        outputs: [
          { tracks: [{ id: 'track-1', ...track, clips: clip ? [{ id: 'clip-1', ...clip }] : [] }] },
        ],
      },
      updateClipSilent,
      pushHistory,
    }),
  };
  // The runner only touches getState/updateClipSilent/pushHistory — a partial
  // store stands in for the zustand api.
  return { store: store as never, updateClipSilent, pushHistory };
};

const clip = (store: ReturnType<typeof createDesignerStore>, trackId: string) =>
  (store.getState().doc.outputs[0] as VideoOutput).tracks
    .find((track) => track.id === trackId)!
    .clips.find((item) => item.id === 'clip-1')!;

const translate = (_key: string, fallback: string) => fallback;
const okJson = (body: unknown) => ({ ok: true, json: async () => body }) as Response;

const baseOptions = () => ({
  endpoint: '/media/remove-video-background',
  translate,
  toaster: { show: vi.fn() },
  isMounted: () => true,
});

describe('VIDEO_BG_REMOVAL_MODELS', () => {
  it('stays on the backend video-background allowlist (the API 400s anything else)', () => {
    const allowlist = MODEL_ALLOWLIST['video-background'] || [];
    expect(allowlist).toContain(VIDEO_BG_REMOVAL_MODELS.white);
    expect(allowlist).toContain(VIDEO_BG_REMOVAL_MODELS.green);
  });
});

describe('runClipTransformRequest', () => {
  it('POSTs the body (incl. the model choice) and swaps the clip src when the API returns an artifact path', async () => {
    const { store, trackId, target } = makeStore('https://x/clip.mp4');
    const fetch = vi.fn().mockResolvedValue(okJson({ id: '/uploads/nobg.mp4' }));
    const { toaster } = baseOptions();

    await runClipTransformRequest({
      ...baseOptions(),
      toaster,
      store,
      target,
      fetch,
      body: { videoUrl: 'https://x/clip.mp4', model: VIDEO_BG_REMOVAL_MODELS.white },
    });

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      '/media/remove-video-background',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ videoUrl: 'https://x/clip.mp4', model: 'lucataco/rembg-video' }),
      }),
    );
    expect(clip(store, trackId)).toMatchObject({ src: '/uploads/nobg.mp4' });
    expect(clip(store, trackId).fileId).toBeUndefined();
    expect(toaster.show).not.toHaveBeenCalled();
  });

  it('records the originating source identity on a timeline-targeted transform', async () => {
    const { store, trackId, target } = makeStore('https://x/clip.mp4');
    store.getState().updateClipSilent(0, trackId, 'clip-1', { fileId: 'file-old' });
    store.getState().pushHistory();
    store.getState().loadDesign(store.getState().doc, 'design-a', 'A');
    const fetch = vi.fn().mockResolvedValue(okJson({ id: '/uploads/nobg.mp4' }));

    await runClipTransformRequest({
      ...baseOptions(),
      store,
      target,
      fetch,
      body: { videoUrl: 'https://x/clip.mp4', model: VIDEO_BG_REMOVAL_MODELS.white },
    });

    const requestInit = fetch.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(String(requestInit.body));
    expect(body.designId).toBe('design-a');
    expect(body.designTarget).toEqual({
      kind: 'clip',
      outputIndex: 0,
      trackId,
      clipId: 'clip-1',
      ...timelineTargetSourceFields({ src: 'https://x/clip.mp4', fileId: 'file-old' }),
    });
    expect(body.designTarget.sourceFingerprint).toBe(
      clipSourceFingerprint({ src: 'https://x/clip.mp4', fileId: 'file-old' })
    );
  });

  it('polls /media/jobs/:id and swaps the clip src on completion', async () => {
    const { store, trackId, target } = makeStore('https://x/clip.mp4');
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(okJson({ id: 'job-1' }))
      .mockResolvedValueOnce(okJson({ status: 'completed', artifactUrl: '/uploads/done.mp4' }));

    await runClipTransformRequest({
      ...baseOptions(),
      store,
      target,
      fetch,
      body: { videoUrl: 'https://x/clip.mp4' },
    });

    expect(fetch).toHaveBeenNthCalledWith(2, '/media/jobs/job-1');
    expect(clip(store, trackId)).toMatchObject({ src: '/uploads/done.mp4' });
    expect(clip(store, trackId).fileId).toBeUndefined();
  });

  it('toasts and leaves the clip alone when the POST fails', async () => {
    const { store, trackId, target } = makeStore('https://x/clip.mp4');
    const fetch = vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) } as Response);
    const toaster = { show: vi.fn() };

    await runClipTransformRequest({
      ...baseOptions(),
      store,
      target,
      fetch,
      toaster,
      body: { videoUrl: 'https://x/clip.mp4' },
    });

    expect(toaster.show).toHaveBeenCalledWith('Transform failed', 'warning');
    expect(clip(store, trackId).src).toBe('https://x/clip.mp4');
  });

  it('does not commit a history entry when the clip write is rejected', async () => {
    const { store, updateClipSilent, pushHistory } = makeMockStore({ src: 'https://x/clip.mp4' });
    updateClipSilent.mockReturnValue(false);
    const fetch = vi.fn().mockResolvedValue(okJson({ id: '/uploads/nobg.mp4' }));

    await runClipTransformRequest({
      ...baseOptions(),
      store,
      target: { outputIndex: 0, trackId: 'track-1', clipId: 'clip-1' },
      fetch,
      body: { videoUrl: 'https://x/clip.mp4' },
    });

    expect(updateClipSilent).toHaveBeenCalled();
    expect(pushHistory).not.toHaveBeenCalled();
  });

  it('refuses to run when the clip has no source', async () => {
    const { store, target } = makeStore(undefined);
    const fetch = vi.fn();
    const toaster = { show: vi.fn() };

    await runClipTransformRequest({
      ...baseOptions(),
      store,
      target,
      fetch,
      toaster,
      body: { videoUrl: '' },
    });

    expect(toaster.show).toHaveBeenCalledWith('Selected clip has no source', 'warning');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not let an older immediate artifact overwrite a newer media source', async () => {
    const { store, trackId, target } = makeStore('https://x/clip.mp4');
    const historyLength = store.getState().history.length;
    let resolveArtifact!: (value: Response) => void;
    const fetch = vi.fn().mockReturnValue(new Promise<Response>((resolve) => {
      resolveArtifact = resolve;
    }));
    const toaster = { show: vi.fn() };

    const pending = runClipTransformRequest({
      ...baseOptions(),
      store,
      target,
      fetch,
      toaster,
      body: { videoUrl: 'https://x/clip.mp4' },
    });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));

    store.getState().updateClipSilent(0, target.trackId, 'clip-1', {
      src: '/uploads/newer.mp4',
      fileId: 'newer-file',
    });
    resolveArtifact(okJson({ id: '/uploads/stale.mp4' }));
    await pending;

    expect(clip(store, trackId)).toMatchObject({
      src: '/uploads/newer.mp4',
      fileId: 'newer-file',
    });
    expect(store.getState().history).toHaveLength(historyLength);
    expect(toaster.show).not.toHaveBeenCalled();
  });

  it('does not let a slow polled result overwrite a newer media source', async () => {
    const { store, trackId, target } = makeStore('https://x/clip.mp4');
    const historyLength = store.getState().history.length;
    let resolvePoll!: (value: Response) => void;
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(okJson({ id: 'job-1' }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => {
        resolvePoll = resolve;
      }));

    const pending = runClipTransformRequest({
      ...baseOptions(),
      store,
      target,
      fetch,
      body: { videoUrl: 'https://x/clip.mp4' },
    });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));

    store.getState().updateClipSilent(0, target.trackId, 'clip-1', {
      src: '/uploads/newer.mp4',
      fileId: 'newer-file',
    });
    resolvePoll(okJson({ status: 'completed', artifactUrl: '/uploads/stale.mp4' }));
    await pending;

    expect(clip(store, trackId)).toMatchObject({
      src: '/uploads/newer.mp4',
      fileId: 'newer-file',
    });
    expect(store.getState().history).toHaveLength(historyLength);
  });

  it('does not let an older transform overwrite a newer transform result', async () => {
    const { store, target } = makeStore('https://x/clip.mp4');
    let resolveFirst!: (value: Response) => void;
    const firstFetch = vi.fn().mockReturnValue(new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    }));

    const first = runClipTransformRequest({
      ...baseOptions(),
      store,
      target,
      fetch: firstFetch,
      body: { videoUrl: 'https://x/clip.mp4' },
    });
    await vi.waitFor(() => expect(firstFetch).toHaveBeenCalledTimes(1));

    const secondFetch = vi.fn().mockResolvedValue(okJson({ id: '/uploads/newer.mp4' }));
    await runClipTransformRequest({
      ...baseOptions(),
      store,
      target,
      fetch: secondFetch,
      body: { videoUrl: 'https://x/clip.mp4' },
    });
    expect(clip(store, target.trackId).src).toBe('/uploads/newer.mp4');

    resolveFirst(okJson({ id: '/uploads/older.mp4' }));
    await first;

    expect(clip(store, target.trackId).src).toBe('/uploads/newer.mp4');
  });

  it('lands a polled result after an unrelated edit elsewhere in the document', async () => {
    const { store, trackId, target } = makeStore('https://x/clip.mp4');
    store.getState().addClip(0, trackId, {
      id: 'clip-2',
      startMs: 4000,
      endMs: 8000,
      src: 'https://x/clip-2.mp4',
    } as VideoClip);
    let resolvePoll!: (value: Response) => void;
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(okJson({ id: 'job-1' }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => {
        resolvePoll = resolve;
      }));

    const pending = runClipTransformRequest({
      ...baseOptions(),
      store,
      target,
      fetch,
      body: { videoUrl: 'https://x/clip.mp4' },
    });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));

    store.getState().updateClipSilent(0, trackId, 'clip-2', { opacity: 0.5 });
    store.getState().pushHistory();
    resolvePoll(okJson({ status: 'completed', artifactUrl: '/uploads/done.mp4' }));
    await pending;

    expect(clip(store, trackId).src).toBe('/uploads/done.mp4');
  });

  it('lands a polled result after the target clip timing is trimmed', async () => {
    const { store, trackId, target } = makeStore('https://x/clip.mp4');
    let resolvePoll!: (value: Response) => void;
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(okJson({ id: 'job-1' }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => {
        resolvePoll = resolve;
      }));

    const pending = runClipTransformRequest({
      ...baseOptions(),
      store,
      target,
      fetch,
      body: { videoUrl: 'https://x/clip.mp4' },
    });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));

    store.getState().updateClipSilent(0, trackId, 'clip-1', { endMs: 3500 });
    store.getState().pushHistory();
    resolvePoll(okJson({ status: 'completed', artifactUrl: '/uploads/done.mp4' }));
    await pending;

    expect(clip(store, trackId)).toMatchObject({ src: '/uploads/done.mp4', endMs: 3500 });
  });

  it('discards a polled result after another design is loaded', async () => {
    const { store, trackId, target } = makeStore('https://x/clip.mp4');
    let resolvePoll!: (value: Response) => void;
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(okJson({ id: 'job-1' }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => {
        resolvePoll = resolve;
      }));

    const pending = runClipTransformRequest({
      ...baseOptions(),
      store,
      target,
      fetch,
      body: { videoUrl: 'https://x/clip.mp4' },
    });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));

    store.getState().loadDesign(store.getState().doc, 'design-copy', 'Copy');
    resolvePoll(okJson({ status: 'completed', artifactUrl: '/uploads/done.mp4' }));
    await pending;

    expect(clip(store, trackId).src).toBe('https://x/clip.mp4');
  });
});
