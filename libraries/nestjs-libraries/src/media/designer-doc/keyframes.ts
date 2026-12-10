/**
 * Keyframe interpolation — the single place easing is evaluated.
 *
 * The canvas preview imports these; the video frame renderer, which runs in a
 * headless page and cannot import, is handed the same functions as source (see
 * `keyframesSource`). A hand-written second copy is how an exported mp4 ends up
 * easing differently from the preview it was authored in.
 */

import type { VideoClip } from './designer-doc.schema';

/** The four shorthand curves. Their exact formulas are load-bearing: existing
 *  documents animate with them, so they are evaluated as written, not remapped
 *  onto equivalent beziers. */
export type EasePreset = 'linear' | 'easeInOut' | 'easeIn' | 'easeOut';

/**
 * Bezier handles on a keyframe, in normalised segment space (x = time, y =
 * value). A segment uses the OUTgoing handle of the keyframe it leaves and the
 * INcoming handle of the one it arrives at — the pair that the graph editor
 * shows either side of a point.
 */
export interface EaseHandles {
  in?: [number, number];
  out?: [number, number];
}

export type KeyframeEase = EasePreset | EaseHandles;

export interface KeyframeProps {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  rotation?: number;
  opacity?: number;
  fontSize?: number;
  /**
   * Audio level, 0–1. Unlike the transform props this one is heard, not seen —
   * the preview applies it to the media element and the export bakes it into
   * the ffmpeg `volume` filter. When ANY keyframe carries `volume`, the
   * interpolated value REPLACES the clip's base `volume` at that time; with no
   * volume keyframes the base applies unchanged.
   */
  volume?: number;
}

export interface Keyframe {
  tMs: number;
  props: KeyframeProps;
  ease?: KeyframeEase;
  animationPreset?: {
    name: string;
    category: 'entrance' | 'emphasis' | 'exit';
    loop?: boolean;
    base?: {
      x: number;
      y: number;
      width: number;
      height: number;
      rotation: number;
      fontSize: number;
    };
  };
}

/** Neutral handles: the cubic through them is the straight line. */
export const DEFAULT_OUT_HANDLE: [number, number] = [1 / 3, 1 / 3];
export const DEFAULT_IN_HANDLE: [number, number] = [2 / 3, 2 / 3];

export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

export const applyEasePreset = (t: number, ease?: string): number => {
  if (!ease || ease === 'linear') return t;
  if (ease === 'easeInOut') {
    return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
  }
  if (ease === 'easeIn') return t * t;
  if (ease === 'easeOut') return 1 - (1 - t) * (1 - t);
  return t;
};

/**
 * Evaluate a cubic bezier with endpoints (0,0) and (1,1) at time `t`.
 *
 * The curve is parametric, so the value at a given TIME needs the parameter s
 * where x(s) = t solved first. Newton converges in a few steps for the
 * monotone-in-x curves a graph editor produces; the bisection fallback keeps a
 * user-dragged handle that makes x non-monotone from spinning.
 */
export const cubicBezierEase = (
  t: number,
  p1: [number, number],
  p2: [number, number]
): number => {
  if (t <= 0) return 0;
  if (t >= 1) return 1;

  const x1 = p1[0];
  const y1 = p1[1];
  const x2 = p2[0];
  const y2 = p2[1];

  const curve = (a: number, b: number, s: number) => {
    const u = 1 - s;
    return 3 * u * u * s * a + 3 * u * s * s * b + s * s * s;
  };
  const slope = (a: number, b: number, s: number) => {
    const u = 1 - s;
    return 3 * u * u * a + 6 * u * s * (b - a) + 3 * s * s * (1 - b);
  };

  let s = t;
  for (let i = 0; i < 8; i++) {
    const x = curve(x1, x2, s) - t;
    if (Math.abs(x) < 1e-6) return curve(y1, y2, s);
    const d = slope(x1, x2, s);
    if (Math.abs(d) < 1e-6) break;
    s -= x / d;
  }

  let lo = 0;
  let hi = 1;
  s = t;
  for (let i = 0; i < 24; i++) {
    const x = curve(x1, x2, s);
    if (Math.abs(x - t) < 1e-6) break;
    if (x < t) lo = s;
    else hi = s;
    s = (lo + hi) / 2;
  }
  return curve(y1, y2, s);
};

