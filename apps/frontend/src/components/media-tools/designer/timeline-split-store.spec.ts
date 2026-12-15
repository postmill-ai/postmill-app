import { describe, expect, it } from 'vitest';
import { createDesignerStore, type VideoClip, type VideoOutput } from './designer.store';
import { findTransitionWindows } from './video-preview';

const setup = (patch: Partial<VideoClip> = {}) => {
  const store = createDesignerStore();
  store.getState().setMode('video');
  const output = store.getState().doc.outputs[0] as VideoOutput;
  const trackId = output.tracks[0].id;
  store.getState().addClip(0, trackId, { id: 'clip', startMs: 200, endMs: 2200, ...patch });
  store.getState().setSelectedClip({ outputIndex: 0, trackId, clipId: 'clip' });
  return { store, trackId };
};

describe('splitClip guards', () => {
  it.each([0, 200, 250, 2150, 2200, 5000])('does not split or write history outside the valid interior (%sms)', (atMs) => {
    const { store, trackId } = setup();
    const before = store.getState().doc;
    const history = store.getState().history.length;
    store.getState().splitClip(0, trackId, 'clip', atMs);
    expect(store.getState().doc).toBe(before);
    expect(store.getState().history).toHaveLength(history);
    expect(store.getState().selectedClip?.clipId).toBe('clip');
  });

  it('selects the right half after a valid split', () => {
    const { store, trackId } = setup();
    store.getState().splitClip(0, trackId, 'clip', 1000);
    const output = store.getState().doc.outputs[0] as VideoOutput;
    expect(output.tracks[0].clips.map((clip) => [clip.startMs, clip.endMs])).toEqual([
      [200, 1000], [1000, 2200],
    ]);
    expect(store.getState().selectedClip?.clipId).toBe(output.tracks[0].clips[1].id);
    expect(store.getState().selectedClips).toEqual([
      { trackId, clipId: output.tracks[0].clips[1].id },
    ]);
  });

  it('applies constant speed when advancing the second half source window', () => {
    const { store, trackId } = setup({
      startMs: 0, endMs: 4000, trimInMs: 250, speed: 2,
    });
    store.getState().splitClip(0, trackId, 'clip', 1500);

    const [first, second] = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;
    expect(first.trimInMs).toBe(250);
    expect(second.trimInMs).toBe(3250);
  });

  it('mirrors trim ownership when splitting a reversed constant-speed clip', () => {
    const { store, trackId } = setup({
      startMs: 0, endMs: 4000, trimInMs: 250, speed: 2, reverse: true,
    });
    store.getState().splitClip(0, trackId, 'clip', 1500);

    const [first, second] = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;
    expect(first.trimInMs).toBe(5250);
    expect(second.trimInMs).toBe(250);
  });
});

