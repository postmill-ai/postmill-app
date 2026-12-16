import { describe, expect, it } from 'vitest';
import { createDesignerStore, type VideoClip, type VideoOutput } from './designer.store';
import { commitCaptionClips, freezeFrameAt } from './video-output-actions';
import { findTransitionWindows, getClipVisualState } from './video-preview';
import {
  sourceTimeForClipTime,
  splitSpeedCurveForClip,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/speed-curve';
import { interpolateClipWithMotionPath } from '@postmill-ai/nestjs-libraries/media/designer-doc/motion-path';
import { captionWordStates } from '@postmill-ai/nestjs-libraries/media/designer-doc/caption-styles';
import { applyTextReveal, textRevealProgress } from '@postmill-ai/nestjs-libraries/media/designer-doc/text-reveal';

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

const timedStore = (trackType: 'text' | 'caption') => {
  const store = createDesignerStore();
  store.getState().setMode('video');
  store.getState().addTrack(0, trackType);
  const output = store.getState().doc.outputs[0] as VideoOutput;
  const trackId = output.tracks.find((track) => track.type === trackType)!.id;
  store.getState().addClip(0, trackId, { id: 'source', startMs: 0, endMs: 4000 });
  return { store, trackId };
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

  it('splits timed properties at both Freeze Frame boundaries', () => {
    const original: VideoClip = {
      id: 'source', startMs: 0, endMs: 4000, trimInMs: 250,
      src: 'https://example.com/video.mp4', x: 10, y: 20, width: 640, height: 360,
      fadeInMs: 300,
      fadeOutMs: 400,
      transitionIn: { type: 'fade', durationMs: 300 },
      transitionOut: { type: 'dissolve', durationMs: 400 },
      keyframes: [
        { tMs: 0, props: { x: 0, opacity: 0 } },
        { tMs: 2000, props: { x: 200, opacity: 1 } },
        { tMs: 4000, props: { x: 400, opacity: 0.5 } },
      ],
      motionPath: {
        points: [
          { x: 0, y: 0, tMs: 0 },
          { x: 100, y: 200, tMs: 4000 },
        ],
      },
    };
    const { store, trackId } = videoStore(original);
    store.getState().setPlayhead(1500);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    const [first, hold, resumed] = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;
    expect(first.keyframes?.map((frame) => frame.tMs)).toEqual([0, 1500]);
    expect(resumed.keyframes?.map((frame) => frame.tMs)).toEqual([0, 500]);
    expect(first.keyframes?.[1].props).toMatchObject({ x: 150, opacity: 0.75 });
    expect(resumed.keyframes?.[0].props).toMatchObject({ x: 350, opacity: 0.625 });
    expect(first.motionPath?.points.map((point) => point.tMs)).toEqual([0, 1500]);
    expect(resumed.motionPath).toMatchObject({
      timeOffsetMs: 3500,
      startDx: 87.5,
      startDy: 175,
    });
    expect(resumed.motionPath?.points.map((point) => point.tMs)).toEqual([3500, 4000]);
    expect(first).toMatchObject({ fadeInMs: 300, transitionIn: { type: 'fade' } });
    expect(first.fadeOutMs).toBeUndefined();
    expect(first.transitionOut).toBeUndefined();
    expect(resumed).toMatchObject({ fadeOutMs: 400, transitionOut: { type: 'dissolve' } });
    expect(resumed.fadeInMs).toBeUndefined();
    expect(resumed.transitionIn).toBeUndefined();
    expect(hold.keyframes).toBeUndefined();
    expect(hold.motionPath).toBeUndefined();

    for (const timeMs of [0, 500, 1000, 1499]) {
      const expected = interpolateClipWithMotionPath(original, timeMs);
      const actual = interpolateClipWithMotionPath(first, timeMs);
      expect(actual.x).toBeCloseTo(expected.x);
      expect(actual.opacity).toBeCloseTo(expected.opacity);
    }
    for (const timeMs of [3500, 3750, 4000]) {
      const expected = interpolateClipWithMotionPath(original, timeMs);
      const actual = interpolateClipWithMotionPath(resumed, timeMs - 3500);
      expect(actual.x).toBeCloseTo(expected.x);
      expect(actual.opacity).toBeCloseTo(expected.opacity);
    }
  });

  it('keeps manual boundary frames from overriding preset entrance, loop and exit props', () => {
    const base = { x: 10, y: 20, width: 640, height: 360, rotation: 0, fontSize: 16 };
    const preset = (
      name: string,
      category: 'entrance' | 'emphasis' | 'exit',
      loop = false
    ) => ({ name, category, ...(loop ? { loop: true } : {}), base });
    const original: VideoClip = {
      id: 'source', startMs: 0, endMs: 4000, trimInMs: 250,
      src: 'https://example.com/video.mp4', x: 10, y: 20, width: 640, height: 360,
      volume: 0.5,
      fadeInMs: 300,
      fadeOutMs: 400,
      keyframes: [
        { tMs: 0, props: { x: 40 } },
        { tMs: 3000, props: { x: 200 } },
        { tMs: 0, props: { opacity: 0 }, ease: 'easeOut', animationPreset: preset('Fade In', 'entrance') },
        { tMs: 600, props: { opacity: 1 }, ease: 'easeOut', animationPreset: preset('Fade In', 'entrance') },
        { tMs: 0, props: { width: 640, height: 360 }, ease: 'easeInOut', animationPreset: preset('Pulse', 'emphasis', true) },
        { tMs: 300, props: { width: 691.2, height: 388.8 }, ease: 'easeInOut', animationPreset: preset('Pulse', 'emphasis', true) },
        { tMs: 600, props: { width: 640, height: 360 }, ease: 'easeInOut', animationPreset: preset('Pulse', 'emphasis', true) },
        { tMs: 3500, props: { opacity: 1 }, ease: 'easeIn', animationPreset: preset('Fade Out', 'exit') },
        { tMs: 4000, props: { opacity: 0 }, ease: 'easeIn', animationPreset: preset('Fade Out', 'exit') },
      ],
    };
    const { store, trackId } = videoStore(original);
    store.getState().setPlayhead(400);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    const [first, , resumed] = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;
    // A boundary frame carries only the props its own group animates.
    expect(first.keyframes?.every((frame) => frame.props.volume === undefined)).toBe(true);
    expect(resumed.keyframes?.every((frame) => frame.props.volume === undefined)).toBe(true);
    expect(first.keyframes?.some((frame) => frame.animationPreset?.category === 'exit')).toBe(false);

    for (const timeMs of [0, 100, 200, 300, 399]) {
      const expected = interpolateClipWithMotionPath(original, timeMs);
      const actual = interpolateClipWithMotionPath(first, timeMs);
      expect(actual.x).toBeCloseTo(expected.x, 6);
      expect(actual.opacity).toBeCloseTo(expected.opacity, 6);
      expect(actual.width).toBeCloseTo(expected.width, 6);
    }
    for (const timeMs of [2400, 2500, 3000, 3500, 3900]) {
      const expected = interpolateClipWithMotionPath(original, timeMs);
      const actual = interpolateClipWithMotionPath(resumed, timeMs - 2400);
      expect(actual.x).toBeCloseTo(expected.x, 6);
      expect(actual.opacity).toBeCloseTo(expected.opacity, 6);
      expect(actual.width).toBeCloseTo(expected.width, 6);
    }
  });

  it('does not re-stretch an eased entrance across the freeze cut', () => {
    const base = { x: 10, y: 20, width: 640, height: 360, rotation: 0, fontSize: 16 };
    const original: VideoClip = {
      id: 'source', startMs: 0, endMs: 4000, trimInMs: 250,
      src: 'https://example.com/video.mp4', x: 10, y: 20, width: 640, height: 360,
      keyframes: [
        { tMs: 0, props: { opacity: 0 }, ease: 'easeOut', animationPreset: { name: 'Fade In', category: 'entrance', base } },
        { tMs: 400, props: { opacity: 1 }, ease: 'easeOut', animationPreset: { name: 'Fade In', category: 'entrance', base } },
      ],
    };
    const { store, trackId } = videoStore(original);
    store.getState().setPlayhead(200);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    const [first, , resumed] = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;
    for (const timeMs of [0, 50, 100, 150, 199]) {
      const expected = interpolateClipWithMotionPath(original, timeMs);
      const actual = interpolateClipWithMotionPath(first, timeMs);
      expect(actual.opacity).toBeCloseTo(expected.opacity, 6);
    }
    // The entrance finished long before the hold ended, so it must not replay.
    expect(resumed.keyframes).toBeUndefined();
    expect(interpolateClipWithMotionPath(resumed, 0).opacity).toBeCloseTo(
      interpolateClipWithMotionPath(original, 2200).opacity,
      6
    );
  });

  it('splits an entrance that is still running at the resume point', () => {
    const base = { x: 10, y: 20, width: 640, height: 360, rotation: 0, fontSize: 16 };
    const original: VideoClip = {
      id: 'source', startMs: 0, endMs: 4000, trimInMs: 250,
      src: 'https://example.com/video.mp4', x: 10, y: 20, width: 640, height: 360,
      keyframes: [
        { tMs: 0, props: { opacity: 0 }, ease: 'easeOut', animationPreset: { name: 'Fade In', category: 'entrance', base } },
        { tMs: 3000, props: { opacity: 1 }, ease: 'easeOut', animationPreset: { name: 'Fade In', category: 'entrance', base } },
      ],
    };
    const { store, trackId } = videoStore(original);
    store.getState().setPlayhead(500);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    const resumed = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips[2];
    expect(resumed.keyframes?.length).toBeGreaterThan(0);
    for (const timeMs of [2500, 2750, 3000, 3500]) {
      const expected = interpolateClipWithMotionPath(original, timeMs);
      const actual = interpolateClipWithMotionPath(resumed, timeMs - 2500);
      expect(actual.opacity).toBeCloseTo(expected.opacity, 6);
    }
  });

  it('splits eased manual segments without changing their curve', () => {
    const original: VideoClip = {
      id: 'source', startMs: 0, endMs: 4000, trimInMs: 250,
      src: 'https://example.com/video.mp4', x: 10, y: 20, width: 640, height: 360,
      keyframes: [
        { tMs: 0, props: { x: 0 }, ease: 'easeInOut' },
        { tMs: 2000, props: { x: 200 }, ease: 'easeInOut' },
        { tMs: 4000, props: { x: 400 }, ease: 'easeInOut' },
      ],
    };
    const { store, trackId } = videoStore(original);
    store.getState().setPlayhead(1500);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    const [first, , resumed] = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;
    // easeInOut changes curvature at its midpoint; the helper keeps each half exact.
    expect(first.keyframes?.some((frame) => frame.tMs === 1000)).toBe(true);
    for (let timeMs = 0; timeMs < 1500; timeMs += 50) {
      const expected = interpolateClipWithMotionPath(original, timeMs);
      const actual = interpolateClipWithMotionPath(first, timeMs);
      expect(actual.x).toBeCloseTo(expected.x, 6);
    }
    for (const timeMs of [3500, 3750, 4000]) {
      const expected = interpolateClipWithMotionPath(original, timeMs);
      const actual = interpolateClipWithMotionPath(resumed, timeMs - 3500);
      expect(actual.x).toBeCloseTo(expected.x, 6);
    }
  });

  it('keeps the outgoing fade and transition on the first part when a hold consumes the tail', () => {
    const { store, trackId } = videoStore({
      fadeOutMs: 400,
      transitionOut: { type: 'dissolve', durationMs: 400 },
    });
    store.getState().addClip(0, trackId, {
      id: 'next', startMs: 4000, endMs: 5000, trimInMs: 0,
      src: 'https://example.com/next.mp4', x: 10, y: 20, width: 640, height: 360,
      transitionIn: { type: 'dissolve', durationMs: 400 },
    });
    store.getState().setPlayhead(3000);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    const output = store.getState().doc.outputs[0] as VideoOutput;
    const [first, hold] = output.tracks[0].clips;
    expect(first.fadeOutMs).toBe(400);
    expect(first.transitionOut).toEqual({ type: 'dissolve', durationMs: 400 });
    expect(hold).toMatchObject({
      startMs: 3000,
      endMs: 4000,
      speed: 0,
      fadeOutMs: undefined,
      transitionOut: undefined,
    });
    expect(findTransitionWindows(output.tracks[0])).toEqual([]);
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

  it('holds a text reveal at the cut and resumes it on the continuation', () => {
    const { store, trackId } = timedStore('text');
    const text = '0123456789';
    const textReveal = { mode: 'chars' as const, durationMs: 4000 };
    store.getState().updateClip(0, trackId, 'source', { text, textReveal });
    store.getState().setPlayhead(1500);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);
    const [first, hold, resumed] = (store.getState().doc.outputs[0] as VideoOutput).tracks
      .find((track) => track.type === 'text')!.clips;
    expect(first).toMatchObject({ startMs: 0, endMs: 1500 });
    expect(hold).toMatchObject({ startMs: 1500, endMs: 3500, speed: 0 });
    expect(resumed).toMatchObject({ startMs: 3500, endMs: 4000 });

    for (const ms of [0, 100, 500, 1499]) {
      expect(applyTextReveal(text, first.textReveal, ms, 1500)).toBe(
        applyTextReveal(text, textReveal, ms, 4000)
      );
    }

    // A speed-0 hold samples timed text at 0 + wordsOffsetMs, so the reveal
    // stays exactly at the cut's progress for the whole hold.
    const cutProgress = textRevealProgress(textReveal, 1500, 4000);
    expect(hold.textReveal?.offsetMs).toBe(1500);
    expect(textRevealProgress(hold.textReveal!, 0, hold.endMs - hold.startMs)).toBe(cutProgress);
    expect(resumed.textReveal?.offsetMs).toBe(3500);
    for (const ms of [0, 100, 250, 499]) {
      expect(applyTextReveal(text, resumed.textReveal, ms, 500)).toBe(
        applyTextReveal(text, textReveal, 3500 + ms, 4000)
      );
    }
  });

  it('holds caption states at the cut and resumes their timing', () => {
    const { store, trackId } = timedStore('caption');
    const style = { preset: 'karaoke' as const };
    const words = [
      { word: 'before', startMs: 0, endMs: 600 },
      { word: 'at-cut', startMs: 1200, endMs: 1900 },
      { word: 'after', startMs: 2800, endMs: 3400 },
    ];
    store.getState().updateClip(0, trackId, 'source', {
      text: 'before at-cut after',
      words,
      captionStyle: style,
    });
    store.getState().setPlayhead(1500);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);
    const [first, hold, resumed] = (store.getState().doc.outputs[0] as VideoOutput).tracks
      .find((track) => track.type === 'caption')!.clips;

    // Words stay identical (the line never reflows); the elapsed time rides
    // the clip-local offset, and the hold samples it at 0 + offset like the
    // renderers do.
    expect(first.words).toEqual(words);
    expect(first.wordsOffsetMs).toBeUndefined();
    expect(hold.words).toEqual(words);
    expect(hold.wordsOffsetMs).toBe(1500);
    expect(resumed.words).toEqual(words);
    expect(resumed.wordsOffsetMs).toBe(3500);

    expect(captionWordStates(hold.words!, hold.wordsOffsetMs!, style)).toEqual(
      captionWordStates(words, 1500, style)
    );
    for (const ms of [0, 250, 499]) {
      expect(captionWordStates(resumed.words!, ms + resumed.wordsOffsetMs!, style)).toEqual(
        captionWordStates(words, 3500 + ms, style)
      );
    }
  });
});
