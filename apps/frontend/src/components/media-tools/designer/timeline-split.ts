import type {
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
