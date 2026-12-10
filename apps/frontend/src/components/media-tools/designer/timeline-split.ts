import type {
  VideoClip,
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

/** Clip-relative animation state that has to be divided at the cut. */
export type SplitClipAnimation = Pick<VideoClip, 'fadeInMs' | 'fadeOutMs' | 'keyframes'>;

/**
 * Divide a clip's fades and keyframes at a cut `cutOffsetMs` into its own
 * timeline.
 *
 * Fades are edges of the clip, not of the timeline: the first half keeps the
 * original fade-in and the second half the original fade-out. Copying the pair
 * onto both halves makes every cut dip out and back in.
 *
 * Keyframes are clip-relative, so each half keeps the frames inside its own
 * window and the second half rebases them to its new start. A frame exactly on
 * the cut stays on both halves: it is the first half's outgoing frame and the
 * second half's incoming one. Entrance presets belong to the clip's beginning,
 * so they never move to the second half (where they would replay).
 */
export const splitClipAnimation = (
  clip: SplitClipAnimation,
  cutOffsetMs: number
): { first: SplitClipAnimation; second: SplitClipAnimation } => {
  const first: SplitClipAnimation = {};
  const second: SplitClipAnimation = {};

  if (clip.fadeInMs != null) first.fadeInMs = clip.fadeInMs;
  if (clip.fadeOutMs != null) second.fadeOutMs = clip.fadeOutMs;

  const keyframes = clip.keyframes ?? [];
  const firstKeyframes = keyframes.filter((frame) => frame.tMs <= cutOffsetMs);
  const secondKeyframes = keyframes
    .filter((frame) => frame.tMs >= cutOffsetMs)
    .filter((frame) => frame.animationPreset?.category !== 'entrance')
    .map((frame) => ({ ...frame, tMs: frame.tMs - cutOffsetMs }));

  if (firstKeyframes.length) first.keyframes = firstKeyframes;
  if (secondKeyframes.length) second.keyframes = secondKeyframes;

  return { first, second };
};