/**
 * The eased progress across one segment.
 *
 * Handles win when either end has them; otherwise the segment falls back to the
 * preset it always used, so documents authored before the graph editor animate
 * exactly as they did.
 */
export const easeSegment = (
  rawT: number,
  prevEase: KeyframeEase | undefined,
  nextEase: KeyframeEase | undefined
): number => {
  const out =
    prevEase && typeof prevEase === 'object' ? prevEase.out : undefined;
  const inn = nextEase && typeof nextEase === 'object' ? nextEase.in : undefined;

  if (out || inn) {
    return cubicBezierEase(rawT, out || DEFAULT_OUT_HANDLE, inn || DEFAULT_IN_HANDLE);
  }

  const preset =
    (typeof nextEase === 'string' ? nextEase : undefined) ||
    (typeof prevEase === 'string' ? prevEase : undefined) ||
    'linear';
  return applyEasePreset(rawT, preset);
};

export interface InterpolatedProps {
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  opacity: number;
  /** Always resolved — the base font size when no keyframe sets it. */
  fontSize: number;
  /** Always resolved — the base `volume` when no keyframe sets it. */
  volume: number;
}

export interface KeyframedClip extends KeyframeProps {
  keyframes?: Keyframe[];
}

const keyframeDefaults = (clip: KeyframedClip): InterpolatedProps => ({
  x: clip.x == null ? 0 : clip.x,
  y: clip.y == null ? 0 : clip.y,
  width: clip.width == null ? 1 : clip.width,
  height: clip.height == null ? 1 : clip.height,
  rotation: clip.rotation == null ? 0 : clip.rotation,
  opacity: clip.opacity == null ? 1 : clip.opacity,
  fontSize: clip.fontSize == null ? 16 : clip.fontSize,
  volume: clip.volume == null ? 1 : clip.volume,
});

const interpolateLegacyKeyframes = (
  kfs: Keyframe[],
  relativeMs: number,
  defaults: InterpolatedProps
): InterpolatedProps => {
  const sorted = [...kfs].sort((a, b) => a.tMs - b.tMs);
  const at = (kf: Keyframe): InterpolatedProps => ({
    x: kf.props.x == null ? defaults.x : kf.props.x,
    y: kf.props.y == null ? defaults.y : kf.props.y,
    width: kf.props.width == null ? defaults.width : kf.props.width,
    height: kf.props.height == null ? defaults.height : kf.props.height,
    rotation: kf.props.rotation == null ? defaults.rotation : kf.props.rotation,
    opacity: kf.props.opacity == null ? defaults.opacity : kf.props.opacity,
    fontSize: kf.props.fontSize == null ? defaults.fontSize : kf.props.fontSize,
    volume: kf.props.volume == null ? defaults.volume : kf.props.volume,
  });

  if (relativeMs <= sorted[0].tMs) return at(sorted[0]);
  if (relativeMs >= sorted[sorted.length - 1].tMs) return at(sorted[sorted.length - 1]);

  let prev = sorted[0];
  let next = sorted[0];
  for (let i = 0; i < sorted.length - 1; i++) {
    if (relativeMs >= sorted[i].tMs && relativeMs <= sorted[i + 1].tMs) {
      prev = sorted[i];
      next = sorted[i + 1];
      break;
    }
  }

  const range = next.tMs - prev.tMs;
  const rawT = range > 0 ? (relativeMs - prev.tMs) / range : 0;
  const t = easeSegment(rawT, prev.ease, next.ease);
  const a = at(prev);
  const b = at(next);
  return {
    x: lerp(a.x, b.x, t),
    y: lerp(a.y, b.y, t),
    width: lerp(a.width, b.width, t),
    height: lerp(a.height, b.height, t),
    rotation: lerp(a.rotation, b.rotation, t),
    opacity: lerp(a.opacity, b.opacity, t),
    fontSize: lerp(a.fontSize, b.fontSize, t),
    volume: lerp(a.volume, b.volume, t),
  };
};

export const KEYFRAME_PROP_NAMES = [
  'x', 'y', 'width', 'height', 'rotation', 'opacity', 'fontSize', 'volume',
] as const;

