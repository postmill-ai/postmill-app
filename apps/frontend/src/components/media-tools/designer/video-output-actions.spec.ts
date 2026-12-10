import { describe, expect, it } from 'vitest';
import { createDesignerStore, type VideoClip, type VideoOutput } from './designer.store';
import { commitCaptionClips, freezeFrameAt } from './video-output-actions';
import {
  sourceTimeForClipTime,
  splitSpeedCurveForClip,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/speed-curve';
import { interpolateClipWithMotionPath } from '@postmill-ai/nestjs-libraries/media/designer-doc/motion-path';
import { applyTextReveal } from '@postmill-ai/nestjs-libraries/media/designer-doc/text-reveal';
import { captionWordStates } from '@postmill-ai/nestjs-libraries/media/designer-doc/caption-styles';

const videoStore = (
  patch: Partial<VideoClip> = {},
  trackType: 'video' | 'text' | 'caption' = 'video'
) => {
  const store = createDesignerStore();
  store.getState().setMode('video');
  if (trackType !== 'video') store.getState().addTrack(0, trackType);
  const trackId = (store.getState().doc.outputs[0] as VideoOutput).tracks
    .find((track) => track.type === trackType)!.id;
  store.getState().addClip(0, trackId, {
    id: 'source', startMs: 0, endMs: 4000, trimInMs: 250,
    src: 'https://example.com/video.mp4', x: 10, y: 20, width: 640, height: 360,
    ...patch,
  });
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

  it('keeps the cut-time text reveal visible throughout the hold', () => {
    const text = 'Freeze this headline';
    const textReveal = { mode: 'chars' as const, durationMs: 3000 };
    const { store, trackId } = videoStore({ text, textReveal }, 'text');
    store.getState().setPlayhead(1500);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    const hold = (store.getState().doc.outputs[0] as VideoOutput).tracks
      .find((track) => track.id === trackId)!.clips[1];
    const expected = applyTextReveal(text, textReveal, 1500, 4000);
    expect(hold.text).toBe(expected);
    expect(hold.textReveal).toBeUndefined();
    for (const relativeMs of [0, 500, 1000, 1999]) {
      expect(applyTextReveal(hold.text || '', hold.textReveal, relativeMs, 2000)).toBe(expected);
    }
  });

  it('keeps the caption word active at the cut throughout the hold', () => {
    const words = [
      { word: 'before', startMs: 0, endMs: 500 },
      { word: 'active', startMs: 1000, endMs: 1800 },
      { word: 'after', startMs: 2200, endMs: 2600 },
    ];
    const captionStyle = { preset: 'karaoke' as const };
    const { store, trackId } = videoStore({
      text: 'before active after',
      words,
      captionStyle,
    }, 'caption');
    store.getState().setPlayhead(1500);

    expect(freezeFrameAt(store, 0, trackId, 'source')).toBe(true);

    const hold = (store.getState().doc.outputs[0] as VideoOutput).tracks
      .find((track) => track.id === trackId)!.clips[1];
    const expected = captionWordStates(words, 1500, captionStyle);
    expect(hold.text).toBe('before active after');
    expect(hold.words?.map((word) => word.word)).toEqual(['before', 'active', 'after']);
    for (const relativeMs of [0, 500, 1000, 1999]) {
      expect(captionWordStates(hold.words || [], relativeMs, hold.captionStyle)).toEqual(expected);
    }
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
