import { splitKeyframes } from '@postmill-ai/nestjs-libraries/media/designer-doc/keyframes';
import { splitTimedText } from '@postmill-ai/nestjs-libraries/media/designer-doc/timed-text-split';
import type {
  VideoClip,
  ClipTransition,
  VideoOutput,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';

export const MIN_SPLIT_SIDE_MS = 100;

export const canSplitClipAt = (
  output: VideoOutput | undefined,
  trackId: string,
  clipId: string,
  atMs: number
): boolean => {
  const track = output?.tracks.find((candidate) => candidate.id === trackId);
  if (!track || track.locked) return false;
  const clip = track.clips.find((candidate) => candidate.id === clipId);
  return !!clip &&
    Number.isFinite(atMs) &&
    atMs >= clip.startMs + MIN_SPLIT_SIDE_MS &&
    atMs <= clip.endMs - MIN_SPLIT_SIDE_MS;
};

/** Clip-relative animation, timed-text and beat state that has to be divided at the cut. */
export type SplitClipAnimation = Pick<
  VideoClip,
  | 'fadeInMs'
  | 'fadeOutMs'
  | 'keyframes'
  | 'transitionIn'
  | 'transitionOut'
  | 'textReveal'
  | 'words'
  | 'wordsOffsetMs'
  | 'beats'
>;

/**
 * Partition clip-local beat times at `cutOffsetMs`. Beats are stored in
 * milliseconds from their own clip's start (see `VideoClip.beats` and
 * `timelineBeats`), so a beat before the cut stays on the first half and the
 * second half keeps only the beats after it, rebased to its own start. A beat
 * exactly on the cut belongs to the second half, where the audio resumes.
 */
export const splitClipBeats = (beats: number[], cutOffsetMs: number) => {
  const first: number[] = [];
  const second: number[] = [];
  for (const beat of beats) {
    if (beat < cutOffsetMs) first.push(beat);
    else second.push(beat - cutOffsetMs);
  }
  return { first, second };
};

/**
 * Divide a clip's animation and timed-text state at a cut `cutOffsetMs` into
 * its own timeline.
 *
 * Fades and transitions are edges of the clip, not of the timeline: the first
 * half keeps the original fade-in/transition-in and the second half the
 * original fade-out/transition-out. Copying the pair onto both halves makes
 * every cut dip out and back in (and creates a new transition window at the
 * cut).
 *
 * Keyframes are clip-relative, so each half keeps the frames inside its own
 * window and the second half rebases them to its new start. A frame exactly on
 * the cut stays on both halves: it is the first half's outgoing frame and the
 * second half's incoming one. See `splitKeyframes` for the per-group boundary
 * frames (base-relative values, exact eased sub-segments, one-side rules and
 * the loop phase rotation) that keep a straddled segment's shape. Entrance
 * presets that finish before the cut stay on the first half only (where they
 * would otherwise replay).
 *
 * Timed text follows `designer-doc/timed-text-split` — the same rule Freeze
 * Frame uses: a reveal carries its elapsed `offsetMs` into the second half and
 * caption words stay identical with a clip-local `wordsOffsetMs`, so a caption
 * line never reflows at the cut.
 */
export const splitClipAnimation = (
  clip: VideoClip,
  cutOffsetMs: number
): { first: SplitClipAnimation; second: SplitClipAnimation } => {
  const first: SplitClipAnimation = {};
  const second: SplitClipAnimation = {};

  if (clip.fadeInMs != null) first.fadeInMs = clip.fadeInMs;
  if (clip.fadeOutMs != null) second.fadeOutMs = clip.fadeOutMs;
  if (clip.transitionIn != null) first.transitionIn = clip.transitionIn;
  if (clip.transitionOut != null) second.transitionOut = clip.transitionOut;

  // Keep the clip's shape: when the original carried a `keyframes` array (even
  // an empty one) both halves keep an array, as they did before the split.
  // Dropping it would change the stored document the renderers and the editor
  // round-trip.
  const keyframes = splitKeyframes(clip, cutOffsetMs);
  if (Array.isArray(clip.keyframes)) {
    first.keyframes = keyframes.first as NonNullable<VideoClip['keyframes']>;
    second.keyframes = keyframes.second as NonNullable<VideoClip['keyframes']>;
  }

  const timedText = splitTimedText(clip, cutOffsetMs);
  if (timedText.first.textReveal) first.textReveal = timedText.first.textReveal;
  if (timedText.second.textReveal) second.textReveal = timedText.second.textReveal;
  if (timedText.first.words) first.words = timedText.first.words;
  if (timedText.second.words) second.words = timedText.second.words;
  if (timedText.first.wordsOffsetMs) first.wordsOffsetMs = timedText.first.wordsOffsetMs;
  if (timedText.second.wordsOffsetMs) second.wordsOffsetMs = timedText.second.wordsOffsetMs;

  if (Array.isArray(clip.beats)) {
    const beats = splitClipBeats(clip.beats, cutOffsetMs);
    first.beats = beats.first;
    second.beats = beats.second;
  }

  return { first, second };
};

export interface SplitClipTransitions {
  transitionIn?: ClipTransition;
  transitionOut?: ClipTransition;
}

const clampTransition = (
  transition: ClipTransition | undefined,
  maxDurationMs: number
): ClipTransition | undefined =>
  transition
    ? { ...transition, durationMs: Math.min(transition.durationMs, maxDurationMs) }
    : undefined;

/**
 * Partition a clip's transitions across the two halves of a split. A transition
 * belongs to an edge of the clip: the incoming one stays on the first half and
 * the outgoing one on the second. The new internal boundary carries neither, so
 * it renders as a plain cut instead of pairing the two inherited edges.
 *
 * A transition may never outlast its clip (the invariant `updateTransition`
 * enforces server-side), so a preserved duration clamps to the shortened half.
 */
export const splitClipTransitions = (
  clip: { startMs: number; endMs: number; transitionIn?: ClipTransition; transitionOut?: ClipTransition },
  splitPoint: number
): { first: SplitClipTransitions; second: SplitClipTransitions } => {
  const transitionIn = clampTransition(clip.transitionIn, splitPoint - clip.startMs);
  const transitionOut = clampTransition(clip.transitionOut, clip.endMs - splitPoint);
  return {
    first: transitionIn ? { transitionIn } : {},
    second: transitionOut ? { transitionOut } : {},
  };
};