const interpolateKeyframeProperty = (
  frames: Keyframe[],
  prop: keyof InterpolatedProps,
  relativeMs: number
): number => {
  const sorted = [...frames].sort((a, b) => a.tMs - b.tMs);
  const valueAt = (frame: Keyframe) => frame.props[prop]!;
  if (relativeMs <= sorted[0].tMs) return valueAt(sorted[0]);
  if (relativeMs >= sorted[sorted.length - 1].tMs) return valueAt(sorted[sorted.length - 1]);
  let prev = sorted[0];
  let next = sorted[0];
  for (let i = 0; i < sorted.length - 1; i++) {
    if (relativeMs >= sorted[i].tMs && relativeMs <= sorted[i + 1].tMs) {
      prev = sorted[i];
      next = sorted[i + 1];
      break;
    }
  }
  const range = next.tMs - prev.tMs;
  const rawT = range > 0 ? (relativeMs - prev.tMs) / range : 0;
  return lerp(valueAt(prev), valueAt(next), easeSegment(rawT, prev.ease, next.ease));
};

const interpolateKeyframeGroup = (
  frames: Keyframe[],
  relativeMs: number
): Partial<InterpolatedProps> => {
  const result: Partial<InterpolatedProps> = {};
  for (const prop of KEYFRAME_PROP_NAMES) {
    const own = frames.filter((frame) => frame.props[prop] !== undefined);
    if (own.length) result[prop] = interpolateKeyframeProperty(own, prop, relativeMs);
  }
  return result;
};

const interpolateComposedKeyframes = (
  kfs: Keyframe[],
  relativeMs: number,
  defaults: InterpolatedProps
): InterpolatedProps => {
  const result = { ...defaults };
  let hasOpacity = false;

  for (const category of ['entrance', 'emphasis', 'exit'] as const) {
    const frames = kfs.filter((frame) => frame.animationPreset?.category === category);
    if (!frames.length) continue;
    const cycleMs = category === 'emphasis' && frames[0].animationPreset?.loop
      ? Math.max(...frames.map((frame) => frame.tMs))
      : 0;
    const sampleMs = cycleMs > 0 && relativeMs > cycleMs ? relativeMs % cycleMs : relativeMs;
    const props = interpolateKeyframeGroup(frames, sampleMs);
    const snapshot = frames[0].animationPreset?.base;
    const presetBase = snapshot ? { ...defaults, ...snapshot } : defaults;
    for (const prop of ['x', 'y', 'rotation'] as const) {
      if (props[prop] !== undefined) result[prop] += props[prop]! - presetBase[prop];
    }
    for (const prop of ['width', 'height', 'fontSize'] as const) {
      if (props[prop] !== undefined) {
        result[prop] = presetBase[prop] === 0 ? 0 : result[prop] * props[prop]! / presetBase[prop];
      }
    }
    if (props.opacity !== undefined) {
      result.opacity = hasOpacity ? result.opacity * props.opacity : props.opacity;
      hasOpacity = true;
    }
  }

  const manual = kfs.filter((frame) => !frame.animationPreset);
  if (manual.length) {
    const manualProps = interpolateLegacyKeyframes(manual, relativeMs, defaults);
    for (const prop of KEYFRAME_PROP_NAMES) {
      if (manual.some((frame) => frame.props[prop] !== undefined)) {
        result[prop] = manualProps[prop];
      }
    }
  }
  return result;
};

/** The animated transform of a clip at `relativeMs` into its own timeline. */
export const interpolateClipKeyframes = (
  clip: KeyframedClip,
  relativeMs: number
): InterpolatedProps => {
  const defaults = keyframeDefaults(clip);
  const kfs = clip.keyframes || [];
  if (kfs.length === 0) return defaults;
  return kfs.some((frame) => frame.animationPreset)
    ? interpolateComposedKeyframes(kfs, relativeMs, defaults)
    : interpolateLegacyKeyframes(kfs, relativeMs, defaults);
};

/** True when at least one keyframe carries `volume` — the keyframed values
 *  then replace the clip's base `volume` instead of multiplying it. */
export const hasVolumeKeyframes = (clip: KeyframedClip): boolean =>
  (clip.keyframes || []).some((kf) => kf.props.volume !== undefined);

