import type { VideoClip, VideoOutput } from './designer.store';
import {
  sourceTimeForClipTime,
  splitSpeedCurveForClip,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/speed-curve';
import { genId } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.migrate';
import {
  interpolateClipWithMotionPath,
  splitMotionPath,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/motion-path';
import { interpolateClipKeyframes } from '@postmill-ai/nestjs-libraries/media/designer-doc/keyframes';
import { applyTextReveal } from '@postmill-ai/nestjs-libraries/media/designer-doc/text-reveal';
import { withCaptionClips } from './captions';

type StoreApi = ReturnType<typeof import('./designer.store').createDesignerStore>;
type FreezeKeyframe = NonNullable<VideoClip['keyframes']>[number];

const KEYFRAME_PROPS = [
  'x', 'y', 'width', 'height', 'rotation', 'opacity', 'fontSize', 'volume',
] as const;

const splitKeyframeGroup = (
  clip: VideoClip,
  frames: FreezeKeyframe[],
  cutOffsetMs: number,
  resumed: boolean
): FreezeKeyframe[] => {
  const preset = frames[0]?.animationPreset;
  if (preset?.category === 'emphasis' && preset.loop) {
    return frames.map((frame) => ({ ...frame, props: { ...frame.props } }));
  }
  if (resumed && preset?.category === 'entrance') return [];

  const sorted = frames
    .map((frame, order) => ({ frame, order }))
    .sort((a, b) => a.frame.tMs - b.frame.tMs || a.order - b.order)
    .map(({ frame }) => frame);
  const exact = sorted.find((frame) => frame.tMs === cutOffsetMs);
  const previous = sorted.filter((frame) => frame.tMs < cutOffsetMs);
  const next = sorted.filter((frame) => frame.tMs > cutOffsetMs);
  const evaluated = interpolateClipKeyframes({
    ...clip,
    ...preset?.base,
    keyframes: frames,
  }, cutOffsetMs);
  const props = Object.fromEntries(
    KEYFRAME_PROPS
      .filter((prop) => !preset || frames.some((frame) => frame.props[prop] !== undefined))
      .map((prop) => [prop, evaluated[prop]])
  ) as FreezeKeyframe['props'];
  const boundary: FreezeKeyframe = {
    tMs: resumed ? 0 : cutOffsetMs,
    props,
    ease: exact?.ease ?? (resumed ? previous.at(-1)?.ease : next[0]?.ease),
    animationPreset: preset,
  };
  const retained = sorted
    .filter((frame) => resumed ? frame.tMs > cutOffsetMs : frame.tMs < cutOffsetMs)
    .map((frame) => ({
      ...frame,
      tMs: resumed ? frame.tMs - cutOffsetMs : frame.tMs,
      props: { ...frame.props },
    }));
  return [...retained, boundary].sort((a, b) => a.tMs - b.tMs);
};

const splitFreezeKeyframes = (
  clip: VideoClip,
  cutOffsetMs: number
): { first: FreezeKeyframe[] | undefined; second: FreezeKeyframe[] | undefined } => {
  const frames = clip.keyframes ?? [];
  if (!frames.length) return { first: undefined, second: undefined };
  const groups = [
    frames.filter((frame) => !frame.animationPreset),
    ...(['entrance', 'emphasis', 'exit'] as const).map((category) =>
      frames.filter((frame) => frame.animationPreset?.category === category)
    ),
  ].filter((group) => group.length);
  const first = groups.flatMap((group) => splitKeyframeGroup(clip, group, cutOffsetMs, false));
  const second = groups.flatMap((group) => splitKeyframeGroup(clip, group, cutOffsetMs, true));
  return {
    first: first.length ? first : undefined,
    second: second.length ? second : undefined,
  };
};

const freezeCaptionWords = (
  words: NonNullable<VideoClip['words']>,
  cutOffsetMs: number,
  freezeDuration: number
): VideoClip['words'] => words.map((word) => {
  if (cutOffsetMs >= word.endMs) return { ...word, startMs: 0, endMs: 0 };
  if (cutOffsetMs < word.startMs) {
    return { ...word, startMs: freezeDuration, endMs: freezeDuration };
  }
  return { ...word, startMs: 0, endMs: freezeDuration };
});

export const freezeFrameAt = (
  store: StoreApi,
  outputIndex: number,
  trackId: string,
  clipId: string
): boolean => {
  const state = store.getState();
  const output = state.doc.outputs[outputIndex] as VideoOutput | undefined;
  if (!output) return false;
  const track = output.tracks.find((candidate) => candidate.id === trackId);
  const clipIndex = track?.clips.findIndex((clip) => clip.id === clipId);
  if (clipIndex == null || clipIndex < 0 || !track) return false;

  const original = track.clips[clipIndex];
  const splitPoint = Math.max(
    original.startMs + 100,
    Math.min(original.endMs - 100, state.playheadMs)
  );
  if (splitPoint <= original.startMs || splitPoint >= original.endMs) return false;
  const freezeDuration = Math.min(2000, original.endMs - splitPoint);
  const resumePoint = splitPoint + freezeDuration;
  const durationMs = original.endMs - original.startMs;
  const cutOffsetMs = splitPoint - original.startMs;
  const resumeOffsetMs = resumePoint - original.startMs;

  (globalThis as any)._clipCounter = ((globalThis as any)._clipCounter || 0) + 1;
  const counter = (globalThis as any)._clipCounter;
  const curveSplit = splitSpeedCurveForClip(original, cutOffsetMs);
  const resumeCurveSplit = splitSpeedCurveForClip(original, resumeOffsetMs);
  const firstKeyframes = splitFreezeKeyframes(original, cutOffsetMs).first;
  const resumedKeyframes = resumePoint < original.endMs
    ? splitFreezeKeyframes(original, resumeOffsetMs).second
    : undefined;
  const firstMotionPath = splitMotionPath(original.motionPath, cutOffsetMs, durationMs).first;
  const resumedMotionPath = resumePoint < original.endMs
    ? splitMotionPath(original.motionPath, resumeOffsetMs, durationMs).second
    : undefined;
  const frozenSourceMs = curveSplit
    ? sourceTimeForClipTime(original, splitPoint - original.startMs)
    : (original.trimInMs ?? 0) + (splitPoint - original.startMs);
  const frozenAppearance = original.keyframes?.length || original.motionPath
    ? interpolateClipWithMotionPath(original, splitPoint - original.startMs)
    : undefined;

  const first: VideoClip = {
    ...original,
    id: `el-${Date.now()}-${counter}`,
    endMs: splitPoint,
    keyframes: firstKeyframes,
    motionPath: firstMotionPath,
    fadeOutMs: undefined,
    transitionOut: undefined,
    ...(curveSplit
      ? { speedCurve: curveSplit.first.speedCurve, trimInMs: curveSplit.first.trimInMs }
      : {}),
  };
  const freeze: VideoClip = {
    ...original,
    id: `el-${Date.now()}-${counter + 1}`,
    startMs: splitPoint,
    endMs: resumePoint,
    ...(frozenAppearance
      ? {
          x: frozenAppearance.x,
          y: frozenAppearance.y,
          width: frozenAppearance.width,
          height: frozenAppearance.height,
          rotation: frozenAppearance.rotation,
          opacity: frozenAppearance.opacity,
          volume: frozenAppearance.volume,
        }
      : {}),
    speed: 0,
    trimInMs: frozenSourceMs,
    keyframes: undefined,
    motionPath: undefined,
    fadeInMs: undefined,
    fadeOutMs: undefined,
    transitionIn: undefined,
    transitionOut: undefined,
    speedCurve: undefined,
    freezeAtMs: undefined,
    ...(original.textReveal
      ? {
          text: applyTextReveal(
            original.text || '',
            original.textReveal,
            cutOffsetMs,
            durationMs
          ),
          textReveal: undefined,
        }
      : {}),
    ...(original.words
      ? { words: freezeCaptionWords(original.words, cutOffsetMs, freezeDuration) }
      : {}),
  };
  const replacement: VideoClip[] = [first, freeze];
  if (resumePoint < original.endMs) {
    replacement.push({
      ...original,
      id: `el-${Date.now()}-${counter + 2}`,
      startMs: resumePoint,
      keyframes: resumedKeyframes,
      motionPath: resumedMotionPath,
      fadeInMs: undefined,
      transitionIn: undefined,
      ...(resumeCurveSplit
        ? {
            speedCurve: resumeCurveSplit.second.speedCurve,
            trimInMs: resumeCurveSplit.second.trimInMs,
          }
        : { trimInMs: sourceTimeForClipTime(original, resumePoint - original.startMs) }),
    });
  }

  const clips = [...track.clips];
  clips.splice(clipIndex, 1, ...replacement);
  return state.commitVideoOutput(outputIndex, {
    ...output,
    tracks: output.tracks.map((candidate) =>
      candidate.id === trackId ? { ...candidate, clips } : candidate
    ),
  }, 'freeze_frame');
};

export const commitCaptionClips = (
  store: StoreApi,
  outputIndex: number,
  clips: VideoClip[]
): boolean => {
  const state = store.getState();
  const output = state.doc.outputs[outputIndex] as VideoOutput;
  const updated = withCaptionClips(output, clips, genId);
  return state.commitVideoOutput(outputIndex, updated, 'add_captions');
};