describe('splitClip freeze tail', () => {
  const setupFrozen = () => {
    const store = createDesignerStore();
    store.getState().setMode('video');
    const output = store.getState().doc.outputs[0] as VideoOutput;
    const trackId = output.tracks[0].id;
    store.getState().addClip(0, trackId, {
      id: 'clip', startMs: 0, endMs: 4000, freezeAtMs: 2000,
    } as never);
    return { store, trackId };
  };
  const clipsOf = (store: ReturnType<typeof createDesignerStore>) =>
    (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;
  const effectiveEnd = (clip: { endMs: number; freezeAtMs?: number }) =>
    clip.endMs + (clip.freezeAtMs || 0);

  it('keeps the single authored hold on the second half', () => {
    const { store, trackId } = setupFrozen();
    store.getState().splitClip(0, trackId, 'clip', 2000);

    const [first, second] = clipsOf(store);
    expect(first.freezeAtMs).toBeUndefined();
    expect(second.freezeAtMs).toBe(2000);
    // The original content and its one hold are preserved end to end.
    expect([first.startMs, effectiveEnd(first), second.startMs, effectiveEnd(second)])
      .toEqual([0, 2000, 2000, 6000]);
    // No effective-interval overlap between the halves.
    expect(effectiveEnd(first)).toBeLessThanOrEqual(second.startMs);
  });

  it('does not duplicate the hold when the second half is split again', () => {
    const { store, trackId } = setupFrozen();
    store.getState().splitClip(0, trackId, 'clip', 2000);
    const right = clipsOf(store)[1];
    store.getState().splitClip(0, trackId, right.id, 3000);

    const [first, second, third] = clipsOf(store);
    expect(first.freezeAtMs).toBeUndefined();
    expect(second.freezeAtMs).toBeUndefined();
    expect(third.freezeAtMs).toBe(2000);
    expect(effectiveEnd(second)).toBeLessThanOrEqual(third.startMs);
    expect(effectiveEnd(third)).toBe(6000);
  });

  it('leaves a clip without a freeze tail unchanged', () => {
    const { store, trackId } = setup();
    store.getState().splitClip(0, trackId, 'clip', 1000);
    expect(clipsOf(store).map((clip) => clip.freezeAtMs)).toEqual([undefined, undefined]);
  });
});

const setupTransitionSequence = () => {
  const store = createDesignerStore();
  store.getState().setMode('video');
  const trackId = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].id;
  store.getState().addClip(0, trackId, {
    id: 'a', startMs: 0, endMs: 1000, src: 'a.mp4',
    transitionOut: { type: 'dissolve', durationMs: 300 },
  } as never);
  store.getState().addClip(0, trackId, {
    id: 'b', startMs: 1000, endMs: 3000, src: 'b.mp4',
    transitionIn: { type: 'fade', durationMs: 300 },
    transitionOut: { type: 'wipe', durationMs: 400, direction: 'left' },
  } as never);
  store.getState().addClip(0, trackId, {
    id: 'c', startMs: 3000, endMs: 4000, src: 'c.mp4',
    transitionIn: { type: 'wipe', durationMs: 400, direction: 'left' },
  } as never);
  return { store, trackId };
};

describe('splitClip transitions', () => {
  it('leaves the internal boundary a plain cut and keeps the external transitions', () => {
    const { store, trackId } = setupTransitionSequence();

    store.getState().splitClip(0, trackId, 'b', 2000);

    const track = (store.getState().doc.outputs[0] as VideoOutput).tracks[0];
    expect(track.clips).toHaveLength(4);
    const [a, first, second, c] = track.clips;
    expect(first.endMs).toBe(2000);
    expect(second.startMs).toBe(2000);

    // The two original outer boundaries keep their transitions…
    expect(a.transitionOut).toEqual({ type: 'dissolve', durationMs: 300 });
    expect(first.transitionIn).toEqual({ type: 'fade', durationMs: 300 });
    expect(second.transitionOut).toEqual({ type: 'wipe', durationMs: 400, direction: 'left' });
    expect(c.transitionIn).toEqual({ type: 'wipe', durationMs: 400, direction: 'left' });

    // …and the new internal boundary carries neither edge, so it is a cut.
    expect(first.transitionOut).toBeUndefined();
    expect(second.transitionIn).toBeUndefined();

    // The pairing the preview and the export share sees only the two original
    // boundaries — no window between the halves.
    expect(findTransitionWindows(track)).toEqual([
      expect.objectContaining({ fromClip: a, toClip: first }),
      expect.objectContaining({ fromClip: second, toClip: c }),
    ]);
  });

  it('clamps a preserved transition to the shortened half', () => {
    const store = createDesignerStore();
    store.getState().setMode('video');
    const trackId = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].id;
    store.getState().addClip(0, trackId, {
      id: 'clip', startMs: 0, endMs: 2000, src: 'clip.mp4',
      transitionIn: { type: 'fade', durationMs: 1800 },
    } as never);

    store.getState().splitClip(0, trackId, 'clip', 300);

    const [first] = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;
    expect(first.transitionIn).toEqual({ type: 'fade', durationMs: 300 });
  });

  it('drops an internal transition but keeps an outgoing one on a clip that only has that edge', () => {
    const store = createDesignerStore();
    store.getState().setMode('video');
    const trackId = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].id;
    store.getState().addClip(0, trackId, {
      id: 'clip', startMs: 0, endMs: 2000, src: 'clip.mp4',
      transitionOut: { type: 'zoom', durationMs: 500 },
    } as never);

    store.getState().splitClip(0, trackId, 'clip', 1000);

    const [first, second] = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;
    expect(first.transitionOut).toBeUndefined();
    expect(first.transitionIn).toBeUndefined();
    expect(second.transitionIn).toBeUndefined();
    expect(second.transitionOut).toEqual({ type: 'zoom', durationMs: 500 });
  });
});