/**
 * The clip's effective volume at `relativeMs` into its own timeline, clamped
 * to [0,1]. This is the ONE composition rule both sides share: the preview
 * multiplies the result by track gain (and duck gain) per tick; the export
 * samples it into the ffmpeg `volume` expression. Fades stay separate and
 * multiply downstream of it on both sides.
 */
export const volumeAtClipTime = (
  clip: KeyframedClip,
  relativeMs: number
): number => {
  const base = clip.volume == null ? 1 : clip.volume;
  const v = hasVolumeKeyframes(clip)
    ? interpolateClipKeyframes(clip, relativeMs).volume
    : base;
  return Math.max(0, Math.min(1, v));
};

/* ------------------------------------------------------------------------- *
 * Splitting keyframes at a cut
 * ------------------------------------------------------------------------- */

interface StraddlePlan {
  firstOut: [number, number];
  boundaryIn: [number, number];
  boundaryOut: [number, number];
  secondIn: [number, number];
  midSide?: 'first' | 'second';
  midIn?: [number, number];
  midOut?: [number, number];
}

const cloneKeyframe = (frame: Keyframe): Keyframe => ({
  ...frame,
  props: { ...frame.props },
  ...(frame.ease && typeof frame.ease === 'object'
    ? { ease: { ...frame.ease } }
    : {}),
});

const keyframeGroups = (frames: Keyframe[]): Keyframe[][] => [
  frames.filter((frame) => !frame.animationPreset),
  ...(['entrance', 'emphasis', 'exit'] as const).map((category) =>
    frames.filter((frame) => frame.animationPreset?.category === category)
  ),
].filter((group) => group.length);

const sortFrames = (frames: Keyframe[]): Keyframe[] =>
  frames
    .map((frame, order) => ({ frame, order }))
    .sort((a, b) => a.frame.tMs - b.frame.tMs || a.order - b.order)
    .map(({ frame }) => frame);

/** The cubic that is mathematically identical to a shorthand curve. A
 *  quadratic maps exactly onto a cubic through degree elevation, so splitting
 *  these never changes the authored shape. */
const presetCubic = (
  ease: string | undefined
): { out: [number, number]; in: [number, number] } => {
  if (ease === 'easeIn') return { out: [1 / 3, 0], in: [2 / 3, 1 / 3] };
  if (ease === 'easeOut') return { out: [1 / 3, 2 / 3], in: [2 / 3, 1] };
  return { out: [...DEFAULT_OUT_HANDLE], in: [...DEFAULT_IN_HANDLE] };
};

const cubicAxis = (a: number, b: number, s: number): number => {
  const u = 1 - s;
  return 3 * u * u * s * a + 3 * u * s * s * b + s * s * s;
};

const cubicAxisSlope = (a: number, b: number, s: number): number => {
  const u = 1 - s;
  return 3 * u * u * a + 6 * u * s * (b - a) + 3 * s * s * (1 - b);
};

/** The bezier parameter whose x is `target`. Time is not the parameter: the
 *  curve is parametric, so x must be inverted first. */
const solveBezierParam = (a: number, b: number, target: number): number => {
  let s = target;
  for (let i = 0; i < 8; i++) {
    const x = cubicAxis(a, b, s) - target;
    if (Math.abs(x) < 1e-6) return s;
    const slope = cubicAxisSlope(a, b, s);
    if (Math.abs(slope) < 1e-6) break;
    s -= x / slope;
  }
  let lo = 0;
  let hi = 1;
  s = target;
  for (let i = 0; i < 24; i++) {
    const x = cubicAxis(a, b, s);
    if (Math.abs(x - target) < 1e-6) break;
    if (x < target) lo = s;
    else hi = s;
    s = (lo + hi) / 2;
  }
  return s;
};

const scaleHandle = (
  x: number,
  y: number,
  xScale: number,
  yScale: number,
  fallback: [number, number]
): [number, number] => [
  Math.abs(xScale) < 1e-9 ? fallback[0] : x / xScale,
  Math.abs(yScale) < 1e-9 ? fallback[1] : y / yScale,
];

/** Split one cubic ease at the fraction `f` of its time span, returning handles
 *  for both halves normalised to their own segments (de Casteljau). */
