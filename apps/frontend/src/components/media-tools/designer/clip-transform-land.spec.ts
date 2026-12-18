import { describe, it, expect, vi } from 'vitest';
import { createDesignerStore, type VideoClip, type VideoOutput } from './designer.store';
import { beginClipMediaOperation, clipAt } from './clip-media';
import { landClipTransformArtifact } from './clip-transform';

const makeStore = () => {
  const store = createDesignerStore();
  store.getState().setMode('video');
  const output = store.getState().doc.outputs[0] as VideoOutput;
  const trackId = output.tracks[0].id;
  store.getState().addClip(0, trackId, {
    id: 'clip-1',
    startMs: 0,
    endMs: 4000,
    src: '/source.mp4',
    fileId: 'source-file',
  } as VideoClip);
  store.getState().addClip(0, trackId, {
    id: 'clip-2',
    startMs: 4000,
    endMs: 6000,
    src: '/second.mp4',
    fileId: 'second-file',
  } as VideoClip);
  return { store, trackId, target: { outputIndex: 0, trackId, clipId: 'clip-1' } };
};

const readClip = (store: ReturnType<typeof createDesignerStore>, trackId: string) =>
  (store.getState().doc.outputs[0] as VideoOutput).tracks
    .find((track) => track.id === trackId)!
    .clips.find((item) => item.id === 'clip-1')!;

const begin = (
  store: ReturnType<typeof createDesignerStore>,
  target: { outputIndex: number; trackId: string; clipId: string }
) => ({
  before: clipAt(store, target)!,
  operation: beginClipMediaOperation(store, target),
  designSession: store.getState().designSession,
});

describe('landClipTransformArtifact', () => {
  it('lands a whole-clip artifact and clears the old file reference', async () => {
    const { store, trackId, target } = makeStore();
    const probe = vi.fn();

    await expect(landClipTransformArtifact({
      ...begin(store, target),
      store,
      target,
      artifactUrl: '/uploads/whole.mp4',
      wholeClip: true,
      probe,
    })).resolves.toBe(true);

    expect(readClip(store, trackId)).toMatchObject({ src: '/uploads/whole.mp4' });
    expect(readClip(store, trackId).fileId).toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
  });

  it('does not let a whole-clip artifact overwrite a newer media source', async () => {
    const { store, trackId, target } = makeStore();
    const started = begin(store, target);
    store.getState().updateClipSilent(0, target.trackId, 'clip-1', {
      src: '/newer.mp4',
      fileId: 'newer-file',
    });

    await expect(landClipTransformArtifact({
      ...started,
      store,
      target,
      artifactUrl: '/uploads/stale.mp4',
      wholeClip: true,
      probe: vi.fn(),
    })).resolves.toBe(false);

    expect(readClip(store, trackId)).toMatchObject({
      src: '/newer.mp4',
      fileId: 'newer-file',
    });
  });

  it('re-times a segment result to the probed duration', async () => {
    const { store, trackId, target } = makeStore();

    await expect(landClipTransformArtifact({
      ...begin(store, target),
      store,
      target,
      artifactUrl: '/uploads/segment.mp4',
      wholeClip: false,
      probe: async () => ({ durationMs: 5000 }),
    })).resolves.toBe(true);

    expect(readClip(store, trackId)).toMatchObject({
      src: '/uploads/segment.mp4',
      fileId: undefined,
      trimInMs: 0,
      endMs: 5000,
    });
  });

  it('discards a segment artifact if the source changes while its probe is pending', async () => {
    const { store, trackId, target } = makeStore();
    const started = begin(store, target);
    let resolveProbe!: (value: { durationMs: number }) => void;
    const probe = vi.fn().mockReturnValue(new Promise<{ durationMs: number }>((resolve) => {
      resolveProbe = resolve;
    }));

    const pending = landClipTransformArtifact({
      ...started,
      store,
      target,
      artifactUrl: '/uploads/stale-segment.mp4',
      wholeClip: false,
      probe,
    });
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1));

    store.getState().updateClipSilent(0, target.trackId, 'clip-1', {
      src: '/newer.mp4',
      fileId: 'newer-file',
    });
    resolveProbe({ durationMs: 5000 });
    await expect(pending).resolves.toBe(false);

    expect(readClip(store, trackId)).toMatchObject({
      src: '/newer.mp4',
      fileId: 'newer-file',
      endMs: 4000,
    });
  });

  it('still lands a whole-clip result after an edit on another clip', async () => {
    const { store, trackId, target } = makeStore();
    const started = begin(store, target);
    store.getState().updateClipSilent(0, target.trackId, 'clip-2', { opacity: 0.5 });
    store.getState().pushHistory();

    await expect(landClipTransformArtifact({
      ...started,
      store,
      target,
      artifactUrl: '/uploads/whole.mp4',
      wholeClip: true,
      probe: vi.fn(),
    })).resolves.toBe(true);

    expect(readClip(store, trackId)).toMatchObject({ src: '/uploads/whole.mp4' });
    expect(readClip(store, trackId).fileId).toBeUndefined();
  });

  it('still lands and re-times a segment result after a trim of the same clip', async () => {
    const { store, trackId, target } = makeStore();
    const started = begin(store, target);
    store.getState().updateClipSilent(0, target.trackId, 'clip-1', { endMs: 3500 });
    store.getState().pushHistory();

    await expect(landClipTransformArtifact({
      ...started,
      store,
      target,
      artifactUrl: '/uploads/segment.mp4',
      wholeClip: false,
      probe: async () => ({ durationMs: 5000 }),
    })).resolves.toBe(true);

    expect(readClip(store, trackId)).toMatchObject({
      src: '/uploads/segment.mp4',
      fileId: undefined,
      endMs: 5000,
    });
  });

  it('discards a result after the design session changes', async () => {
    const { store, trackId, target } = makeStore();
    const started = begin(store, target);
    store.getState().loadDesign(store.getState().doc, 'design-copy', 'Copy');

    await expect(landClipTransformArtifact({
      ...started,
      store,
      target,
      artifactUrl: '/uploads/whole.mp4',
      wholeClip: true,
      probe: vi.fn(),
    })).resolves.toBe(false);

    expect(readClip(store, trackId)).toMatchObject({ src: '/source.mp4', fileId: 'source-file' });
  });

  it('discards a result after another operation starts on the same target', async () => {
    const { store, trackId, target } = makeStore();
    const started = begin(store, target);
    beginClipMediaOperation(store, target);

    await expect(landClipTransformArtifact({
      ...started,
      store,
      target,
      artifactUrl: '/uploads/whole.mp4',
      wholeClip: true,
      probe: vi.fn(),
    })).resolves.toBe(false);

    expect(readClip(store, trackId)).toMatchObject({ src: '/source.mp4', fileId: 'source-file' });
  });

  it('discards a segment artifact after the owner unmounts during the probe', async () => {
    const { store, trackId, target } = makeStore();

    await expect(landClipTransformArtifact({
      ...begin(store, target),
      store,
      target,
      artifactUrl: '/uploads/segment.mp4',
      wholeClip: false,
      probe: async () => ({ durationMs: 5000 }),
      isMounted: () => false,
    })).resolves.toBe(false);

    expect(readClip(store, trackId)).toMatchObject({
      src: '/source.mp4',
      fileId: 'source-file',
      endMs: 4000,
    });
  });
});
