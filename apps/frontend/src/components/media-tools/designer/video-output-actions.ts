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
import { splitKeyframes } from '@postmill-ai/nestjs-libraries/media/designer-doc/keyframes';
import { withCaptionClips } from './captions';

type StoreApi = ReturnType<typeof import('./designer.store').createDesignerStore>;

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
  const firstSplit = original.keyframes?.length
    ? splitKeyframes(original, cutOffsetMs)
    : undefined;
  const resumedSplit = resumePoint < original.endMs && original.keyframes?.length
    ? splitKeyframes(original, resumeOffsetMs)
    : undefined;
  const firstKeyframes = firstSplit?.first.length
    ? firstSplit.first as VideoClip['keyframes']
    : undefined;
  const resumedKeyframes = resumedSplit?.second.length
    ? resumedSplit.second as VideoClip['keyframes']
    : undefined;
  const firstMotionPath = splitMotionPath(original.motionPath, cutOffsetMs, durationMs).first;
  const resumedMotionPath = resumePoint < original.endMs
    ? splitMotionPath(original.motionPath, resumeOffsetMs, durationMs).second
    : undefined;
  // The source frame under the playhead — the clip's speed/curve/reverse
  // mapping, not an elapsed-time guess.
  const frozenSourceMs = sourceTimeForClipTime(original, cutOffsetMs);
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
      : original.reverse
        ? { trimInMs: frozenSourceMs }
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
    // A hold that consumes the tail is the last segment, so the original's
    // outgoing edge still has to play on it.
    ...(resumePoint >= original.endMs
      ? { fadeOutMs: original.fadeOutMs, transitionOut: original.transitionOut }
      : {}),
    speedCurve: undefined,
    freezeAtMs: undefined,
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
        : original.reverse
          ? {}
          : { trimInMs: sourceTimeForClipTime(original, resumeOffsetMs) }),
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