const splitCubicEase = (
  out: [number, number],
  inn: [number, number],
  f: number
): Omit<StraddlePlan, 'midSide' | 'midIn' | 'midOut'> => {
  const s = solveBezierParam(out[0], inn[0], f);
  const yF = cubicAxis(out[1], inn[1], s);
  const ax = lerp(0, out[0], s);
  const ay = lerp(0, out[1], s);
  const bx = lerp(out[0], inn[0], s);
  const by = lerp(out[1], inn[1], s);
  const cx = lerp(inn[0], 1, s);
  const cy = lerp(inn[1], 1, s);
  const dx = lerp(ax, bx, s);
  const dy = lerp(ay, by, s);
  const ex = lerp(bx, cx, s);
  const ey = lerp(by, cy, s);
  return {
    firstOut: scaleHandle(ax, ay, f, yF, [...DEFAULT_OUT_HANDLE]),
    boundaryIn: scaleHandle(dx, dy, f, yF, [...DEFAULT_IN_HANDLE]),
    boundaryOut: scaleHandle(ex - f, ey - yF, 1 - f, 1 - yF, [...DEFAULT_OUT_HANDLE]),
    secondIn: scaleHandle(cx - f, cy - yF, 1 - f, 1 - yF, [...DEFAULT_IN_HANDLE]),
  };
};

type EdgeEase =
  | { kind: 'cubic'; out: [number, number]; in: [number, number] }
  | { kind: 'inOut' };

const edgeEase = (prev: Keyframe, next: Keyframe): EdgeEase => {
  const out = prev.ease && typeof prev.ease === 'object' ? prev.ease.out : undefined;
  const inn = next.ease && typeof next.ease === 'object' ? next.ease.in : undefined;
  if (out || inn) {
    return {
      kind: 'cubic',
      out: out ? ([...out] as [number, number]) : [...DEFAULT_OUT_HANDLE],
      in: inn ? ([...inn] as [number, number]) : [...DEFAULT_IN_HANDLE],
    };
  }
  const preset =
    (typeof next.ease === 'string' ? next.ease : undefined) ??
    (typeof prev.ease === 'string' ? prev.ease : undefined) ??
    'linear';
  if (preset === 'easeInOut') return { kind: 'inOut' };
  return { kind: 'cubic', ...presetCubic(preset) };
};

/** Plan the two halves of one straddled segment. `easeInOut` is piecewise, so
 *  the half it crosses needs a midpoint frame; the other half is a single
 *  cubic and needs none. */
const planStraddle = (prev: Keyframe, next: Keyframe, f: number): StraddlePlan => {
  const ease = edgeEase(prev, next);
  if (ease.kind === 'cubic') return splitCubicEase(ease.out, ease.in, f);

  const easeIn = presetCubic('easeIn');
  const easeOut = presetCubic('easeOut');
  if (f < 0.5) {
    const split = splitCubicEase(easeIn.out, easeIn.in, f / 0.5);
    return {
      ...split,
      secondIn: [...easeOut.in] as [number, number],
      midSide: 'second',
      midIn: split.secondIn,
      midOut: [...easeOut.out] as [number, number],
    };
  }
  if (f > 0.5) {
    const split = splitCubicEase(easeOut.out, easeOut.in, (f - 0.5) / 0.5);
    return {
      firstOut: [...easeIn.out] as [number, number],
      boundaryIn: split.boundaryIn,
      boundaryOut: split.boundaryOut,
      secondIn: split.secondIn,
      midSide: 'first',
      midIn: [...easeIn.in] as [number, number],
      midOut: split.firstOut,
    };
  }
  return {
    firstOut: [...easeIn.out] as [number, number],
    boundaryIn: [...easeIn.in] as [number, number],
    boundaryOut: [...easeOut.out] as [number, number],
    secondIn: [...easeOut.in] as [number, number],
  };
};

/** A boundary/helper frame carries only the props this group animates — a
 *  group must never claim props it never touched and override another group. */
const boundaryProps = (
  clip: VideoClip,
  frames: Keyframe[],
  tMs: number,
  presetBase: NonNullable<Keyframe['animationPreset']>['base']
): KeyframeProps => {
  const values = interpolateClipKeyframes(
    { ...clip, ...(presetBase ?? {}), keyframes: frames },
    tMs
  );
  const props: KeyframeProps = {};
  for (const prop of KEYFRAME_PROP_NAMES) {
    if (frames.some((frame) => frame.props[prop] !== undefined)) {
      props[prop] = values[prop];
    }
  }
  return props;
};

