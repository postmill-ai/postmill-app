import { describe, expect, it } from 'vitest';
import { createDesignerStore, type VideoClip, type VideoOutput } from './designer.store';
import { commitCaptionClips, freezeFrameAt } from './video-output-actions';
import { findTransitionWindows } from './video-preview';

const videoStore = () => {
  const store = createDesignerStore();
  store.getState().setMode('video');
  const trackId = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].id;
  store.getState().addClip(0, trackId, {
    id: 'source', startMs: 0, endMs: 4000, trimInMs: 250,
    src: 'https://example.com/video.mp4', x: 10, y: 20, width: 640, height: 360,
  });
  return { store, trackId };
};

// A → B → C, with B carrying both edges. Freezing B at 2500 into it splits it;
// the inserted hold sits between the two resumed parts.
const transitionedStore = () => {
  const store = createDesignerStore();
  store.getState().setMode('video');
  store.getState().setVideoDuration(0, 16000);
  const trackId = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].id;
  const base = {
    trimInMs: 0, src: 'https://example.com/video.mp4', x: 0, y: 0, width: 640, height: 360,
  };
  const fade = { type: 'fade' as const, durationMs: 400 };
  const dissolve = { type: 'dissolve' as const, durationMs: 400 };
  store.getState().addClip(0, trackId, {
    ...base, id: 'a', startMs: 0, endMs: 4000, transitionOut: dissolve,
  });
  store.getState().addClip(0, trackId, {
    ...base, id: 'b', startMs: 4000, endMs: 10000,
    transitionIn: fade, transitionOut: dissolve,
  });
  store.getState().addClip(0, trackId, {
    ...base, id: 'c', startMs: 10000, endMs: 14000, transitionIn: fade,
  });
  return { store, trackId };
};

const clipsOf = (store: ReturnType<typeof createDesignerStore>) =>
  (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;

const freezeAndFindParts = (store: ReturnType<typeof createDesignerStore>, trackId: string) => {
  store.getState().setPlayhead(6500);
  expect(freezeFrameAt(store, 0, trackId, 'b')).toBe(true);
  const [before, first, hold, resumed, after] = clipsOf(store);
  expect(hold).toMatchObject({ startMs: 6500, endMs: 8500, speed: 0 });
  return { before, first, hold, resumed, after };
};

describe('video output actions', () => {
  it('splits a Freeze Frame with source-time geometry and one undoable commit', () => {
    const { store, trackId } = videoStore();
    store.getState().setPlayhead(1500);
    const historyLength = store.getState().history.length;

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    const output = store.getState().doc.outputs[0] as VideoOutput;
    expect(output.tracks[0].clips).toHaveLength(3);
    expect(output.tracks[0].clips[0]).toMatchObject({ startMs: 0, endMs: 1500 });
    expect(output.tracks[0].clips[1]).toMatchObject({
      startMs: 1500, endMs: 3500, speed: 0, trimInMs: 1750,
      x: 10, y: 20, width: 640, height: 360,
    });
    expect(output.tracks[0].clips[2]).toMatchObject({ startMs: 3500, trimInMs: 1750 });
    expect(store.getState().history).toHaveLength(historyLength + 1);

    store.getState().undo();
    expect((store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips).toHaveLength(1);
  });

  it('keeps only the external transition on each resumed Freeze Frame part', () => {
    const { store, trackId } = transitionedStore();
    const { first, resumed } = freezeAndFindParts(store, trackId);

    expect(first.transitionIn).toEqual({ type: 'fade', durationMs: 400 });
    expect(first.transitionOut).toBeUndefined();
    expect(resumed.transitionIn).toBeUndefined();
    expect(resumed.transitionOut).toEqual({ type: 'dissolve', durationMs: 400 });
  });

  it('leaves a plain cut at the Freeze Frame seam after deleting the hold', () => {
    const { store, trackId } = transitionedStore();
    const { before, first, hold, resumed, after } = freezeAndFindParts(store, trackId);

    store.getState().removeClip(0, trackId, hold.id);

    expect(clipsOf(store).map((clip) => clip.id)).toEqual([
      before.id, first.id, resumed.id, after.id,
    ]);
    expect(findTransitionWindows(
      (store.getState().doc.outputs[0] as VideoOutput).tracks[0]
    ).map((window) => [window.fromClip.id, window.toClip.id])).toEqual([
      [before.id, first.id],
      [resumed.id, after.id],
    ]);
  });

  it('leaves a plain cut at the Freeze Frame seam after ripple-deleting the hold', () => {
    const { store, trackId } = transitionedStore();
    const { before, first, hold, resumed, after } = freezeAndFindParts(store, trackId);

    store.getState().rippleDeleteClip(0, trackId, hold.id);

    const clips = clipsOf(store);
    expect(clips.map((clip) => clip.id)).toEqual([
      before.id, first.id, resumed.id, after.id,
    ]);
    expect(clips[2]).toMatchObject({ startMs: 6500, endMs: 8000 });
    expect(findTransitionWindows(
      (store.getState().doc.outputs[0] as VideoOutput).tracks[0]
    ).map((window) => [window.fromClip.id, window.toClip.id])).toEqual([
      [before.id, first.id],
      [resumed.id, after.id],
    ]);
  });

  it('rejects Freeze Frame on a frozen output without history changes', () => {
    const { store, trackId } = videoStore();
    store.getState().setPlayhead(1500);
    store.getState().setOutputFrozen(0, true);
    const before = store.getState().doc;
    const historyLength = store.getState().history.length;

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(false);
    expect(store.getState().doc).toBe(before);
    expect(store.getState().history).toHaveLength(historyLength);
  });

  it('commits and rejects caption batches through the same guarded action', () => {
    const { store } = videoStore();
    const clips = [{ id: 'caption', startMs: 0, endMs: 1000, text: 'Caption' }] as VideoClip[];
    const historyLength = store.getState().history.length;

    expect(commitCaptionClips(store, 0, clips)).toBe(true);
    let output = store.getState().doc.outputs[0] as VideoOutput;
    expect(output.tracks.find((track) => track.type === 'caption')?.clips[0].text).toBe('Caption');
    expect(store.getState().history).toHaveLength(historyLength + 1);

    store.getState().setOutputFrozen(0, true);
    const before = store.getState().doc;
    const frozenHistoryLength = store.getState().history.length;
    expect(commitCaptionClips(store, 0, [{ ...clips[0], id: 'blocked', text: 'Blocked' }])).toBe(false);
    output = store.getState().doc.outputs[0] as VideoOutput;
    expect(store.getState().doc).toBe(before);
    expect(store.getState().history).toHaveLength(frozenHistoryLength);
  });
});
