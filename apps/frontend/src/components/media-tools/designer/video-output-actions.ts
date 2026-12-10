import type { VideoClip, VideoOutput } from './designer.store';
import {
  sourceTimeForClipTime,
  splitSpeedCurveForClip,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/speed-curve';
import { genId } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.migrate';
import { splitTimedText } from '@postmill-ai/nestjs-libraries/media/designer-doc/timed-text-split';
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
  const freezeDuration = 2000;
  const splitPoint = Math.max(
    original.startMs + 100,
    Math.min(original.endMs - 100, state.playheadMs)
  );
  if (splitPoint <= original.startMs || splitPoint >= original.endMs) return false;
  const cutOffsetMs = splitPoint - original.startMs;
  const resumeOffsetMs = cutOffsetMs + freezeDuration;

  (globalThis as any)._clipCounter = ((globalThis as any)._clipCounter || 0) + 1;
  const counter = (globalThis as any)._clipCounter;
  const curveSplit = splitSpeedCurveForClip(original, cutOffsetMs);
  const frozenSourceMs = curveSplit
    ? sourceTimeForClipTime(original, cutOffsetMs)
    : (original.trimInMs ?? 0) + cutOffsetMs;
  // One timed-text rule for Split and Freeze Frame: the first segment is
  // Split's first half, the hold shows the cut's reveal/caption state for its
  // whole length (a speed-0 clip samples timed text at 0), and the resumed
  // segment continues at resumeOffsetMs like a split continuation.
  const firstTimedText = splitTimedText(original, cutOffsetMs).first;
  const holdTimedText = splitTimedText(original, cutOffsetMs).second;
  const resumedTimedText = splitTimedText(original, resumeOffsetMs).second;

  const first: VideoClip = {
    ...original,
    ...firstTimedText,
    id: `el-${Date.now()}-${counter}`,
    endMs: splitPoint,
    ...(curveSplit
      ? { speedCurve: curveSplit.first.speedCurve, trimInMs: curveSplit.first.trimInMs }
      : {}),
  };
  const freeze: VideoClip = {
    // Keep the clip's content and appearance (text, caption words/style, media
    // fields) so the held frame still draws them; movement is frozen by
    // dropping the timed channels below.
    ...original,
    id: `el-${Date.now()}-${counter + 1}`,
    startMs: splitPoint,
    endMs: splitPoint + freezeDuration,
    speed: 0,
    trimInMs: frozenSourceMs,
    keyframes: undefined,
    motionPath: undefined,
    transitionIn: undefined,
    transitionOut: undefined,
    fadeInMs: undefined,
    fadeOutMs: undefined,
    speedCurve: undefined,
    freezeAtMs: undefined,
    ...holdTimedText,
  };
  const second: VideoClip = {
    ...original,
    ...resumedTimedText,
    id: `el-${Date.now()}-${counter + 2}`,
    startMs: splitPoint + freezeDuration,
    ...(curveSplit
      ? { speedCurve: curveSplit.second.speedCurve, trimInMs: curveSplit.second.trimInMs }
      : { trimInMs: frozenSourceMs }),
  };

  const clips = [...track.clips];
  clips.splice(clipIndex, 1, first, freeze, second);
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