const makeFrame = (
  tMs: number,
  props: KeyframeProps,
  preset: Keyframe['animationPreset'],
  ease?: KeyframeEase
): Keyframe => ({
  tMs,
  props,
  ...(ease !== undefined ? { ease } : {}),
  ...(preset ? { animationPreset: preset } : {}),
});

/** Give a retained frame the outgoing half of the split segment while keeping
 *  its incoming side exactly as authored. A string preset already governs the
 *  previous segment as its next frame, so it is duplicated: the untouched copy
 *  ends that segment, the copy with handles starts the split one. */
const framesWithOut = (
  frame: Keyframe,
  out: [number, number],
  firstInGroup: boolean
): Keyframe[] => {
  if (frame.ease && typeof frame.ease === 'object') {
    return [{ ...cloneKeyframe(frame), ease: { ...frame.ease, out } }];
  }
  const start: Keyframe = { ...cloneKeyframe(frame), ease: { out } };
  return firstInGroup ? [start] : [cloneKeyframe(frame), start];
};

/** Mirror of `framesWithOut` for a retained frame starting a split segment. */
const framesWithIn = (
  frame: Keyframe,
  inn: [number, number],
  lastInGroup: boolean
): Keyframe[] => {
  if (frame.ease && typeof frame.ease === 'object') {
    return [{ ...cloneKeyframe(frame), ease: { ...frame.ease, in: inn } }];
  }
  const end: Keyframe = { ...cloneKeyframe(frame), ease: { in: inn } };
  return lastInGroup ? [end] : [end, cloneKeyframe(frame)];
};

const splitKeyframeGroup = (
  clip: VideoClip,
  groupFrames: Keyframe[],
  cutOffsetMs: number,
  side: 'first' | 'second'
): Keyframe[] => {
  const sorted = sortFrames(groupFrames);
  const preset = sorted[0]?.animationPreset;
  const category = preset?.category;
  const firstMs = sorted[0].tMs;
  const lastMs = sorted[sorted.length - 1].tMs;
  const presetBase = preset?.base;

  // A looping emphasis repeats on its own cycle; both cuts keep it running.
  if (category === 'emphasis' && preset?.loop) return sorted.map(cloneKeyframe);
  // A finished entrance must not replay after the hold, and an exit that has
  // not started belongs only to the resumed window.
  if (side === 'second' && category === 'entrance' && cutOffsetMs >= lastMs) return [];
  if (side === 'first' && category === 'exit' && cutOffsetMs <= firstMs) return [];

  const exact = sorted.filter((frame) => frame.tMs === cutOffsetMs);
  const before = sorted.filter((frame) => frame.tMs < cutOffsetMs);
  const after = sorted.filter((frame) => frame.tMs > cutOffsetMs);
  const propsAt = (tMs: number) => boundaryProps(clip, sorted, tMs, presetBase);

  if (exact.length) {
    if (side === 'first') {
      return sortFrames([...before.map(cloneKeyframe), ...exact.map(cloneKeyframe)]);
    }
    return sortFrames([
      ...exact.map((frame) => ({ ...cloneKeyframe(frame), tMs: 0 })),
      ...after.map((frame) => ({ ...cloneKeyframe(frame), tMs: frame.tMs - cutOffsetMs })),
    ]);
  }

  if (side === 'first') {
    if (!before.length) {
      return [makeFrame(cutOffsetMs, propsAt(cutOffsetMs), preset)];
    }
    if (!after.length) {
      return before.map(cloneKeyframe);
    }
    const prev = before[before.length - 1];
    const next = after[0];
    const plan = planStraddle(
      prev,
      next,
      (cutOffsetMs - prev.tMs) / (next.tMs - prev.tMs)
    );
    const out = before.slice(0, -1).map(cloneKeyframe);
    out.push(...framesWithOut(prev, plan.firstOut, before.length === 1));
    if (plan.midSide === 'first' && plan.midIn && plan.midOut) {
      const midMs = prev.tMs + (next.tMs - prev.tMs) / 2;
      out.push(makeFrame(midMs, propsAt(midMs), preset, { in: plan.midIn, out: plan.midOut }));
    }
    out.push(makeFrame(cutOffsetMs, propsAt(cutOffsetMs), preset, { in: plan.boundaryIn }));
    return sortFrames(out);
  }

  if (!after.length) {
    return [makeFrame(0, propsAt(cutOffsetMs), preset)];
  }
  if (!before.length) {
    return sortFrames(
      after.map((frame) => ({ ...cloneKeyframe(frame), tMs: frame.tMs - cutOffsetMs }))
    );
  }
  const prev = before[before.length - 1];
  const next = after[0];
  const plan = planStraddle(
    prev,
    next,
    (cutOffsetMs - prev.tMs) / (next.tMs - prev.tMs)
  );
  const out: Keyframe[] = [
    makeFrame(0, propsAt(cutOffsetMs), preset, { out: plan.boundaryOut }),
  ];
  if (plan.midSide === 'second' && plan.midIn && plan.midOut) {
    const midMs = prev.tMs + (next.tMs - prev.tMs) / 2;
    out.push(makeFrame(midMs - cutOffsetMs, propsAt(midMs), preset, {
      in: plan.midIn,
      out: plan.midOut,
    }));
  }
  out.push(
    ...framesWithIn(next, plan.secondIn, after.length === 1).map((frame) => ({
      ...frame,
      tMs: frame.tMs - cutOffsetMs,
    }))
  );
  out.push(
    ...after.slice(1).map((frame) => ({
      ...cloneKeyframe(frame),
      tMs: frame.tMs - cutOffsetMs,
    }))
  );
  return sortFrames(out);
};

