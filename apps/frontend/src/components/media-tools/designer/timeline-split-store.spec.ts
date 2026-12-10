import { describe, expect, it } from 'vitest';
import { createDesignerStore, type VideoOutput } from './designer.store';

const setup = () => {
  const store = createDesignerStore();
  store.getState().setMode('video');
  const output = store.getState().doc.outputs[0] as VideoOutput;
  const trackId = output.tracks[0].id;
  store.getState().addClip(0, trackId, { id: 'clip', startMs: 200, endMs: 2200 });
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
});

describe('splitClip animation', () => {
  const splitAt = (atMs: number) => {
    const { store, trackId } = setup();
    store.getState().splitClip(0, trackId, 'clip', atMs);
    const [first, second] = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;
    return { first, second };
  };

  it('keeps each fade on the half that owns that edge of the clip', () => {
    const { store, trackId } = setup();
    store.getState().updateClip(0, trackId, 'clip', { fadeInMs: 300, fadeOutMs: 400 });
    store.getState().splitClip(0, trackId, 'clip', 1000);
    const [first, second] = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;

    // A copy on both halves would dip out and back in at the cut.
    expect(first.fadeInMs).toBe(300);
    expect(first.fadeOutMs).toBeUndefined();
    expect(second.fadeOutMs).toBe(400);
    expect(second.fadeInMs).toBeUndefined();
  });

  it('keeps only the keyframes inside each half and rebases the second half', () => {
    const { store, trackId } = setup();
    store.getState().updateClip(0, trackId, 'clip', {
      keyframes: [
        { tMs: 0, props: { opacity: 0 } },
        { tMs: 500, props: { opacity: 1 } },
        { tMs: 1200, props: { opacity: 0.5 } },
        { tMs: 1800, props: { opacity: 1 } },
      ],
    });
    store.getState().splitClip(0, trackId, 'clip', 1000); // 800ms into the clip
    const [first, second] = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;

    expect(first.keyframes?.map((frame) => [frame.tMs, frame.props.opacity])).toEqual([
      [0, 0], [500, 1],
    ]);
    expect(second.keyframes?.map((frame) => [frame.tMs, frame.props.opacity])).toEqual([
      [400, 0.5], [1000, 1],
    ]);
  });

  it('does not replay an entrance preset on the second half', () => {
    const { store, trackId } = setup();
    store.getState().updateClip(0, trackId, 'clip', {
      keyframes: [
        { tMs: 0, props: { opacity: 0 }, animationPreset: { name: 'Pop', category: 'entrance' } },
        { tMs: 600, props: { opacity: 1 }, animationPreset: { name: 'Pop', category: 'entrance' } },
      ],
    });
    store.getState().splitClip(0, trackId, 'clip', 400); // 200ms into the clip
    const [first, second] = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;

    expect(first.keyframes?.map((frame) => [frame.tMs, frame.props.opacity])).toEqual([[0, 0]]);
    // The 600ms entrance frame would otherwise fire again 400ms into the new half.
    expect(second.keyframes).toBeUndefined();
  });

  it('leaves clips without fades or keyframes unchanged by the split', () => {
    const { first, second } = splitAt(1000);
    expect(first.fadeInMs).toBeUndefined();
    expect(first.fadeOutMs).toBeUndefined();
    expect(first.keyframes).toBeUndefined();
    expect(second.fadeInMs).toBeUndefined();
    expect(second.fadeOutMs).toBeUndefined();
    expect(second.keyframes).toBeUndefined();
  });
});
