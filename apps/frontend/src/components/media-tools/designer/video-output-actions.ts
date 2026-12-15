import type { VideoClip, VideoOutput } from './designer.store';
import {
  sourceTimeForClipTime,
  splitSourceForClip,
  splitSpeedCurveForClip,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/speed-curve';
import { genId } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.migrate';
import {
  interpolateClipWithMotionPath,
  splitMotionPath,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/motion-path';
import { splitKeyframes } from '@postmill-ai/nestjs-libraries/media/designer-doc/keyframes';
import { splitTimedText } from '@postmill-ai/nestjs-libraries/media/designer-doc/timed-text-split';
import { withCaptionClips } from './captions';
import { canSplitClipAt } from './timeline-split';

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
  if (!canSplitClipAt(output, trackId, clipId, state.playheadMs)) return false;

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
  const sourceSplit = splitSourceForClip(original, cutOffsetMs);
  const curveSplit = splitSpeedCurveForClip(original, cutOffsetMs);
  const resumeSourceSplit = splitSourceForClip(original, resumeOffsetMs);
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
  const frozenSourceMs = sourceTimeForClipTime(original, cutOffsetMs);
  const frozenAppearance = original.keyframes?.length || original.motionPath
    ? interpolateClipWithMotionPath(original, cutOffsetMs)
    : undefined;
  // Near the clip end no resumed half is created, so the first (only
  // composable) part keeps the original outgoing edge.
  const hasResumedHalf = resumePoint < original.endMs;

  // One timed-text rule for Split and Freeze Frame: the first segment is
  // Split's first half, the hold keeps the cut's reveal/caption state for its
  // whole length (a speed-0 clip samples timed text at 0 plus wordsOffsetMs),
  // and the resumed segment continues at resumeOffsetMs like a split
  // continuation.
  const first: VideoClip = {
    ...original,
    ...splitTimedText(original, cutOffsetMs).first,
    id: `el-${Date.now()}-${counter}`,
    endMs: splitPoint,
    keyframes: firstKeyframes,
    motionPath: firstMotionPath,
    // The original outgoing edge belongs to the final resumed part, not to
    // this one. Keeping it would pair with the resumed part's inherited
    // incoming edge and render a transition at the internal cut once the hold
    // between them is deleted.
    ...(hasResumedHalf
      ? { fadeOutMs: undefined, transitionOut: undefined }
      : {}),
    trimInMs: sourceSplit.first.trimInMs,
    ...(curveSplit ? { speedCurve: curveSplit.first.speedCurve } : {}),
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
    ...splitTimedText(original, cutOffsetMs).second,
  };
  const replacement: VideoClip[] = [first, freeze];
  if (resumePoint < original.endMs) {
    replacement.push({
      ...original,
      ...splitTimedText(original, resumeOffsetMs).second,
      id: `el-${Date.now()}-${counter + 2}`,
      startMs: resumePoint,
      keyframes: resumedKeyframes,
      motionPath: resumedMotionPath,
      // Mirror image: the incoming edge stays on the first resumed part. Only
      // the original outgoing edge survives on this one. A resumed part only
      // exists when it has positive duration, and its inherited incoming edge
      // would pair with the first part's outgoing edge at the seam left when
      // the hold is deleted.
      fadeInMs: undefined,
      transitionIn: undefined,
      trimInMs: resumeSourceSplit.second.trimInMs,
      ...(resumeCurveSplit ? { speedCurve: resumeCurveSplit.second.speedCurve } : {}),
    });
  }

  const clips = [...track.clips];
  clips.splice(clipIndex, 1, ...replacement);
  return state.commitVideoOutput(outputIndex, {
    ...output,
    tracks: output.tracks.map((candidate) =>
      candidate.id === trackId ? { ...candidate, clips } : candidate
    ),
  }, 'freeze_frame', { trackId, clipId: freeze.id });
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
