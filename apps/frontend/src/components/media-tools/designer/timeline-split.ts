import {
  interpolateClipKeyframes,
  type InterpolatedProps,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/keyframes';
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
export type SplitClipAnimation = Pick<
  VideoClip,
  | 'fadeInMs'
  | 'fadeOutMs'
  | 'keyframes'
  | 'transitionIn'
  | 'transitionOut'
>;

type SplitKeyframe = NonNullable<VideoClip['keyframes']>[number];

interface KeyframeGroup {
  frames: SplitKeyframe[];
  category?: NonNullable<SplitKeyframe['animationPreset']>['category'];
  loop: boolean;
}

const groupKeyframes = (keyframes: SplitKeyframe[]): KeyframeGroup[] => {
  const groups = new Map<string, KeyframeGroup>();
  for (const frame of keyframes) {
    const preset = frame.animationPreset;
    const key = preset
      ? `${preset.category}:${preset.name}:${preset.loop ? 'loop' : 'once'}`
      : 'manual';
    const group = groups.get(key);
    if (group) {
      group.frames.push(frame);
    } else {
      groups.set(key, {
        frames: [frame],
        category: preset?.category,
        loop: !!preset?.loop,
      });
    }
  }
  return [...groups.values()];
};

/** Props the group actually animates — otherwise a boundary frame would make
 *  the group claim props it never touched and override another group. */
const animatedProps = (frames: SplitKeyframe[]): string[] => {
  const props = new Set<string>();
  for (const frame of frames) {
    for (const prop of Object.keys(frame.props)) props.add(prop);
  }
  return [...props];
};

/**
 * A frame on the cut carrying the original's interpolated value for this
 * group, so each half evaluates its own window the way the unsplit clip did.
 * Entrance/exit segments are stretched over the cut without a boundary frame
 * losing one of their ends (the interpolation holds the last frame instead).
 */
const boundaryFrame = (
  clip: VideoClip,
  group: KeyframeGroup,
  valueAtMs: number,
  tMs: number,
  ease: SplitKeyframe['ease']
): SplitKeyframe => {
  const values = interpolateClipKeyframes(
    { ...clip, keyframes: group.frames },
    valueAtMs
  );
  const props: Record<string, number> = {};
  for (const prop of animatedProps(group.frames)) {
    const value = values[prop as keyof InterpolatedProps];
    if (value !== undefined) props[prop] = value;
  }
  return {
    tMs,
    props,
    ...(ease !== undefined ? { ease } : {}),
    ...(group.frames[0].animationPreset
      ? { animationPreset: group.frames[0].animationPreset }
      : {}),
  };
};

const splitKeyframesAtCut = (
  clip: VideoClip,
  cutOffsetMs: number
): { first: SplitKeyframe[]; second: SplitKeyframe[] } => {
  const first: SplitKeyframe[] = [];
  const second: SplitKeyframe[] = [];

  for (const group of groupKeyframes(clip.keyframes ?? [])) {
    const sorted = [...group.frames].sort((a, b) => a.tMs - b.tMs);

    // A looping emphasis preset repeats on its own cycle, not on the clip's
    // position. Both halves keep the full cycle unrebased so it keeps pulsing.
    if (group.loop) {
      first.push(...group.frames.map((frame) => ({ ...frame })));
      second.push(...group.frames.map((frame) => ({ ...frame })));
      continue;
    }

    const at = sorted.filter((frame) => frame.tMs === cutOffsetMs);
    const after = sorted.filter((frame) => frame.tMs > cutOffsetMs);
    const ease = after[0]?.ease;

    first.push(
      ...sorted
        .filter((frame) => frame.tMs <= cutOffsetMs)
        .map((frame) => ({ ...frame }))
    );
    if (!at.length) {
      first.push(boundaryFrame(clip, group, cutOffsetMs, cutOffsetMs, ease));
    }

    // An entrance that has already finished by the cut must not contribute
    // anything to the second half — that is what made presets replay there.
    if (group.category === 'entrance' && !after.length) continue;

    second.push(
      ...at.map((frame) => ({ ...frame, tMs: 0 })),
      ...after.map((frame) => ({ ...frame, tMs: frame.tMs - cutOffsetMs }))
    );
    if (!at.length) {
      second.push(boundaryFrame(clip, group, cutOffsetMs, 0, ease));
    }
  }

  return {
    first: first.sort((a, b) => a.tMs - b.tMs),
    second: second.sort((a, b) => a.tMs - b.tMs),
  };
};

/**
 * Divide a clip's fades, transitions and keyframes at a cut `cutOffsetMs`
 * into its own timeline.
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
 * second half's incoming one. Each group also gets a boundary frame carrying
 * the original's interpolated value at the cut, so a segment that straddles
 * the cut keeps its shape instead of snapping to one of its ends. Entrance
 * presets that finish before the cut stay on the first half only (where they
 * would otherwise replay); a straddled entrance continues with its boundary
 * frame. Looping emphasis presets keep their full cycle on both halves.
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

  const keyframes = splitKeyframesAtCut(clip, cutOffsetMs);
  if (keyframes.first.length) first.keyframes = keyframes.first;
  if (keyframes.second.length) second.keyframes = keyframes.second;

  return { first, second };
};
