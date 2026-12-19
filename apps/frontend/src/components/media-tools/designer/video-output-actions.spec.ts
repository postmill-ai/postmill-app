import { describe, expect, it, vi } from 'vitest';
import { MAX_VIDEO_DURATION_MS } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.limits';
import { createDesignerStore, type VideoClip, type VideoOutput } from './designer.store';
import { commitCaptionClips, freezeFrameAt } from './video-output-actions';
import { applyRemoteDoc, deepClone } from './collaboration';
import {
  sourceTimeForClipTime,
  splitSpeedCurveForClip,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/speed-curve';
import { interpolateClipWithMotionPath } from '@postmill-ai/nestjs-libraries/media/designer-doc/motion-path';
import { findTransitionWindows, getClipVisualState } from './video-preview';
import { captionWordStates } from '@postmill-ai/nestjs-libraries/media/designer-doc/caption-styles';
import { applyTextReveal, textRevealProgress } from '@postmill-ai/nestjs-libraries/media/designer-doc/text-reveal';
import { timelineBeats } from './beat-sync';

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

const freezeAt = (
  store: ReturnType<typeof videoStore>['store'],
  trackId: string,
  playheadMs: number
) => {
  store.getState().setPlayhead(playheadMs);
  expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);
  return (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;
};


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
    expect(output.tracks[0].clips[2]).toMatchObject({ startMs: 3500, endMs: 6000, trimInMs: 1750 });
    expect(store.getState().history).toHaveLength(historyLength + 1);

    store.getState().undo();
    expect((store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips).toHaveLength(1);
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
    expect(resumed.keyframes?.map((frame) => frame.tMs)).toEqual([0, 500, 2500]);
    expect(first.keyframes?.[1].props).toMatchObject({ x: 150, opacity: 0.75 });
    expect(resumed.keyframes?.[0].props).toMatchObject({ x: 150, opacity: 0.75 });
    expect(first.motionPath?.points.map((point) => point.tMs)).toEqual([0, 1500]);
    expect(resumed.motionPath).toMatchObject({
      timeOffsetMs: 1500,
      startDx: 37.5,
      startDy: 75,
    });
    expect(resumed.motionPath?.points.map((point) => point.tMs)).toEqual([1500, 4000]);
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
    for (const timeMs of [1500, 2000, 3000, 4000]) {
      const expected = interpolateClipWithMotionPath(original, timeMs);
      const actual = interpolateClipWithMotionPath(resumed, timeMs - 1500);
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
    for (const timeMs of [400, 500, 1000, 1500, 1900, 3000, 3900]) {
      const expected = interpolateClipWithMotionPath(original, timeMs);
      const actual = interpolateClipWithMotionPath(resumed, timeMs - 400);
      expect(actual.x).toBeCloseTo(expected.x, 6);
      expect(actual.opacity).toBeCloseTo(expected.opacity, 6);
      expect(actual.width).toBeCloseTo(expected.width, 6);
    }
  });

  it('continues a running entrance from the cut instead of replaying it on the resumed half', () => {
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
    // The resumed half starts at the cut and continues the entrance in phase;
    // it must not replay from zero or stretch across the hold.
    expect(resumed.keyframes?.length).toBeGreaterThan(0);
    for (const timeMs of [200, 250, 300, 350, 400, 1000, 4000]) {
      const expected = interpolateClipWithMotionPath(original, timeMs);
      const actual = interpolateClipWithMotionPath(resumed, timeMs - 200);
      expect(actual.opacity).toBeCloseTo(expected.opacity, 6);
    }
  });

  it('continues an entrance that is still running at the cut', () => {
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
    for (const timeMs of [500, 750, 1000, 1500, 3000, 4000]) {
      const expected = interpolateClipWithMotionPath(original, timeMs);
      const actual = interpolateClipWithMotionPath(resumed, timeMs - 500);
      expect(actual.opacity).toBeCloseTo(expected.opacity, 6);
    }
  });

  it('resumes a looping emphasis at the phase the hold froze', () => {
    const base = { x: 10, y: 20, width: 640, height: 360, rotation: 0, fontSize: 16 };
    const pulse = { name: 'Pulse', category: 'emphasis' as const, loop: true, base };
    const original: VideoClip = {
      id: 'source', startMs: 0, endMs: 4000, trimInMs: 250,
      src: 'https://example.com/video.mp4', x: 10, y: 20, width: 640, height: 360,
      keyframes: [
        { tMs: 0, props: { width: 640, height: 360 }, ease: 'easeInOut', animationPreset: pulse },
        { tMs: 300, props: { width: 691.2, height: 388.8 }, ease: 'easeInOut', animationPreset: pulse },
        { tMs: 600, props: { width: 640, height: 360 }, ease: 'easeInOut', animationPreset: pulse },
      ],
    };
    const { store, trackId } = videoStore(original);
    store.getState().setPlayhead(500);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    const resumed = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips[2];
    for (let timeMs = 500; timeMs <= 4000; timeMs += 50) {
      const expected = interpolateClipWithMotionPath(original, timeMs);
      const actual = interpolateClipWithMotionPath(resumed, timeMs - 500);
      expect(actual.width).toBeCloseTo(expected.width, 6);
      expect(actual.height).toBeCloseTo(expected.height, 6);
    }
  });

  it('keeps a finished entrance and an unstarted exit that still set the opacity', () => {
    const base = { x: 10, y: 20, width: 640, height: 360, rotation: 0, fontSize: 16 };
    const freeze = (keyframes: VideoClip['keyframes']) => {
      const { store, trackId } = videoStore({ opacity: 0.6, keyframes });
      store.getState().setPlayhead(1000);
      expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);
      return (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;
    };

    const entranceClip: VideoClip = {
      id: 'source', startMs: 0, endMs: 4000, trimInMs: 250,
      src: 'https://example.com/video.mp4', x: 10, y: 20, width: 640, height: 360,
      opacity: 0.6,
      keyframes: [
        { tMs: 0, props: { opacity: 0 }, ease: 'easeOut', animationPreset: { name: 'Pop', category: 'entrance', base } },
        { tMs: 400, props: { opacity: 1 }, ease: 'easeOut', animationPreset: { name: 'Pop', category: 'entrance', base } },
      ],
    };
    const [entranceFirst, , entranceResumed] = freeze(entranceClip.keyframes);
    for (let timeMs = 0; timeMs < 1000; timeMs += 50) {
      const expected = interpolateClipWithMotionPath(entranceClip, timeMs);
      const actual = interpolateClipWithMotionPath(entranceFirst, timeMs);
      expect(actual.opacity).toBeCloseTo(expected.opacity, 6);
    }
    for (let timeMs = 1000; timeMs <= 4000; timeMs += 50) {
      const expected = interpolateClipWithMotionPath(entranceClip, timeMs);
      const actual = interpolateClipWithMotionPath(entranceResumed, timeMs - 1000);
      expect(actual.opacity).toBeCloseTo(expected.opacity, 6);
    }

    const exitClip: VideoClip = {
      id: 'source', startMs: 0, endMs: 4000, trimInMs: 250,
      src: 'https://example.com/video.mp4', x: 10, y: 20, width: 640, height: 360,
      opacity: 0.6,
      keyframes: [
        { tMs: 3500, props: { opacity: 1 }, ease: 'easeIn', animationPreset: { name: 'Fade Out', category: 'exit', base } },
        { tMs: 4000, props: { opacity: 0 }, ease: 'easeIn', animationPreset: { name: 'Fade Out', category: 'exit', base } },
      ],
    };
    const [exitFirst, , exitResumed] = freeze(exitClip.keyframes);
    for (let timeMs = 0; timeMs < 1000; timeMs += 50) {
      const expected = interpolateClipWithMotionPath(exitClip, timeMs);
      const actual = interpolateClipWithMotionPath(exitFirst, timeMs);
      expect(actual.opacity).toBeCloseTo(expected.opacity, 6);
    }
    for (let timeMs = 1000; timeMs <= 4000; timeMs += 50) {
      const expected = interpolateClipWithMotionPath(exitClip, timeMs);
      const actual = interpolateClipWithMotionPath(exitResumed, timeMs - 1000);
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
    for (const timeMs of [1500, 1750, 2000, 3000, 4000]) {
      const expected = interpolateClipWithMotionPath(original, timeMs);
      const actual = interpolateClipWithMotionPath(resumed, timeMs - 1500);
      expect(actual.x).toBeCloseTo(expected.x, 6);
    }
  });

  it('moves the outgoing fade and transition to the resumed half', () => {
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
    const [first, hold, resumed, next] = output.tracks[0].clips;
    expect(first.fadeOutMs).toBeUndefined();
    expect(first.transitionOut).toBeUndefined();
    expect(hold).toMatchObject({ startMs: 3000, endMs: 5000, speed: 0 });
    expect(hold.fadeOutMs).toBeUndefined();
    expect(hold.transitionOut).toBeUndefined();
    expect(resumed).toMatchObject({
      startMs: 5000,
      endMs: 6000,
      fadeOutMs: 400,
      transitionOut: { type: 'dissolve', durationMs: 400 },
    });
    expect(next).toMatchObject({ startMs: 6000, endMs: 7000 });
    expect(findTransitionWindows(output.tracks[0]).map((window) => [
      window.startMs,
      window.endMs,
    ])).toEqual([[5600, 6000]]);
  });

  it('resumes with the curve split at the cut', () => {
    const speedCurve = [{ atMs: 0, speed: 1 }, { atMs: 1000, speed: 3 }];
    const original = { startMs: 0, endMs: 4000, trimInMs: 250, speedCurve };
    const { store, trackId } = videoStore({ speedCurve });
    store.getState().setPlayhead(1500);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    const second = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips[2];
    expect(second).toMatchObject({
      startMs: 3500,
      endMs: 6000,
      trimInMs: sourceTimeForClipTime(original, 1500),
      speedCurve: splitSpeedCurveForClip(original, 1500)!.second.speedCurve,
    });
    expect(sourceTimeForClipTime(second, 2500)).toBeCloseTo(
      sourceTimeForClipTime(original, 4000),
      6
    );
  });

  it('resumes a reversed ramp at the source the original shows at the cut', () => {
    const speedCurve = [{ atMs: 0, speed: 1 }, { atMs: 1000, speed: 3 }];
    const original = { startMs: 0, endMs: 4000, trimInMs: 250, speedCurve, reverse: true };
    const { store, trackId } = videoStore({ speedCurve, reverse: true });
    store.getState().setPlayhead(1500);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    const resumed = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips[2];
    expect(sourceTimeForClipTime(resumed, 0)).toBeCloseTo(sourceTimeForClipTime(original, 1500));
    expect(sourceTimeForClipTime(resumed, 2500)).toBeCloseTo(
      sourceTimeForClipTime(original, 4000)
    );
  });

  it('inserts the hold near the end and keeps the remaining tail', () => {
    const { store, trackId } = videoStore();
    store.getState().setVideoDuration(0, 4000);
    store.getState().setPlayhead(3900);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    const output = store.getState().doc.outputs[0] as VideoOutput;
    expect(output.durationMs).toBe(6000);
    expect(output.tracks[0].clips).toHaveLength(3);
    expect(output.tracks[0].clips[0]).toMatchObject({ startMs: 0, endMs: 3900 });
    expect(output.tracks[0].clips[1]).toMatchObject({
      startMs: 3900, endMs: 5900, speed: 0, trimInMs: 4150,
    });
    expect(output.tracks[0].clips[2]).toMatchObject({
      startMs: 5900, endMs: 6000, trimInMs: 4150,
    });
  });

  it('grows the output duration when the hold pushes past the current end', () => {
    const { store, trackId } = videoStore();
    store.getState().setVideoDuration(0, 4000);
    store.getState().setPlayhead(3000);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    const output = store.getState().doc.outputs[0] as VideoOutput;
    expect(output.durationMs).toBe(6000);
    expect(output.tracks[0].clips[2]).toMatchObject({ startMs: 5000, endMs: 6000 });
  });

  it('inserts the hold at the ticket cuts without inverting or truncating the resumed half', () => {
    for (const cut of [1000, 3000]) {
      const { store, trackId } = videoStore();
      store.getState().setVideoDuration(0, 4000);
      store.getState().setPlayhead(cut);
      const original = { startMs: 0, endMs: 4000, trimInMs: 250 };

      expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

      const output = store.getState().doc.outputs[0] as VideoOutput;
      const [first, hold, resumed] = output.tracks[0].clips;
      // The ticket's repro: [0,4000] cut at 3000 or 1000 must not produce an
      // inverted resumed interval or drop the source between the cut and the end.
      expect(first).toMatchObject({ startMs: 0, endMs: cut });
      expect(hold).toMatchObject({
        startMs: cut, endMs: cut + 2000, speed: 0, trimInMs: 250 + cut,
      });
      expect(resumed).toMatchObject({
        startMs: cut + 2000, endMs: 6000, trimInMs: 250 + cut,
      });
      expect(resumed.endMs - resumed.startMs).toBe(4000 - cut);
      expect(sourceTimeForClipTime(resumed, 0)).toBeCloseTo(
        sourceTimeForClipTime(original, cut),
        6
      );
      expect(sourceTimeForClipTime(resumed, resumed.endMs - resumed.startMs)).toBeCloseTo(
        sourceTimeForClipTime(original, 4000),
        6
      );
    }
  });

  it('refuses a hold that would overflow the composition cap without editing the document', () => {
    const { store, trackId } = videoStore();
    store.getState().setVideoDuration(0, MAX_VIDEO_DURATION_MS);
    store.getState().addClip(0, trackId, {
      id: 'tail',
      startMs: MAX_VIDEO_DURATION_MS - 1000,
      endMs: MAX_VIDEO_DURATION_MS,
      src: 'https://example.com/tail.mp4',
    });
    store.getState().setPlayhead(MAX_VIDEO_DURATION_MS - 500);
    const before = store.getState().doc;
    const historyLength = store.getState().history.length;

    expect(freezeFrameAt(store, 0, trackId, 'tail')).toBe(false);
    expect(store.getState().doc).toBe(before);
    expect(store.getState().history).toHaveLength(historyLength);
  });

  it('keeps an existing freeze tail on the resumed half instead of duplicating it', () => {
    const { store, trackId } = videoStore({ freezeAtMs: 1000 });
    store.getState().setVideoDuration(0, 5000);
    store.getState().setPlayhead(1500);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    const output = store.getState().doc.outputs[0] as VideoOutput;
    const [first, hold, resumed] = output.tracks[0].clips;
    expect(first.freezeAtMs).toBeUndefined();
    expect(hold.freezeAtMs).toBeUndefined();
    expect(resumed.freezeAtMs).toBe(1000);
    expect(first.endMs + (first.freezeAtMs || 0)).toBeLessThanOrEqual(hold.startMs);
    expect(hold.endMs).toBeLessThanOrEqual(resumed.startMs);
    expect(output.durationMs).toBe(7000);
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

  it('holds a sped-up clip on the cut frame and resumes at the cut source', () => {
    const { store, trackId } = videoStore({ endMs: 10000, trimInMs: 0, speed: 2 });

    const clips = freezeAt(store, trackId, 3000);

    // 3 s into a 2× clip is source 6 s, not 3 s. The resumed half continues
    // from that cut source and keeps the whole remaining source window.
    expect(clips[0]).toMatchObject({ startMs: 0, endMs: 3000, trimInMs: 0 });
    expect(clips[1]).toMatchObject({ startMs: 3000, endMs: 5000, speed: 0, trimInMs: 6000 });
    expect(clips[2]).toMatchObject({ startMs: 5000, endMs: 12000, trimInMs: 6000, speed: 2 });
    expect(sourceTimeForClipTime(clips[2], 0)).toBe(6000);
    expect(sourceTimeForClipTime(clips[2], 7000)).toBe(20000);
  });

  it('holds a reversed clip on the cut frame and resumes its remaining source window', () => {
    const original = { startMs: 0, endMs: 10000, trimInMs: 0, speed: 2, reverse: true };
    const { store, trackId } = videoStore({
      endMs: 10000, trimInMs: 0, speed: 2, reverse: true,
    });

    const clips = freezeAt(store, trackId, 3000);
    const [first, hold, resumed] = clips;

    // Reverse 2× at 3 s has consumed 7 s of source from the tail: source 14 s.
    const held = 14000;
    expect(first).toMatchObject({ startMs: 0, endMs: 3000, trimInMs: held, reverse: true });
    expect(sourceTimeForClipTime(first, 0)).toBe(sourceTimeForClipTime(original, 0));
    expect(hold).toMatchObject({ startMs: 3000, endMs: 5000, speed: 0, trimInMs: held });
    // A reversed resumed half keeps the original trim-in and plays the head of
    // the source window, so it picks up at the cut source and ends at the
    // original clip's end source.
    expect(resumed.trimInMs).toBe(0);
    expect(resumed.endMs).toBe(12000);
    expect(sourceTimeForClipTime(resumed, 0)).toBe(sourceTimeForClipTime(original, 3000));
    expect(sourceTimeForClipTime(resumed, 7000)).toBe(sourceTimeForClipTime(original, 10000));
  });

  it('holds a forward ramp on its integrated cut source and resumes at the cut', () => {
    const speedCurve = [{ atMs: 0, speed: 1 }, { atMs: 4000, speed: 3 }];
    const original = { startMs: 0, endMs: 10000, trimInMs: 200, speedCurve };
    const { store, trackId } = videoStore({ endMs: 10000, trimInMs: 200, speedCurve });

    const clips = freezeAt(store, trackId, 3000);

    // ∫₀^3000 of the 1→3 ramp is (1 + 2.5) / 2 * 3000 = 5250 ms of source.
    const held = sourceTimeForClipTime(original, 3000);
    expect(held).toBeCloseTo(200 + 5250, 6);
    expect(clips[1].trimInMs).toBeCloseTo(held, 6);
    expect(sourceTimeForClipTime(clips[0], 3000)).toBeCloseTo(held, 6);
    expect(clips[2].endMs).toBe(12000);
    expect(sourceTimeForClipTime(clips[2], 0)).toBeCloseTo(held, 6);
    expect(sourceTimeForClipTime(clips[2], 7000)).toBeCloseTo(
      sourceTimeForClipTime(original, 10000),
      6
    );
  });

  it('holds a reversed ramp on its integrated cut source and resumes at the cut', () => {
    const speedCurve = [{ atMs: 0, speed: 1 }, { atMs: 4000, speed: 3 }];
    const original = {
      startMs: 0, endMs: 10000, trimInMs: 200, speedCurve, reverse: true,
    };
    const { store, trackId } = videoStore({
      endMs: 10000, trimInMs: 200, speedCurve, reverse: true,
    });

    const clips = freezeAt(store, trackId, 3000);

    const held = sourceTimeForClipTime(original, 3000);
    expect(clips[1].trimInMs).toBeCloseTo(held, 6);
    expect(sourceTimeForClipTime(clips[0], 3000)).toBeCloseTo(held, 6);
    expect(clips[2].endMs).toBe(12000);
    expect(sourceTimeForClipTime(clips[2], 0)).toBeCloseTo(held, 6);
    expect(sourceTimeForClipTime(clips[2], 7000)).toBeCloseTo(
      sourceTimeForClipTime(original, 10000),
      6
    );
  });

  it('keeps first, held and resumed source times continuous through speed, reverse and ramps', () => {
    const cases: { name: string; clip: Partial<VideoClip> }[] = [
      { name: 'forward speed', clip: { speed: 2 } },
      { name: 'reverse speed', clip: { speed: 2, reverse: true } },
      {
        name: 'forward ramp',
        clip: { speedCurve: [{ atMs: 0, speed: 1 }, { atMs: 4000, speed: 3 }] },
      },
      {
        name: 'reversed ramp',
        clip: {
          speedCurve: [{ atMs: 0, speed: 1 }, { atMs: 4000, speed: 3 }],
          reverse: true,
        },
      },
    ];
    const cutOffsetMs = 1700;
    for (const { name, clip } of cases) {
      const original = {
        id: 'source',
        startMs: 500,
        endMs: 5500,
        trimInMs: 100,
        src: 'https://example.com/video.mp4',
        x: 10,
        y: 20,
        width: 640,
        height: 360,
        ...clip,
      } as VideoClip;
      const { store, trackId } = videoStore(original);
      store.getState().setVideoDuration(0, original.endMs);
      store.getState().setPlayhead(original.startMs + cutOffsetMs);

      expect(freezeFrameAt(store, 0, trackId, 'source'), name).toBe(true);

      const [first, hold, resumed] = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;
      const cutSource = sourceTimeForClipTime(original, cutOffsetMs);
      expect(hold.trimInMs, name).toBeCloseTo(cutSource, 6);
      expect(sourceTimeForClipTime(hold, hold.endMs - hold.startMs), name).toBeCloseTo(cutSource, 6);

      for (let timeMs = 0; timeMs <= cutOffsetMs; timeMs += 100) {
        expect(sourceTimeForClipTime(first, timeMs), name).toBeCloseTo(
          sourceTimeForClipTime(original, timeMs),
          6
        );
      }
      const resumedDuration = original.endMs - original.startMs - cutOffsetMs;
      for (let timeMs = 0; timeMs <= resumedDuration; timeMs += 100) {
        expect(sourceTimeForClipTime(resumed, timeMs), name).toBeCloseTo(
          sourceTimeForClipTime(original, cutOffsetMs + timeMs),
          6
        );
      }
      if (original.speedCurve) {
        expect(resumed.speedCurve, name).toEqual(
          splitSpeedCurveForClip(original, cutOffsetMs)!.second.speedCurve
        );
      }
    }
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
    expect(clips[2]).toMatchObject({ startMs: 6500, endMs: 10000 });
    expect(findTransitionWindows(
      (store.getState().doc.outputs[0] as VideoOutput).tracks[0]
    ).map((window) => [window.fromClip.id, window.toClip.id])).toEqual([
      [before.id, first.id],
      [resumed.id, after.id],
    ]);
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
    expect(resumed).toMatchObject({ startMs: 3500, endMs: 6000 });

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
    expect(resumed.textReveal?.offsetMs).toBe(1500);
    for (const ms of [0, 100, 250, 499]) {
      expect(applyTextReveal(text, resumed.textReveal, ms, 500)).toBe(
        applyTextReveal(text, textReveal, 1500 + ms, 4000)
      );
    }
  });


  it('partitions an audio clip’s beat grid across first, hold, and resumed clips', () => {
    const store = createDesignerStore();
    store.getState().setMode('video');
    store.getState().addTrack(0, 'audio');
    const output = store.getState().doc.outputs[0] as VideoOutput;
    const trackId = output.tracks.find((track) => track.type === 'audio')!.id;
    store.getState().addClip(0, trackId, {
      id: 'source', startMs: 1000, endMs: 3000,
      src: 'https://example.com/song.mp3', beats: [0, 250, 1000, 1750],
    } as VideoClip);
    store.getState().setPlayhead(1500);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    const updated = store.getState().doc.outputs[0] as VideoOutput;
    const [first, hold, resumed] = updated.tracks.find((track) => track.id === trackId)!.clips;
    expect(first).toMatchObject({ startMs: 1000, endMs: 1500, beats: [0, 250] });
    expect(hold).toMatchObject({ startMs: 1500, endMs: 3500, speed: 0 });
    expect(hold.beats).toBeUndefined();
    expect(resumed).toMatchObject({ startMs: 3500, beats: [500, 1250] });
    expect(timelineBeats(updated.tracks)).toEqual([1000, 1250, 4000, 4750]);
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
    expect(resumed.wordsOffsetMs).toBe(1500);

    expect(captionWordStates(hold.words!, hold.wordsOffsetMs!, style)).toEqual(
      captionWordStates(words, 1500, style)
    );
    for (const ms of [0, 250, 499]) {
      expect(captionWordStates(resumed.words!, ms + resumed.wordsOffsetMs!, style)).toEqual(
        captionWordStates(words, 1500 + ms, style)
      );
    }
  });

  it('keeps the hold and resumed halves of a generated clip through a remote doc apply', () => {
    const { store, trackId } = videoStore({ jobId: 'job-1' });
    store.getState().setPlayhead(1500);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    applyRemoteDoc(store, deepClone(store.getState().doc));

    const applied = (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips;
    expect(applied).toHaveLength(3);
    expect(applied.map((clip) => clip.jobId)).toEqual(['job-1', undefined, undefined]);
    expect(applied.map((clip) => [clip.startMs, clip.endMs])).toEqual([
      [0, 1500],
      [1500, 3500],
      [3500, 6000],
    ]);
  });

  it('ripples every other track and splits clips spanning the cut', () => {
    const { store, trackId } = videoStore();
    store.getState().setVideoDuration(0, 6000);
    store.getState().addTrack(0, 'audio');
    store.getState().addTrack(0, 'text');
    const output = store.getState().doc.outputs[0] as VideoOutput;
    const audioTrack = output.tracks.find((track) => track.type === 'audio')!;
    const textTrack = output.tracks.find((track) => track.type === 'text')!;

    store.getState().addClip(0, audioTrack.id, {
      id: 'voice-before', startMs: 0, endMs: 1000, trimInMs: 0,
      src: 'https://example.com/voice.mp3',
    });
    store.getState().addClip(0, audioTrack.id, {
      id: 'voice-spanning', startMs: 1000, endMs: 3000, trimInMs: 250, speed: 2,
      src: 'https://example.com/voice.mp3',
    });
    store.getState().addClip(0, audioTrack.id, {
      id: 'voice-after', startMs: 3000, endMs: 5000,
      src: 'https://example.com/voice.mp3',
    });
    store.getState().addClip(0, textTrack.id, {
      id: 'title-after', startMs: 1500, endMs: 2500, text: 'Title',
    });
    store.getState().setPlayhead(1500);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    const updated = store.getState().doc.outputs[0] as VideoOutput;
    const audioClips = updated.tracks.find((track) => track.id === audioTrack.id)!.clips;
    expect(audioClips).toHaveLength(4);
    expect(audioClips[0]).toMatchObject({
      id: 'voice-before', startMs: 0, endMs: 1000, trimInMs: 0,
    });

    const [firstHalf, secondHalf] = [audioClips[1], audioClips[2]];
    expect(firstHalf).toMatchObject({
      startMs: 1000, endMs: 1500, trimInMs: 250, speed: 2,
      src: 'https://example.com/voice.mp3',
    });
    expect(secondHalf).toMatchObject({
      startMs: 3500, endMs: 5000, trimInMs: 1250, speed: 2,
      src: 'https://example.com/voice.mp3',
    });
    expect(firstHalf.id).not.toBe('voice-spanning');
    expect(secondHalf.id).not.toBe(firstHalf.id);
    const originalSpanning = {
      startMs: 1000, endMs: 3000, trimInMs: 250, speed: 2,
    };
    expect(sourceTimeForClipTime(firstHalf, 0)).toBeCloseTo(
      sourceTimeForClipTime(originalSpanning, 0),
      6
    );
    expect(sourceTimeForClipTime(firstHalf, 500)).toBeCloseTo(
      sourceTimeForClipTime(originalSpanning, 500),
      6
    );
    expect(sourceTimeForClipTime(secondHalf, 0)).toBeCloseTo(
      sourceTimeForClipTime(originalSpanning, 500),
      6
    );
    expect(sourceTimeForClipTime(secondHalf, 1500)).toBeCloseTo(
      sourceTimeForClipTime(originalSpanning, 2000),
      6
    );

    expect(audioClips[3]).toMatchObject({
      id: 'voice-after', startMs: 5000, endMs: 7000,
    });
    const textClips = updated.tracks.find((track) => track.id === textTrack.id)!.clips;
    expect(textClips).toHaveLength(1);
    expect(textClips[0]).toMatchObject({ id: 'title-after', startMs: 3500, endMs: 4500 });
    expect(updated.durationMs).toBe(7000);
  });

  it('skips locked tracks when rippling around the hold', () => {
    const { store, trackId } = videoStore();
    store.getState().setVideoDuration(0, 6000);
    store.getState().addTrack(0, 'video');
    const output = store.getState().doc.outputs[0] as VideoOutput;
    const lockedTrack = output.tracks.find((track) => track.type === 'video' && track.id !== trackId)!;
    store.getState().addClip(0, lockedTrack.id, {
      id: 'locked-spanning', startMs: 1000, endMs: 3000, trimInMs: 0,
      src: 'https://example.com/locked.mp4',
    });
    store.getState().setTrackLocked(0, lockedTrack.id, true);
    store.getState().setPlayhead(1500);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    const updated = store.getState().doc.outputs[0] as VideoOutput;
    expect(updated.tracks[0].clips).toHaveLength(3);
    expect(updated.tracks.find((track) => track.id === lockedTrack.id)!.clips).toEqual([
      {
        id: 'locked-spanning',
        startMs: 1000,
        endMs: 3000,
        trimInMs: 0,
        src: 'https://example.com/locked.mp4',
      },
    ]);
  });

  it('partitions and rebases beats when splitting a spanning audio clip', () => {
    const { store, trackId } = videoStore();
    store.getState().setVideoDuration(0, 6000);
    store.getState().addTrack(0, 'audio');
    const output = store.getState().doc.outputs[0] as VideoOutput;
    const audioTrack = output.tracks.find((track) => track.type === 'audio')!;
    store.getState().addClip(0, audioTrack.id, {
      id: 'beats-spanning', startMs: 1000, endMs: 3000, trimInMs: 0,
      src: 'https://example.com/beats.mp3',
      beats: [0, 250, 1000, 1750],
    });
    store.getState().setPlayhead(1500);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    const updated = store.getState().doc.outputs[0] as VideoOutput;
    const audioClips = updated.tracks.find((track) => track.id === audioTrack.id)!.clips;
    expect(audioClips).toHaveLength(2);
    expect(audioClips[0]).toMatchObject({
      startMs: 1000, endMs: 1500, beats: [0, 250],
    });
    expect(audioClips[1]).toMatchObject({
      startMs: 3500, endMs: 5000, beats: [500, 1250],
    });
    expect(timelineBeats(updated.tracks)).toEqual([1000, 1250, 4000, 4750]);
  });

  it('allocates unique clip IDs across Freeze Frame and cross-track splits', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    try {
      const { store, trackId } = videoStore();
      store.getState().setVideoDuration(0, 6000);
      store.getState().addTrack(0, 'audio');
      const output = store.getState().doc.outputs[0] as VideoOutput;
      const audioTrack = output.tracks.find((track) => track.type === 'audio')!;
      store.getState().addClip(0, audioTrack.id, {
        id: 'spanning-audio', startMs: 1000, endMs: 3000, trimInMs: 0,
        src: 'https://example.com/audio.mp3',
      });
      store.getState().setPlayhead(1500);

      expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

      const updated = store.getState().doc.outputs[0] as VideoOutput;
      const ids = updated.tracks.flatMap((track) => track.clips.map((clip) => clip.id));
      expect(ids).toHaveLength(5);
      expect(new Set(ids).size).toBe(ids.length);
    } finally {
      now.mockRestore();
    }
  });

  it('extends a cross-track freeze hold that spans the cut so its release stays aligned', () => {
    const { store, trackId } = videoStore();
    store.getState().setVideoDuration(0, 6000);
    store.getState().addTrack(0, 'video');
    const output = store.getState().doc.outputs[0] as VideoOutput;
    const otherTrack = output.tracks.find((track) => track.type === 'video' && track.id !== trackId)!;

    store.getState().addClip(0, otherTrack.id, {
      id: 'held', startMs: 0, endMs: 1000, freezeAtMs: 2000,
      src: 'https://example.com/other.mp4',
    });
    store.getState().setPlayhead(1500);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    const held = (store.getState().doc.outputs[0] as VideoOutput).tracks
      .find((track) => track.id === otherTrack.id)!.clips[0];
    expect(held).toMatchObject({
      id: 'held', startMs: 0, endMs: 1000, freezeAtMs: 4000,
    });
  });
});
