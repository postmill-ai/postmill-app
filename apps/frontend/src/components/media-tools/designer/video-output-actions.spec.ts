import { describe, expect, it } from 'vitest';
import { createDesignerStore, type VideoClip, type VideoOutput } from './designer.store';
import { commitCaptionClips, freezeFrameAt } from './video-output-actions';
import { findTransitionWindows, getClipVisualState } from './video-preview';
import {
  sourceTimeForClipTime,
  splitSpeedCurveForClip,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/speed-curve';

const videoStore = (patch: Partial<VideoClip> = {}) => {
  const store = createDesignerStore();
  store.getState().setMode('video');
  const trackId = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].id;
  store.getState().addClip(0, trackId, {
    id: 'source', startMs: 0, endMs: 4000, trimInMs: 250,
    src: 'https://example.com/video.mp4', x: 10, y: 20, width: 640, height: 360,
    ...patch,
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
    expect(output.tracks[0].clips[2]).toMatchObject({ startMs: 3500, endMs: 4000, trimInMs: 3750 });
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

  it('uses constant speed for the frozen source and resumed segment', () => {
    const { store, trackId } = videoStore({ speed: 2 });
    store.getState().setPlayhead(1500);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    const clips = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;
    expect(clips[0].trimInMs).toBe(250);
    expect(clips[1].trimInMs).toBe(3250);
    expect(clips[2].trimInMs).toBe(7250);
  });

  it('mirrors the frozen source and trim ownership for a reversed clip', () => {
    const { store, trackId } = videoStore({ speed: 2, reverse: true });
    store.getState().setPlayhead(1500);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    const clips = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;
    expect(clips[0].trimInMs).toBe(5250);
    expect(clips[1].trimInMs).toBe(5250);
    expect(clips[2].trimInMs).toBe(250);
  });

  it('preserves the source clip presentation on the held frame', () => {
    const { store, trackId } = videoStore({
      crop: { x: 10, y: 20, width: 300, height: 200 },
      fitMode: 'fill',
      focalPoint: { x: 0.25, y: 0.75 },
      filters: ['grayscale(1)'],
      maskSrc: '/files/mask.png',
      maskFileId: 'mask',
      maskEnabled: false,
      blendMode: 'multiply',
    });
    store.getState().setPlayhead(1500);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    expect((store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips[1]).toMatchObject({
      crop: { x: 10, y: 20, width: 300, height: 200 },
      fitMode: 'fill',
      focalPoint: { x: 0.25, y: 0.75 },
      filters: ['grayscale(1)'],
      maskSrc: '/files/mask.png',
      maskFileId: 'mask',
      maskEnabled: false,
      blendMode: 'multiply',
      speed: 0,
    });
  });

  it('holds the cut-time look without replaying fades or keyframes', () => {
    const { store, trackId } = videoStore({
      fadeInMs: 500,
      fadeOutMs: 500,
      transitionIn: { type: 'fade', durationMs: 100 },
      transitionOut: { type: 'fade', durationMs: 100 },
      speedCurve: [{ atMs: 0, speed: 1 }, { atMs: 1000, speed: 2 }],
      freezeAtMs: 250,
      keyframes: [
        { tMs: 0, props: { x: 0 } },
        { tMs: 3000, props: { x: 300 } },
      ],
    });
    store.getState().setPlayhead(1500);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    const hold = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips[1];
    expect(hold).toMatchObject({ x: 150, speed: 0 });
    expect(hold.keyframes).toBeUndefined();
    expect(hold.fadeInMs).toBeUndefined();
    expect(hold.fadeOutMs).toBeUndefined();
    expect(hold.transitionIn).toBeUndefined();
    expect(hold.transitionOut).toBeUndefined();
    expect(hold.speedCurve).toBeUndefined();
    expect(hold.freezeAtMs).toBeUndefined();
  });

  it('bakes the cut-time motion path into the held frame', () => {
    const { store, trackId } = videoStore({
      motionPath: {
        points: [{ x: 10, y: 20, tMs: 0 }, { x: 110, y: 220, tMs: 4000 }],
      },
    });
    store.getState().setPlayhead(1500);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    const hold = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips[1];
    expect(hold.x).toBeCloseTo(47.5);
    expect(hold.y).toBeCloseTo(95);
    expect(hold.motionPath).toBeUndefined();
  });

  it('splits the resumed curve at the resume point instead of the initial cut', () => {
    const speedCurve = [{ atMs: 0, speed: 1 }, { atMs: 1000, speed: 3 }];
    const original = { startMs: 0, endMs: 4000, trimInMs: 250, speedCurve };
    const { store, trackId } = videoStore({ speedCurve });
    store.getState().setPlayhead(1500);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    const second = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips[2];
    expect(second).toMatchObject({
      startMs: 3500,
      endMs: 4000,
      trimInMs: sourceTimeForClipTime(original, 3500),
      speedCurve: splitSpeedCurveForClip(original, 3500)!.second.speedCurve,
    });
  });

  it('resumes a reversed ramp at the source the original shows at the resume point', () => {
    const speedCurve = [{ atMs: 0, speed: 1 }, { atMs: 1000, speed: 3 }];
    const original = { startMs: 0, endMs: 4000, trimInMs: 250, speedCurve, reverse: true };
    const { store, trackId } = videoStore({ speedCurve, reverse: true });
    store.getState().setPlayhead(1500);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    const resumed = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips[2];
    expect(sourceTimeForClipTime(resumed, 0)).toBeCloseTo(sourceTimeForClipTime(original, 3500));
  });

  it('consumes the remaining tail without creating an invalid resumed segment', () => {
    const { store, trackId } = videoStore();
    const durationMs = (store.getState().doc.outputs[0] as VideoOutput).durationMs;
    store.getState().setPlayhead(3900);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    const output = store.getState().doc.outputs[0] as VideoOutput;
    expect(output.durationMs).toBe(durationMs);
    expect(output.tracks[0].clips).toHaveLength(2);
    expect(output.tracks[0].clips[0]).toMatchObject({ startMs: 0, endMs: 3900 });
    expect(output.tracks[0].clips[1]).toMatchObject({
      startMs: 3900, endMs: 4000, speed: 0, trimInMs: 4150,
    });
  });

  it('selects the inserted hold instead of leaving the primary on the removed clip', () => {
    const { store, trackId } = videoStore();
    store.getState().setPlayhead(1500);
    store.getState().setSelectedClip({ outputIndex: 0, trackId, clipId: 'source' });

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    const output = store.getState().doc.outputs[0] as VideoOutput;
    const hold = output.tracks[0].clips[1];
    // The inspector follows selectedClip, so it must name a live clip; the
    // original id was replaced by the split and no longer resolves.
    expect(store.getState().selectedClip).toEqual({
      outputIndex: 0, trackId, clipId: hold.id,
    });
    expect(store.getState().selectedClips).toEqual([{ trackId, clipId: hold.id }]);
    expect(
      output.tracks[0].clips.some((clip) => clip.id === store.getState().selectedClip?.clipId)
    ).toBe(true);
  });

  it('keeps the outgoing fade on the first part when no resumed half remains', () => {
    const { store, trackId } = videoStore();
    const transitionOut = { type: 'dissolve' as const, durationMs: 400 };
    store.getState().updateClip(0, trackId, 'source', { fadeOutMs: 400, transitionOut });
    store.getState().setPlayhead(3900);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    const clips = clipsOf(store);
    expect(clips).toHaveLength(2);
    const [first, hold] = clips;
    expect(first).toMatchObject({
      startMs: 0, endMs: 3900, fadeOutMs: 400, transitionOut,
    });
    expect(hold).toMatchObject({ startMs: 3900, endMs: 4000, speed: 0 });
    expect(getClipVisualState(first, 3800)?.props.opacity).toBeCloseTo(0.25);
  });

  it('leaves no seam transition when a both-edge clip near its end loses the hold', () => {
    const transitionIn = { type: 'fade' as const, durationMs: 400 };
    const transitionOut = { type: 'dissolve' as const, durationMs: 400 };

    for (const deleteHold of ['remove', 'ripple'] as const) {
      const { store, trackId } = videoStore();
      store.getState().updateClip(0, trackId, 'source', {
        fadeInMs: 400, fadeOutMs: 400, transitionIn, transitionOut,
      });
      store.getState().setPlayhead(3900);

      expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

      const clips = clipsOf(store);
      expect(clips).toHaveLength(2);
      const [first, hold] = clips;
      expect(first).toMatchObject({
        startMs: 0, endMs: 3900, fadeOutMs: 400, transitionOut,
      });
      expect(hold).toMatchObject({ startMs: 3900, endMs: 4000, speed: 0 });

      if (deleteHold === 'ripple') {
        store.getState().rippleDeleteClip(0, trackId, hold.id);
      } else {
        store.getState().removeClip(0, trackId, hold.id);
      }

      expect(clipsOf(store).map((clip) => clip.id)).toEqual([first.id]);
      const windows = findTransitionWindows(
        (store.getState().doc.outputs[0] as VideoOutput).tracks[0]
      );
      expect(windows).toEqual([]);
      expect(getClipVisualState(first, 3800)?.props.opacity).toBeCloseTo(0.25);
    }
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

  it('rejects Freeze Frame on a locked track without history changes', () => {
    const { store, trackId } = videoStore();
    store.getState().setPlayhead(1500);
    store.getState().setTrackLocked(0, trackId, true);
    const before = store.getState().doc;
    const historyLength = store.getState().history.length;

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(false);
    expect(store.getState().doc).toBe(before);
    expect(store.getState().history).toHaveLength(historyLength);
  });

  it('rejects Freeze Frame outside the clip without history changes', () => {
    const { store, trackId } = videoStore();
    store.getState().setPlayhead(4500);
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