/**
 * Divide a clip's keyframes at `cutOffsetMs` into the frames for the window
 * ending at the cut (`first`) and the window starting at it (`second`). The
 * second half's times are rebased to the cut.
 *
 * Each group (manual, entrance, emphasis, exit) is split independently. A
 * segment that straddles the cut gets a boundary frame carrying the original's
 * interpolated value and the exact easing handles for both halves, so the two
 * windows evaluate exactly as the unsplit clip did. `splitClip` uses the same
 * helper, which keeps a split and a Freeze Frame continuous in the same way.
 */
export const splitKeyframes = (
  clip: VideoClip,
  cutOffsetMs: number
): { first: Keyframe[]; second: Keyframe[] } => {
  const groups = keyframeGroups(clip.keyframes ?? []);
  return {
    first: sortFrames(
      groups.flatMap((group) => splitKeyframeGroup(clip, group, cutOffsetMs, 'first'))
    ),
    second: sortFrames(
      groups.flatMap((group) => splitKeyframeGroup(clip, group, cutOffsetMs, 'second'))
    ),
  };
};

/**
 * These same functions as JavaScript source, for the injected frame renderer.
 * Everything the exported functions close over is included, so the block is
 * self-contained and can simply be prepended to a script.
 */
export const keyframesSource = (): string => {
  const decl = (name: string, value: unknown) => `const ${name} = ${String(value)};`;
  return [
    `const DEFAULT_OUT_HANDLE = ${JSON.stringify(DEFAULT_OUT_HANDLE)};`,
    `const DEFAULT_IN_HANDLE = ${JSON.stringify(DEFAULT_IN_HANDLE)};`,
    decl('lerp', lerp),
    decl('applyEasePreset', applyEasePreset),
    decl('cubicBezierEase', cubicBezierEase),
    decl('easeSegment', easeSegment),
    decl('keyframeDefaults', keyframeDefaults),
    decl('interpolateLegacyKeyframes', interpolateLegacyKeyframes),
    `const KEYFRAME_PROP_NAMES = ${JSON.stringify(KEYFRAME_PROP_NAMES)};`,
    decl('interpolateKeyframeProperty', interpolateKeyframeProperty),
    decl('interpolateKeyframeGroup', interpolateKeyframeGroup),
    decl('interpolateComposedKeyframes', interpolateComposedKeyframes),
    decl('interpolateClipKeyframes', interpolateClipKeyframes),
    decl('hasVolumeKeyframes', hasVolumeKeyframes),
    decl('volumeAtClipTime', volumeAtClipTime),
  ].join('\n');
};
