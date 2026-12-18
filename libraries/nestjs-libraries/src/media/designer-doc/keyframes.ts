/**
 * Keyframe interpolation — the single place easing is evaluated.
 *
 * The canvas preview imports these; the video frame renderer, which runs in a
 * headless page and cannot import, is handed the same functions as source (see
 * `keyframesSource`). A hand-written second copy is how an exported mp4 ends up
 * easing differently from the preview it was authored in.
 */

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
  for (let i = 0; i < 12; i++) {
    const x = curve(x1, x2, s) - t;
    if (Math.abs(x) < 1e-10) return curve(y1, y2, s);
    const d = slope(x1, x2, s);
    if (Math.abs(d) < 1e-6) break;
    s -= x / d;
  }

  let lo = 0;
  let hi = 1;
  s = t;
  for (let i = 0; i < 50; i++) {
    const x = curve(x1, x2, s);
    if (Math.abs(x - t) < 1e-10) break;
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

const KEYFRAME_PROP_NAMES = [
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
      // Preset opacity is a MULTIPLIER on the clip's base opacity: a preset
      // frame of 1 plays the clip at its authored opacity and 0.5 halves it.
      // Like the scale props it is never absolute, so a 60% clip stays at 60%
      // after a Pop entrance and fades from 60% on a Fade Out exit. Categories
      // still compose multiplicatively with each other.
      result.opacity *= props.opacity;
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

/* -------------------------------------------------------------------------
 * Splitting keyframes at a cut
 *
 * A clip's keyframes are relative to its own start, so a split has to give
 * each half the frames for its own window and re-base the second half. A
 * segment that straddles the cut needs a boundary frame carrying the original
 * interpolated value, otherwise the windowed segment loses an end and holds
 * its nearest frame. The boundary frame is not enough on its own: a shorter
 * segment reusing the same ease is re-stretched, so the straddled segment is
 * subdivided (de Casteljau for handle eases; exact bezier handles for the
 * quadratic presets) and the surrounding segments keep their authored shape.
 *
 * Presets are grouped the way `interpolateComposedKeyframes` groups them —
 * the manual frames, then one group per preset category — and a boundary
 * frame only carries the props its group actually animates, so it cannot pin
 * a prop another group owns.
 * ---------------------------------------------------------------------- */

type CurvePoint = [number, number];

interface KeyframeSplitGroup {
  frames: Keyframe[];
  category?: NonNullable<Keyframe['animationPreset']>['category'];
  preset?: NonNullable<Keyframe['animationPreset']>;
  loop: boolean;
}

interface SplitGroup {
  first: Keyframe[];
  second: Keyframe[];
}

const PRESET_SEGMENT_CURVES: Record<
  Exclude<EasePreset, 'easeInOut'>,
  readonly [CurvePoint, CurvePoint]
> = {
  linear: [DEFAULT_OUT_HANDLE, DEFAULT_IN_HANDLE],
  easeIn: [[1 / 3, 0], [2 / 3, 1 / 3]],
  easeOut: [[1 / 3, 2 / 3], [2 / 3, 1]],
};

const clonePreset = (
  preset: NonNullable<Keyframe['animationPreset']>
): NonNullable<Keyframe['animationPreset']> => ({
  ...preset,
  ...(preset.base ? { base: { ...preset.base } } : {}),
});

/** One joined cubic segment: outgoing handle of the left frame and incoming
 *  handle of the right one. */
const segmentCurve = (prev: Keyframe, next: Keyframe): {
  c1: CurvePoint;
  c2: CurvePoint;
} | {
  pieces: [
    { c1: CurvePoint; c2: CurvePoint },
    { c1: CurvePoint; c2: CurvePoint },
  ];
} => {
  const out = typeof prev.ease === 'object' ? prev.ease?.out : undefined;
  const inn = typeof next.ease === 'object' ? next.ease?.in : undefined;
  if (out || inn) {
    return { c1: out ?? DEFAULT_OUT_HANDLE, c2: inn ?? DEFAULT_IN_HANDLE };
  }

  const preset =
    (typeof next.ease === 'string' ? next.ease : undefined) ??
    (typeof prev.ease === 'string' ? prev.ease : undefined) ??
    'linear';

  if (preset === 'easeInOut') {
    // Piecewise quadratic with a break in slope at its midpoint. Keeping the
    // shape exactly needs a frame there; each half is one quadratic curve.
    return {
      pieces: [
        { c1: [1 / 3, 0], c2: [2 / 3, 1 / 3] },
        { c1: [1 / 3, 2 / 3], c2: [2 / 3, 1] },
      ],
    };
  }

  const curve = PRESET_SEGMENT_CURVES[preset as keyof typeof PRESET_SEGMENT_CURVES]
    ?? PRESET_SEGMENT_CURVES.linear;
  return { c1: curve[0], c2: curve[1] };
};

const curveCoord = (a: number, b: number, s: number): number => {
  const u = 1 - s;
  return 3 * u * u * s * a + 3 * u * s * s * b + s * s * s;
};

const curveSlope = (a: number, b: number, s: number): number => {
  const u = 1 - s;
  return 3 * u * u * a + 6 * u * s * (b - a) + 3 * s * s * (1 - b);
};

/** The bezier parameter whose x is `x`, the inverse `cubicBezierEase` solves
 *  for. Kept separate because subdividing needs the parameter, not the value. */
const bezierParameterAtX = (
  p1: CurvePoint,
  p2: CurvePoint,
  x: number
): number => {
  if (x <= 0) return 0;
  if (x >= 1) return 1;

  let s = x;
  for (let i = 0; i < 12; i++) {
    const current = curveCoord(p1[0], p2[0], s) - x;
    if (Math.abs(current) < 1e-10) return s;
    const d = curveSlope(p1[0], p2[0], s);
    if (Math.abs(d) < 1e-6) break;
    s -= current / d;
  }

  let lo = 0;
  let hi = 1;
  s = x;
  for (let i = 0; i < 50; i++) {
    const current = curveCoord(p1[0], p2[0], s);
    if (Math.abs(current - x) < 1e-10) break;
    if (current < x) lo = s;
    else hi = s;
    s = (lo + hi) / 2;
  }
  return s;
};

/** Subdivide a normalized cubic at x = fraction and return the two curves,
 *  each rescaled back onto [0,1]×[0,1]. */
const subdivideCurve = (
  c1: CurvePoint,
  c2: CurvePoint,
  fraction: number
): {
  leftOut: CurvePoint;
  leftIn: CurvePoint;
  rightOut: CurvePoint;
  rightIn: CurvePoint;
} => {
  const s = bezierParameterAtX(c1, c2, fraction);
  const p0: CurvePoint = [0, 0];
  const p3: CurvePoint = [1, 1];

  const lerpPoint = (a: CurvePoint, b: CurvePoint): CurvePoint => [
    lerp(a[0], b[0], s),
    lerp(a[1], b[1], s),
  ];
  const a1 = lerpPoint(p0, c1);
  const a2 = lerpPoint(c1, c2);
  const a3 = lerpPoint(c2, p3);
  const b1 = lerpPoint(a1, a2);
  const b2 = lerpPoint(a2, a3);
  const cut = lerpPoint(b1, b2);

  const scalePoint = (
    point: CurvePoint,
    from: CurvePoint,
    width: number,
    height: number
  ): CurvePoint => [
    width === 0 ? 0 : (point[0] - from[0]) / width,
    height === 0 ? 0 : (point[1] - from[1]) / height,
  ];

  return {
    leftOut: scalePoint(a1, p0, cut[0], cut[1]),
    leftIn: scalePoint(b1, p0, cut[0], cut[1]),
    rightOut: scalePoint(b2, cut, 1 - cut[0], 1 - cut[1]),
    rightIn: scalePoint(a3, cut, 1 - cut[0], 1 - cut[1]),
  };
};

const easeObject = (ease: Keyframe['ease']): EaseHandles =>
  typeof ease === 'object' && ease ? { ...ease } : {};

/**
 * Rewrite every segment of a group as explicit bezier handles, inserting the
 * midpoint frame `easeInOut` needs. This does not change how the group plays;
 * it makes a cut inside one segment exactly subdividable while leaving the
 * segments either side of it untouched.
 */
const toExplicitEases = (
  frames: Keyframe[],
  valueAt: (ms: number) => KeyframeProps
): Keyframe[] => {
  if (frames.length < 2) return frames.map((frame) => ({ ...frame }));

  const out: Keyframe[] = [{ ...frames[0], ease: easeObject(frames[0].ease) }];
  const segments: {
    from: number;
    to: number;
    c1: CurvePoint;
    c2: CurvePoint;
  }[] = [];
  let current = 0;

  for (let i = 0; i < frames.length - 1; i++) {
    const prev = frames[i];
    const next = frames[i + 1];
    const curve = segmentCurve(prev, next);

    if ('pieces' in curve) {
      const midMs = (prev.tMs + next.tMs) / 2;
      const mid: Keyframe = {
        tMs: midMs,
        props: valueAt(midMs),
        ...(prev.animationPreset
          ? { animationPreset: clonePreset(prev.animationPreset) }
          : {}),
      };
      out.push({ ...mid, ease: { in: curve.pieces[0].c2, out: curve.pieces[1].c1 } });
      out.push({ ...next, ease: easeObject(next.ease) });
      segments.push({
        from: current,
        to: out.length - 2,
        c1: curve.pieces[0].c1,
        c2: curve.pieces[0].c2,
      });
      segments.push({
        from: out.length - 2,
        to: out.length - 1,
        c1: curve.pieces[1].c1,
        c2: curve.pieces[1].c2,
      });
      current = out.length - 1;
    } else {
      out.push({ ...next, ease: easeObject(next.ease) });
      segments.push({
        from: current,
        to: out.length - 1,
        c1: curve.c1,
        c2: curve.c2,
      });
      current = out.length - 1;
    }
  }

  for (const segment of segments) {
    out[segment.from].ease = {
      ...easeObject(out[segment.from].ease),
      out: segment.c1,
    };
    out[segment.to].ease = {
      ...easeObject(out[segment.to].ease),
      in: segment.c2,
    };
  }

  return out;
};

const groupKeyframesForSplit = (keyframes: Keyframe[]): KeyframeSplitGroup[] => {
  const groups: KeyframeSplitGroup[] = [];

  const manual = keyframes.filter((frame) => !frame.animationPreset);
  if (manual.length) groups.push({ frames: manual, loop: false });

  for (const category of ['entrance', 'emphasis', 'exit'] as const) {
    const frames = keyframes.filter(
      (frame) => frame.animationPreset?.category === category
    );
    if (!frames.length) continue;
    const preset = frames[0].animationPreset!;
    groups.push({
      frames,
      category,
      preset,
      loop: !!preset.loop,
    });
  }

  return groups;
};

const groupProps = (frames: Keyframe[]): readonly (keyof KeyframeProps)[] =>
  KEYFRAME_PROP_NAMES.filter((prop) =>
    frames.some((frame) => frame.props[prop] !== undefined)
  );

const groupValueClip = (
  clip: KeyframedClip,
  group: KeyframeSplitGroup,
  frames: Keyframe[]
): KeyframedClip => ({
  ...clip,
  ...(group.preset?.base ?? {}),
  keyframes: frames,
});

const presetBoundaryProps = (
  group: KeyframeSplitGroup,
  frames: Keyframe[],
  relativeMs: number
): KeyframeProps => {
  const cycleMs = group.category === 'emphasis' && group.preset?.loop
    ? Math.max(...frames.map((frame) => frame.tMs))
    : 0;
  const sampleMs = cycleMs > 0 && relativeMs > cycleMs ? relativeMs % cycleMs : relativeMs;
  const raw = interpolateKeyframeGroup(frames, sampleMs);
  const props: KeyframeProps = {};
  for (const prop of groupProps(group.frames)) {
    const value = raw[prop];
    if (value !== undefined) props[prop] = value;
  }
  return props;
};

const boundaryFrame = (
  clip: KeyframedClip,
  group: KeyframeSplitGroup,
  frames: Keyframe[],
  valueAtMs: number,
  tMs: number
): Keyframe => {
  // A preset frame stores the preset's raw per-group values. Its opacity is a
  // multiplier on the clip's base opacity at evaluation time, so storing the
  // already-composed opacity here would apply the base a second time when the
  // boundary is re-evaluated as the held value on the other half.
  if (group.preset) {
    return {
      tMs,
      props: presetBoundaryProps(group, frames, valueAtMs),
      animationPreset: clonePreset(group.preset),
    };
  }
  const values = interpolateClipKeyframes(
    groupValueClip(clip, group, frames),
    valueAtMs
  );
  const props: KeyframeProps = {};
  for (const prop of groupProps(group.frames)) {
    const value = values[prop];
    if (value !== undefined) props[prop] = value;
  }
  return { tMs, props };
};

/** True when dropping this group's held frame would not change any prop the
 *  group still sets. A preset opacity is a multiplier on the clip's base
 *  opacity, so a dropped entrance or exit can otherwise expose a different
 *  opacity than the original held at the cut. */
const heldIsNeutral = (
  clip: KeyframedClip,
  group: KeyframeSplitGroup,
  held: KeyframeProps
): boolean => {
  const defaults = keyframeDefaults(clip);
  const base = { ...defaults, ...(group.preset?.base ?? {}) };
  const others = (clip.keyframes ?? []).filter(
    (frame) => !group.frames.includes(frame)
  );
  for (const prop of groupProps(group.frames)) {
    const value = held[prop];
    if (value === undefined || prop === 'volume') continue;
    if (prop === 'opacity') {
      if (
        others.some(
          (frame) => !frame.animationPreset && frame.props.opacity !== undefined
        )
      ) {
        continue;
      }
      // Dropping a preset group removes its multiplier; it is neutral only
      // when that multiplier is 1, regardless of the clip's base opacity.
      if (Math.abs(value - 1) > 1e-9) return false;
    } else if (Math.abs(value - base[prop]) > 1e-9) {
      return false;
    }
  }
  return true;
};

const splitGroupAtCut = (
  clip: KeyframedClip,
  group: KeyframeSplitGroup,
  cutOffsetMs: number
): SplitGroup => {
  let frames = [...group.frames].sort((a, b) => a.tMs - b.tMs);
  const hasAt = frames.some((frame) => frame.tMs === cutOffsetMs);
  const before = frames.filter((frame) => frame.tMs < cutOffsetMs);
  const after = frames.filter((frame) => frame.tMs > cutOffsetMs);

  // A segment crosses the cut: give it explicit handles so each half can be
  // the exact sub-curve instead of a re-stretched copy.
  if (!hasAt && before.length && after.length) {
    const authored = frames;
    frames = toExplicitEases(frames, (ms) =>
      boundaryFrame(clip, group, authored, ms, ms).props
    );
  }

  const beforeFrames = frames.filter((frame) => frame.tMs < cutOffsetMs);
  const atFrames = frames.filter((frame) => frame.tMs === cutOffsetMs);
  const afterFrames = frames.filter((frame) => frame.tMs > cutOffsetMs);

  const first: Keyframe[] = [];
  const second: Keyframe[] = [];

  // An exit that starts after the cut has nothing to do on the first half —
  // unless its held value still replaces the clip's own (absolute opacity).
  const dropFromFirst =
    group.category === 'exit' &&
    !beforeFrames.length &&
    !atFrames.length &&
    heldIsNeutral(
      clip,
      group,
      boundaryFrame(clip, group, frames, cutOffsetMs, cutOffsetMs).props
    );
  if (!dropFromFirst) {
    const firstFrames = [...beforeFrames, ...atFrames].map((frame) => ({
      ...frame,
      ...(typeof frame.ease === 'object' ? { ease: { ...frame.ease } } : {}),
    }));
    first.push(...firstFrames);

    if (!atFrames.length && afterFrames.length) {
      const boundary = boundaryFrame(
        clip,
        group,
        frames,
        cutOffsetMs,
        cutOffsetMs
      );
      if (beforeFrames.length) {
        const prev = first[first.length - 1];
        const next = afterFrames[0];
        const fraction =
          (cutOffsetMs - prev.tMs) / (next.tMs - prev.tMs);
        const curve = subdivideCurve(
          easeObject(prev.ease).out ?? DEFAULT_OUT_HANDLE,
          easeObject(next.ease).in ?? DEFAULT_IN_HANDLE,
          fraction
        );
        prev.ease = { ...easeObject(prev.ease), out: curve.leftOut };
        boundary.ease = { in: curve.leftIn };
      }
      first.push(boundary);
    }
  }

  // An entrance that finished by the cut must not contribute anything to the
  // second half — that is what made the presets replay there. Keep one held
  // frame when dropping it would expose a different opacity than the original.
  const dropFromSecond =
    group.category === 'entrance' &&
    !afterFrames.length &&
    heldIsNeutral(
      clip,
      group,
      boundaryFrame(clip, group, frames, cutOffsetMs, 0).props
    );
  if (!dropFromSecond) {
    const secondFrames = [
      ...atFrames.map((frame) => ({
        ...frame,
        tMs: 0,
        ...(typeof frame.ease === 'object' ? { ease: { ...frame.ease } } : {}),
      })),
      ...afterFrames.map((frame) => ({
        ...frame,
        tMs: frame.tMs - cutOffsetMs,
        ...(typeof frame.ease === 'object' ? { ease: { ...frame.ease } } : {}),
      })),
    ];
    second.push(...secondFrames);

    if (!atFrames.length && beforeFrames.length) {
      const boundary = boundaryFrame(clip, group, frames, cutOffsetMs, 0);
      if (afterFrames.length) {
        const prev = beforeFrames[beforeFrames.length - 1];
        const next = second[0];
        const fraction =
          (cutOffsetMs - prev.tMs) / (afterFrames[0].tMs - prev.tMs);
        const curve = subdivideCurve(
          easeObject(prev.ease).out ?? DEFAULT_OUT_HANDLE,
          easeObject(afterFrames[0].ease).in ?? DEFAULT_IN_HANDLE,
          fraction
        );
        next.ease = { ...easeObject(next.ease), in: curve.rightIn };
        boundary.ease = { out: curve.rightOut };
      }
      second.push(boundary);
    }
  }

  return {
    first: first.sort((a, b) => a.tMs - b.tMs),
    second: second.sort((a, b) => a.tMs - b.tMs),
  };
};

/** A looping emphasis preset repeats on its own cycle, not on the clip's
 *  position. Rotate the cycle so the second half resumes at the original
 *  phase, and keep the first half's cycle untouched. */
const splitLoopGroup = (
  clip: KeyframedClip,
  group: KeyframeSplitGroup,
  cutOffsetMs: number
): SplitGroup => {
  const frames = [...group.frames].sort((a, b) => a.tMs - b.tMs);
  const cycleMs = frames[frames.length - 1]?.tMs ?? 0;
  if (cycleMs <= 0) {
    return {
      first: frames.map((frame) => ({ ...frame })),
      second: frames.map((frame) => ({ ...frame })),
    };
  }

  const phase = ((cutOffsetMs % cycleMs) + cycleMs) % cycleMs;
  if (phase === 0) {
    return {
      first: frames.map((frame) => ({ ...frame })),
      second: frames.map((frame) => ({ ...frame })),
    };
  }

  const rotated = splitGroupAtCut(clip, group, phase);
  const shiftMs = cycleMs - phase;
  return {
    first: frames.map((frame) => ({ ...frame })),
    second: [
      ...rotated.second,
      ...rotated.first.map((frame) => ({
        ...frame,
        tMs: frame.tMs + shiftMs,
      })),
    ].sort((a, b) => a.tMs - b.tMs),
  };
};

export interface SplitKeyframes {
  first: Keyframe[];
  second: Keyframe[];
}

/**
 * Divide a clip's keyframes at `cutOffsetMs` into its own timeline.
 *
 * Frames stay clip-relative: each half keeps the frames inside its own window,
 * the second half's are re-based to its new start, and a frame exactly on the
 * cut belongs to both. A segment that straddles the cut is subdivided so both
 * halves evaluate exactly as the original did over their own windows, for
 * preset eases and graph-editor handles alike.
 */
export const splitKeyframes = (
  clip: KeyframedClip,
  cutOffsetMs: number
): SplitKeyframes => {
  const first: Keyframe[] = [];
  const second: Keyframe[] = [];

  for (const group of groupKeyframesForSplit(clip.keyframes ?? [])) {
    if (group.loop) {
      const split = splitLoopGroup(clip, group, cutOffsetMs);
      first.push(...split.first);
      second.push(...split.second);
      continue;
    }
    const split = splitGroupAtCut(clip, group, cutOffsetMs);
    first.push(...split.first);
    second.push(...split.second);
  }

  return {
    first: first.sort((a, b) => a.tMs - b.tMs),
    second: second.sort((a, b) => a.tMs - b.tMs),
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
