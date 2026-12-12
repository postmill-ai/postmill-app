import type { VideoClip, VideoOutput } from './designer.store';
import {
  sourceTimeForClipTime,
  splitSpeedCurveForClip,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/speed-curve';
import { genId } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.migrate';
import { MAX_VIDEO_DURATION_MS } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.limits';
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
  const freezeDuration = 2000;
  const durationMs = original.endMs - original.startMs;
  const cutOffsetMs = splitPoint - original.startMs;

  (globalThis as any)._clipCounter = ((globalThis as any)._clipCounter || 0) + 1;
  const counter = (globalThis as any)._clipCounter;
  // Both halves split at the CUT, not at a later resume point: the inserted
  // hold replays no source, so the resumed half continues from the cut and
  // keeps the whole remaining source window.
  const curveSplit = splitSpeedCurveForClip(original, cutOffsetMs);
  const keyframeSplit = original.keyframes?.length
    ? splitKeyframes(original, cutOffsetMs)
    : undefined;
  const motionSplit = splitMotionPath(original.motionPath, cutOffsetMs, durationMs);
  const firstKeyframes = keyframeSplit?.first.length
    ? keyframeSplit.first as VideoClip['keyframes']
    : undefined;
  const resumedKeyframes = keyframeSplit?.second.length
    ? keyframeSplit.second as VideoClip['keyframes']
    : undefined;
  // The source frame under the playhead — the clip's speed/curve/reverse
  // mapping, not an elapsed-time guess.
  const frozenSourceMs = sourceTimeForClipTime(original, cutOffsetMs);
  const frozenAppearance = original.keyframes?.length || original.motionPath
    ? interpolateClipWithMotionPath(original, cutOffsetMs)
    : undefined;

  const first: VideoClip = {
    ...original,
    id: `el-${Date.now()}-${counter}`,
    endMs: splitPoint,
    keyframes: firstKeyframes,
    motionPath: motionSplit.first,
    fadeOutMs: undefined,
    transitionOut: undefined,
    // The original clip's freeze tail belongs to its end, which now lives on
    // the resumed half. Keeping it here would duplicate the hold.
    freezeAtMs: undefined,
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
    endMs: splitPoint + freezeDuration,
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
  };
  const resumed: VideoClip = {
    ...original,
    id: `el-${Date.now()}-${counter + 2}`,
    startMs: splitPoint + freezeDuration,
    endMs: original.endMs + freezeDuration,
    keyframes: resumedKeyframes,
    motionPath: motionSplit.second,
    fadeInMs: undefined,
    transitionIn: undefined,
    ...(curveSplit
      ? {
          speedCurve: curveSplit.second.speedCurve,
          trimInMs: curveSplit.second.trimInMs,
        }
      : original.reverse
        ? {}
        : { trimInMs: frozenSourceMs }),
  };

  // Inserting the hold grows this track's timeline by the hold length. Ripple
  // every clip from the cut onward so a successor that was flush with the old
  // end stays flush with the new one instead of overlapping the resumed half.
  const clips = track.clips.map((clip, index) =>
    index === clipIndex || clip.startMs < splitPoint
      ? clip
      : {
          ...clip,
          startMs: clip.startMs + freezeDuration,
          endMs: clip.endMs + freezeDuration,
        }
  );
  clips.splice(clipIndex, 1, first, freeze, resumed);

  const tracks = output.tracks.map((candidate) =>
    candidate.id === trackId ? { ...candidate, clips } : candidate
  );
  // The hold can push the composition past its current duration; grow it so
  // the resumed half is inside the rendered window. At the hard cap there is
  // no room for the hold, so leave the document untouched rather than save an
  // invalid or silently clipped timeline.
  const requiredEnd = Math.max(
    ...tracks.flatMap((candidate) =>
      candidate.clips.map((clip) => clip.endMs + (clip.freezeAtMs || 0))
    )
  );
  if (requiredEnd > MAX_VIDEO_DURATION_MS || output.durationMs > MAX_VIDEO_DURATION_MS) {
    return false;
  }

  return state.commitVideoOutput(outputIndex, {
    ...output,
    durationMs: Math.max(output.durationMs, requiredEnd),
    tracks,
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
