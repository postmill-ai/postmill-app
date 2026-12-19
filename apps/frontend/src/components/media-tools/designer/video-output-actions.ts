import type { VideoClip, VideoOutput } from './designer.store';
import {
  sourceTimeForClipTime,
  splitSourceForClip,
  splitSpeedCurveForClip,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/speed-curve';
import { genId } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.migrate';
import { MAX_VIDEO_DURATION_MS } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.limits';
import {
  interpolateClipWithMotionPath,
  splitMotionPath,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/motion-path';
import { splitKeyframes } from '@postmill-ai/nestjs-libraries/media/designer-doc/keyframes';
import { splitTimedText } from '@postmill-ai/nestjs-libraries/media/designer-doc/timed-text-split';
import { withCaptionClips } from './captions';
import {
  canSplitClipAt,
  splitClipAnimation,
  splitClipBeats,
  splitClipTransitions,
} from './timeline-split';

type StoreApi = ReturnType<typeof import('./designer.store').createDesignerStore>;

/**
 * Split a clip that straddles the Freeze Frame cut on another track. The
 * first half keeps its original timing; the second half is delayed by the
 * inserted hold so its content resumes aligned with the edited track. The
 * source mapping, animation, timed text, beats and transitions split through
 * the same helpers as the timeline's Split action, leaving the hold's 2 s
 * window empty on the other track instead of stretching the clip.
 */
const splitClipAcrossHold = (
  clip: VideoClip,
  splitPoint: number,
  freezeDuration: number
): [VideoClip, VideoClip] => {
  const cutOffsetMs = splitPoint - clip.startMs;
  const durationMs = clip.endMs - clip.startMs;
  const sourceSplit = splitSourceForClip(clip, cutOffsetMs);
  const curveSplit = splitSpeedCurveForClip(clip, cutOffsetMs);
  const motionSplit = splitMotionPath(clip.motionPath, cutOffsetMs, durationMs);
  const animationSplit = splitClipAnimation(clip, cutOffsetMs);
  const transitions = splitClipTransitions(clip, splitPoint);
  const {
    fadeInMs: _fadeInMs,
    fadeOutMs: _fadeOutMs,
    keyframes: _keyframes,
    transitionIn: _transitionIn,
    transitionOut: _transitionOut,
    textReveal: _textReveal,
    words: _words,
    wordsOffsetMs: _wordsOffsetMs,
    beats: _beats,
    ...baseClip
  } = clip;
  const first: VideoClip = {
    ...baseClip,
    ...animationSplit.first,
    id: genId(),
    endMs: splitPoint,
    freezeAtMs: undefined,
    motionPath: motionSplit.first,
    trimInMs: sourceSplit.first.trimInMs,
    ...(curveSplit ? { speedCurve: curveSplit.first.speedCurve } : {}),
    ...transitions.first,
  };
  const second: VideoClip = {
    ...baseClip,
    ...animationSplit.second,
    id: genId(),
    startMs: splitPoint + freezeDuration,
    endMs: clip.endMs + freezeDuration,
    jobId: undefined,
    motionPath: motionSplit.second,
    trimInMs: sourceSplit.second.trimInMs,
    ...(curveSplit ? { speedCurve: curveSplit.second.speedCurve } : {}),
    ...transitions.second,
  };
  return [first, second];
};

/**
 * Ripple one track's clips around a hold inserted at `splitPoint`. Clips at
 * or after the cut shift by the hold length; clips spanning it are split so
 * their pre-cut portion stays put and their post-cut remainder moves with the
 * timeline; a hold tail crossing the cut extends so its release stays aligned.
 */
const rippleTrackClips = (
  clips: VideoClip[],
  splitPoint: number,
  freezeDuration: number,
  replacement?: { index: number; clips: VideoClip[] }
): VideoClip[] => {
  let changed = false;
  const result: VideoClip[] = [];
  clips.forEach((clip, index) => {
    if (replacement && index === replacement.index) {
      changed = true;
      result.push(...replacement.clips);
      return;
    }
    if (clip.startMs >= splitPoint) {
      changed = true;
      result.push({
        ...clip,
        startMs: clip.startMs + freezeDuration,
        endMs: clip.endMs + freezeDuration,
      });
      return;
    }
    const effectiveEnd = clip.endMs + (clip.freezeAtMs || 0);
    if (effectiveEnd <= splitPoint) {
      result.push(clip);
      return;
    }
    if (clip.endMs <= splitPoint) {
      // The cut lands inside this clip's freeze tail: keep the held frame on
      // screen through the inserted hold so its release shifts by the same 2 s.
      changed = true;
      result.push({ ...clip, freezeAtMs: (clip.freezeAtMs || 0) + freezeDuration });
      return;
    }
    changed = true;
    result.push(...splitClipAcrossHold(clip, splitPoint, freezeDuration));
  });
  return changed ? result : clips;
};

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
  const freezeDuration = 2000;
  const durationMs = original.endMs - original.startMs;
  const cutOffsetMs = splitPoint - original.startMs;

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
  // Beats are clip-local too: destructure them so the spreads cannot copy the
  // original grid onto the hold, then give the first and resumed parts their
  // own windows through the same rule Split uses.
  const beatSplit = Array.isArray(original.beats)
    ? splitClipBeats(original.beats, cutOffsetMs)
    : undefined;
  const { beats: _beats, ...clipWithoutBeats } = original;

  // One timed-text rule for Split and Freeze Frame: the first segment is
  // Split's first half, the hold keeps the cut's reveal/caption state for its
  // whole length (a speed-0 clip samples timed text at 0 plus wordsOffsetMs),
  // and the resumed segment continues from the cut like a split continuation.
  const first: VideoClip = {
    ...clipWithoutBeats,
    ...splitTimedText(original, cutOffsetMs).first,
    ...(beatSplit ? { beats: beatSplit.first } : {}),
    id: genId(),
    endMs: splitPoint,
    keyframes: firstKeyframes,
    motionPath: motionSplit.first,
    // The original outgoing edge belongs to the final resumed part, not to
    // this one. Keeping it would pair with the resumed part's inherited
    // incoming edge and render a transition at the internal cut once the hold
    // between them is deleted.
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
    ...clipWithoutBeats,
    ...splitTimedText(original, cutOffsetMs).second,
    id: genId(),
    // Only the first half keeps the generating job's id; collaboration dedupes
    // landed clips per job id, so the hold and resumed tail must not collide.
    jobId: undefined,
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
    ...clipWithoutBeats,
    ...splitTimedText(original, cutOffsetMs).second,
    ...(beatSplit ? { beats: beatSplit.second } : {}),
    id: genId(),
    jobId: undefined,
    startMs: splitPoint + freezeDuration,
    endMs: original.endMs + freezeDuration,
    keyframes: resumedKeyframes,
    motionPath: motionSplit.second,
    // Mirror image: the incoming edge stays on the first resumed part. Only
    // the original outgoing edge survives on this one. A resumed part only
    // exists when it has positive duration, and its inherited incoming edge
    // would pair with the first part's outgoing edge at the seam left when
    // the hold is deleted.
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

  // Inserting the hold grows the timeline by the hold length. Ripple every
  // track — not just the edited one — so aligned narration/music and other
  // successor clips stay in sync with the resumed video instead of playing
  // two seconds early.
  const tracks = output.tracks.map((candidate) => {
    // Locked tracks refuse clip edits (drag, trim, split, delete), so the
    // ripple skips them entirely rather than splitting or shifting their clips.
    if (candidate.locked) return candidate;
    const clips = rippleTrackClips(
      candidate.clips,
      splitPoint,
      freezeDuration,
      candidate.id === trackId
        ? { index: clipIndex, clips: [first, freeze, resumed] }
        : undefined
    );
    return clips === candidate.clips ? candidate : { ...candidate, clips };
  });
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
