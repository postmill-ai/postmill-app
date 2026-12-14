import { describe, it, expect } from 'vitest';
import {
  applyEasePreset,
  cubicBezierEase,
  easeSegment,
  hasVolumeKeyframes,
  interpolateClipKeyframes,
  keyframesSource,
  splitKeyframes,
  volumeAtClipTime,
  DEFAULT_IN_HANDLE,
  DEFAULT_OUT_HANDLE,
} from './keyframes';

/**
 * Easing is evaluated in exactly one place, and the third renderer is handed
 * that place as source. These pin both halves: the maths, and the fact that the
 * stringified copy still runs.
 */

describe('cubicBezierEase', () => {
  it('is the identity for the neutral handles', () => {
    for (let i = 0; i <= 10; i++) {
      const t = i / 10;
      expect(cubicBezierEase(t, DEFAULT_OUT_HANDLE, DEFAULT_IN_HANDLE)).toBeCloseTo(t, 4);
    }
  });

  it('pins both ends', () => {
    expect(cubicBezierEase(0, [0.42, 0], [0.58, 1])).toBe(0);
    expect(cubicBezierEase(1, [0.42, 0], [0.58, 1])).toBe(1);
  });

  it('clamps outside the segment', () => {
    expect(cubicBezierEase(-0.5, [0.42, 0], [0.58, 1])).toBe(0);
    expect(cubicBezierEase(1.5, [0.42, 0], [0.58, 1])).toBe(1);
  });

  it('matches CSS ease-in-out at the midpoint', () => {
    expect(cubicBezierEase(0.5, [0.42, 0], [0.58, 1])).toBeCloseTo(0.5, 3);
  });

  it('starts slow for an ease-in curve', () => {
    // cubic-bezier(0.42, 0, 1, 1) — CSS's ease-in.
    const v = cubicBezierEase(0.25, [0.42, 0], [1, 1]);
    expect(v).toBeLessThan(0.25);
    expect(v).toBeGreaterThan(0);
  });

  it('finishes slow for an ease-out curve', () => {
    const v = cubicBezierEase(0.75, [0, 0], [0.58, 1]);
    expect(v).toBeGreaterThan(0.75);
    expect(v).toBeLessThan(1);
  });

  it('stays monotone across a steep handle', () => {
    let last = -1;
    for (let i = 0; i <= 100; i++) {
      const v = cubicBezierEase(i / 100, [0.9, 0.05], [0.1, 0.95]);
      expect(v).toBeGreaterThanOrEqual(last - 1e-6);
      last = v;
    }
  });

  it('does not spin on handles that make x non-monotone', () => {
    // A user can drag a handle past 1; the bisection fallback must still return.
    const v = cubicBezierEase(0.5, [1.6, 0], [-0.6, 1]);
    expect(Number.isFinite(v)).toBe(true);
  });
});

describe('easeSegment', () => {
  it('falls back to the preset when neither end has handles', () => {
    expect(easeSegment(0.5, undefined, 'easeIn')).toBe(applyEasePreset(0.5, 'easeIn'));
    expect(easeSegment(0.5, 'easeOut', undefined)).toBe(applyEasePreset(0.5, 'easeOut'));
  });

  it('prefers the arriving keyframe’s preset, as it always did', () => {
    expect(easeSegment(0.3, 'easeIn', 'easeOut')).toBe(applyEasePreset(0.3, 'easeOut'));
  });

  it('uses handles when either end has them', () => {
    const withHandles = easeSegment(0.25, { out: [0.42, 0] }, { in: [1, 1] });
    expect(withHandles).toBeLessThan(0.25);
  });

  it('fills in the neutral handle for the end that has none', () => {
    // One-sided handles must not silently become linear.
    expect(easeSegment(0.5, { out: [0.9, 0.1] }, undefined)).not.toBeCloseTo(0.5, 3);
  });

  it('is linear with no easing at all', () => {
    expect(easeSegment(0.37, undefined, undefined)).toBe(0.37);
  });
});

describe('interpolateClipKeyframes', () => {
  const clip = {
    x: 0, y: 0, width: 100, height: 100, rotation: 0, opacity: 1,
    keyframes: [
      { tMs: 0, props: { x: 0, opacity: 0 } },
      { tMs: 1000, props: { x: 200, opacity: 1 } },
    ],
  };

  it('returns the clip’s own transform when there are no keyframes', () => {
    expect(interpolateClipKeyframes({ x: 5, y: 6, width: 7, height: 8 }, 500)).toEqual({
      x: 5, y: 6, width: 7, height: 8, rotation: 0, opacity: 1, fontSize: 16, volume: 1,
    });
  });

  it('holds the first keyframe before it', () => {
    expect(interpolateClipKeyframes(clip, -100).x).toBe(0);
  });

  it('holds the last keyframe after it', () => {
    expect(interpolateClipKeyframes(clip, 5000).x).toBe(200);
  });

  it('interpolates linearly in between', () => {
    expect(interpolateClipKeyframes(clip, 500).x).toBeCloseTo(100);
    expect(interpolateClipKeyframes(clip, 500).opacity).toBeCloseTo(0.5);
  });

  it('interpolates fontSize and otherwise preserves the clip base size', () => {
    expect(interpolateClipKeyframes(clip, 500).fontSize).toBe(16);
    const animated = {
      ...clip,
      fontSize: 20,
      keyframes: [
        { tMs: 0, props: { fontSize: 20 } },
        { tMs: 1000, props: { fontSize: 60 } },
      ],
    };
    expect(interpolateClipKeyframes(animated, 500).fontSize).toBe(40);
  });

  it('falls back to the clip value for a property no keyframe sets', () => {
    expect(interpolateClipKeyframes(clip, 500).height).toBe(100);
  });

  it('sorts keyframes given out of order', () => {
    const shuffled = { ...clip, keyframes: [clip.keyframes[1], clip.keyframes[0]] };
    expect(interpolateClipKeyframes(shuffled, 500).x).toBeCloseTo(100);
  });

  it('applies a bezier handle to the segment', () => {
    const eased = {
      ...clip,
      keyframes: [
        { tMs: 0, props: { x: 0 }, ease: { out: [0.42, 0] as [number, number] } },
        { tMs: 1000, props: { x: 200 }, ease: { in: [1, 1] as [number, number] } },
      ],
    };
    // Ease-in: a quarter of the way through time, well under a quarter of the way
    // through the move.
    expect(interpolateClipKeyframes(eased, 250).x).toBeLessThan(50);
  });

  it('composes tagged categories without changing untagged volume semantics', () => {
    const combined = {
      x: 100, y: 200, width: 200, height: 100, rotation: 0,
      opacity: 1, fontSize: 20, volume: 0.4,
      keyframes: [
        { tMs: 0, props: { volume: 0.2 } },
        {
          tMs: 0,
          props: { x: 40, rotation: -10, width: 100, opacity: 0.5, fontSize: 10 },
          animationPreset: { name: 'Entrance', category: 'entrance' as const },
        },
        {
          tMs: 0,
          props: { x: 110, rotation: 6, width: 220, opacity: 0.8, fontSize: 30 },
          animationPreset: { name: 'Emphasis', category: 'emphasis' as const },
        },
      ],
    };

    expect(interpolateClipKeyframes(combined, 0)).toEqual({
      x: 50,
      y: 200,
      width: 110,
      height: 100,
      rotation: -4,
      opacity: 0.4,
      fontSize: 15,
      volume: 0.2,
    });
  });

  it('uses a preset base snapshot after the clip base changes', () => {
    const base = { x: 100, y: 200, width: 200, height: 100, rotation: 0, fontSize: 20 };
    const combined = {
      x: 110, y: 205, width: 220, height: 110, rotation: 5,
      opacity: 1, fontSize: 22, volume: 1,
      keyframes: [{
        tMs: 0,
        props: { x: 40, y: 220, width: 100, height: 50, rotation: -10, fontSize: 10 },
        animationPreset: { name: 'Entrance', category: 'entrance' as const, base },
      }],
    };

    expect(interpolateClipKeyframes(combined, 0)).toEqual({
      x: 50,
      y: 225,
      width: 110,
      height: 55,
      rotation: -5,
      opacity: 1,
      fontSize: 11,
      volume: 1,
    });
  });

  it('composes preset opacity with the clip’s own opacity', () => {
    const base = { x: 0, y: 0, width: 1, height: 1, rotation: 0, fontSize: 16 };
    const pop = {
      opacity: 0.6,
      keyframes: [
        {
          tMs: 0,
          props: { opacity: 0 },
          ease: 'easeOut' as const,
          animationPreset: { name: 'Pop', category: 'entrance' as const, base },
        },
        {
          tMs: 400,
          props: { opacity: 1 },
          ease: 'easeOut' as const,
          animationPreset: { name: 'Pop', category: 'entrance' as const, base },
        },
      ],
    };

    expect(interpolateClipKeyframes(pop, 0).opacity).toBeCloseTo(0);
    // The entrance ends at the clip's own opacity, not at 100%.
    expect(interpolateClipKeyframes(pop, 400).opacity).toBeCloseTo(0.6);
    expect(interpolateClipKeyframes(pop, 1000).opacity).toBeCloseTo(0.6);

    // Linear frames so the midpoint isolates the composition rule from the
    // preset's easing.
    const fadeOut = {
      opacity: 0.6,
      keyframes: [
        {
          tMs: -500,
          props: { opacity: 1 },
          animationPreset: { name: 'Fade Out', category: 'exit' as const, base },
        },
        {
          tMs: 0,
          props: { opacity: 0 },
          animationPreset: { name: 'Fade Out', category: 'exit' as const, base },
        },
      ],
    };

    expect(interpolateClipKeyframes(fadeOut, -500).opacity).toBeCloseTo(0.6);
    // Halfway through the exit the clip is at half its own opacity.
    expect(interpolateClipKeyframes(fadeOut, -250).opacity).toBeCloseTo(0.3);
    expect(interpolateClipKeyframes(fadeOut, 0).opacity).toBeCloseTo(0);
  });

  it('keeps manual (untagged) opacity absolute', () => {
    const manual = {
      opacity: 0.6,
      keyframes: [
        { tMs: 0, props: { opacity: 0.2 } },
        { tMs: 1000, props: { opacity: 0.8 } },
      ],
    };
    // A hand-authored opacity keyframe replaces the base rather than scaling it.
    expect(interpolateClipKeyframes(manual, 500).opacity).toBeCloseTo(0.5);
  });

  it('repeats loop-tagged emphasis cycles while legacy presets keep holding their last frame', () => {
    const identity = { name: 'Pulse', category: 'emphasis' as const };
    const looping = {
      x: 100, y: 0, width: 100, height: 100,
      keyframes: [
        { tMs: 0, props: { x: 100 }, animationPreset: { ...identity, loop: true } },
        { tMs: 300, props: { x: 110 }, animationPreset: { ...identity, loop: true } },
        { tMs: 600, props: { x: 100 }, animationPreset: { ...identity, loop: true } },
      ],
    };
    const oneShot = {
      ...looping,
      keyframes: looping.keyframes.map((frame) => ({
        ...frame,
        animationPreset: identity,
      })),
    };

    expect(interpolateClipKeyframes(looping, 900).x).toBeCloseTo(110);
    expect(interpolateClipKeyframes(looping, 1500).x).toBeCloseTo(110);
    expect(interpolateClipKeyframes(oneShot, 900).x).toBeCloseTo(100);

    const injected = new Function(
      `${keyframesSource()} return interpolateClipKeyframes;`
    )() as typeof interpolateClipKeyframes;
    for (const tMs of [300, 600, 900, 1250, 1500]) {
      expect(injected(looping, tMs).x).toBeCloseTo(interpolateClipKeyframes(looping, tMs).x, 6);
    }
  });

  it('handles two keyframes at the same time without dividing by zero', () => {
    const degenerate = {
      ...clip,
      keyframes: [
        { tMs: 0, props: { x: 0 } },
        { tMs: 500, props: { x: 100 } },
        { tMs: 500, props: { x: 300 } },
        { tMs: 1000, props: { x: 400 } },
      ],
    };
    expect(Number.isFinite(interpolateClipKeyframes(degenerate, 500).x)).toBe(true);
  });
});

describe('volume keyframes', () => {
  it('interpolates volume like any other prop', () => {
    const c = {
      volume: 1,
      keyframes: [
        { tMs: 0, props: { volume: 0 } },
        { tMs: 1000, props: { volume: 1 } },
      ],
    };
    expect(interpolateClipKeyframes(c, 500).volume).toBeCloseTo(0.5);
  });

  it('falls back to the base volume on keyframes that do not set it', () => {
    const c = {
      volume: 0.4,
      keyframes: [
        { tMs: 0, props: { volume: 0 } },
        { tMs: 1000, props: { x: 10 } },
      ],
    };
    expect(interpolateClipKeyframes(c, 1000).volume).toBeCloseTo(0.4);
    expect(interpolateClipKeyframes(c, 500).volume).toBeCloseTo(0.2);
  });

  it('hasVolumeKeyframes only when a keyframe carries the prop', () => {
    expect(hasVolumeKeyframes({ keyframes: [{ tMs: 0, props: { x: 1 } }] })).toBe(false);
    expect(hasVolumeKeyframes({ keyframes: [{ tMs: 0, props: { volume: 0 } }] })).toBe(true);
    expect(hasVolumeKeyframes({})).toBe(false);
  });

  it('volumeAtClipTime replaces the base when keyframes exist, clamps otherwise', () => {
    expect(volumeAtClipTime({ volume: 0.5 }, 100)).toBe(0.5);
    expect(volumeAtClipTime({}, 100)).toBe(1);
    // An out-of-schema value is clamped rather than throwing downstream.
    expect(volumeAtClipTime({ volume: 3 }, 100)).toBe(1);
    const c = {
      volume: 0.9,
      keyframes: [
        { tMs: 0, props: { volume: 0.2 } },
        { tMs: 1000, props: { volume: 0.8 } },
      ],
    };
    // Keyframes REPLACE the base — 0.9 plays no part once a keyframe exists.
    expect(volumeAtClipTime(c, 0)).toBeCloseTo(0.2);
    expect(volumeAtClipTime(c, 500)).toBeCloseTo(0.5);
    expect(volumeAtClipTime(c, 2000)).toBeCloseTo(0.8);
  });

  it('the injected source copy carries the volume helpers too', () => {
    const fn = new Function(
      `${keyframesSource()}
      return { volumeAtClipTime };`
    ) as () => { volumeAtClipTime: typeof volumeAtClipTime };
    const c = {
      volume: 1,
      keyframes: [
        { tMs: 0, props: { volume: 0 } },
        { tMs: 1000, props: { volume: 1 }, ease: 'easeIn' as const },
      ],
    };
    for (const ms of [0, 250, 500, 750, 1000]) {
      expect(fn().volumeAtClipTime(c, ms)).toBeCloseTo(volumeAtClipTime(c, ms), 6);
    }
  });
});

describe('keyframesSource', () => {
  it('runs, and agrees with the imported functions', () => {
    // The third renderer gets this text. If it ever stops evaluating, or drifts
    // from the module, an exported mp4 eases differently from the preview.
    const fn = new Function(
      `${keyframesSource()}
      return { interpolateClipKeyframes, cubicBezierEase };`
    ) as () => {
      interpolateClipKeyframes: typeof interpolateClipKeyframes;
      cubicBezierEase: typeof cubicBezierEase;
    };
    const injected = fn();

    const clip = {
      x: 0, width: 10, height: 10,
      keyframes: [
        { tMs: 0, props: { x: 0 }, ease: { out: [0.42, 0] as [number, number] } },
        { tMs: 1000, props: { x: 100 }, ease: { in: [0.58, 1] as [number, number] } },
      ],
    };

    for (const ms of [0, 125, 250, 500, 750, 999, 1000]) {
      expect(injected.interpolateClipKeyframes(clip, ms).x).toBeCloseTo(
        interpolateClipKeyframes(clip, ms).x,
        6
      );
    }
    expect(injected.cubicBezierEase(0.3, [0.9, 0.1], [0.1, 0.9])).toBeCloseTo(
      cubicBezierEase(0.3, [0.9, 0.1], [0.1, 0.9]),
      6
    );
  });

  it('injects the same category composition used by the preview', () => {
    const fn = new Function(
      `${keyframesSource()}
      return { interpolateClipKeyframes };`
    ) as () => { interpolateClipKeyframes: typeof interpolateClipKeyframes };
    const base = { x: 100, y: 200, width: 200, height: 100, rotation: 0, fontSize: 20 };
    const clip = {
      x: 100, y: 200, width: 200, height: 100, rotation: 0,
      opacity: 0.6, fontSize: 20, volume: 0.4,
      keyframes: [
        { tMs: 0, props: { volume: 0.2 } },
        {
          tMs: 0, props: { x: 40, width: 100, opacity: 0 },
          ease: 'easeOut' as const,
          animationPreset: { name: 'Entrance', category: 'entrance' as const, base },
        },
        {
          tMs: 500, props: { x: 100, width: 200, opacity: 1 },
          ease: 'easeOut' as const,
          animationPreset: { name: 'Entrance', category: 'entrance' as const, base },
        },
        {
          tMs: 100, props: { x: 110, width: 220, opacity: 0.8 },
          animationPreset: { name: 'Emphasis', category: 'emphasis' as const, base },
        },
      ],
    };
    const injected = fn();
    for (const tMs of [0, 50, 100, 250, 500]) {
      const expected = interpolateClipKeyframes(clip, tMs);
      const actual = injected.interpolateClipKeyframes(clip, tMs);
      for (const prop of Object.keys(expected) as (keyof typeof expected)[]) {
        expect(actual[prop]).toBeCloseTo(expected[prop], 6);
      }
    }
  });
});

describe('splitKeyframes', () => {
  type SplitClip = Parameters<typeof interpolateClipKeyframes>[0] & {
    startMs?: number;
    endMs?: number;
  };

  const expectHalfMatches = (clip: SplitClip, cutOffsetMs: number, endMs: number) => {
    const split = splitKeyframes(clip, cutOffsetMs);
    const first = { ...clip, keyframes: split.first };
    const second = { ...clip, keyframes: split.second };

    const compare = (actual: ReturnType<typeof interpolateClipKeyframes>, expected: ReturnType<typeof interpolateClipKeyframes>) => {
      for (const key of Object.keys(expected) as (keyof typeof expected)[]) {
        expect(actual[key]).toBeCloseTo(expected[key], 6);
      }
    };

    for (let ms = 0; ms <= cutOffsetMs; ms += 50) {
      compare(interpolateClipKeyframes(first, ms), interpolateClipKeyframes(clip, ms));
    }
    for (let ms = cutOffsetMs; ms <= endMs; ms += 50) {
      compare(
        interpolateClipKeyframes(second, ms - cutOffsetMs),
        interpolateClipKeyframes(clip, ms)
      );
    }
  };

  const presetBase = { x: 0, y: 0, width: 1, height: 1, rotation: 0, fontSize: 16 };

  it('keeps an easeOut entrance playing as authored on both sides of a mid-entrance cut', () => {
    const clip: SplitClip = {
      ...presetBase,
      opacity: 1,
      keyframes: [
        { tMs: 0, props: { opacity: 0 }, ease: 'easeOut', animationPreset: { name: 'Pop', category: 'entrance', base: presetBase } },
        { tMs: 400, props: { opacity: 1 }, ease: 'easeOut', animationPreset: { name: 'Pop', category: 'entrance', base: presetBase } },
      ],
    };

    expectHalfMatches(clip, 200, 1200);
  });

  it('evaluates boundary frames against the preset base after the clip has moved', () => {
    const clip: SplitClip = {
      x: 300, y: 0, width: 100, height: 100, rotation: 0, opacity: 1, fontSize: 16,
      keyframes: [
        { tMs: 0, props: { x: 40, opacity: 0 }, ease: 'easeOut', animationPreset: { name: 'Slide In Left', category: 'entrance', base: { ...presetBase, x: 100, width: 100, height: 100 } } },
        { tMs: 500, props: { x: 100, opacity: 1 }, ease: 'easeOut', animationPreset: { name: 'Slide In Left', category: 'entrance', base: { ...presetBase, x: 100, width: 100, height: 100 } } },
      ],
    };

    expectHalfMatches(clip, 250, 900);
  });

  it('keeps a looping emphasis preset at the original phase on the second half', () => {
    const pulse = { name: 'Pulse', category: 'emphasis' as const, loop: true, base: presetBase };
    const clip: SplitClip = {
      ...presetBase,
      keyframes: [
        { tMs: 0, props: { width: 1, height: 1 }, ease: 'easeInOut', animationPreset: pulse },
        { tMs: 300, props: { width: 1.08, height: 1.08 }, ease: 'easeInOut', animationPreset: pulse },
        { tMs: 600, props: { width: 1, height: 1 }, ease: 'easeInOut', animationPreset: pulse },
      ],
    };

    // 1450 ms in: the phase is 250 ms into the 600 ms cycle.
    expectHalfMatches(clip, 1450, 2600);
    const split = splitKeyframes(clip, 1450);
    expect(interpolateClipKeyframes({ ...clip, keyframes: split.second }, 0).width).toBeCloseTo(1.075555, 5);
    expect(interpolateClipKeyframes({ ...clip, keyframes: split.second }, 500).width).not.toBeCloseTo(
      interpolateClipKeyframes({ ...clip, keyframes: split.second }, 0).width,
      3
    );
  });

  it('keeps a manual easeInOut segment playing as authored when the cut straddles it', () => {
    const clip: SplitClip = {
      x: 0, y: 0, width: 1, height: 1, rotation: 0, opacity: 1, fontSize: 16,
      keyframes: [
        { tMs: 0, props: { x: 0 }, ease: 'easeInOut' },
        { tMs: 2000, props: { x: 200 }, ease: 'easeInOut' },
        { tMs: 4000, props: { x: 400 }, ease: 'easeInOut' },
      ],
    };

    expectHalfMatches(clip, 1500, 4000);
  });

  it('subdivides graph-editor handles without changing the curve', () => {
    const clip: SplitClip = {
      x: 0, y: 0, width: 1, height: 1, rotation: 0, opacity: 1, fontSize: 16,
      keyframes: [
        { tMs: 0, props: { x: 0 }, ease: { out: [0.9, 0.05] as [number, number] } },
        { tMs: 1000, props: { x: 100 }, ease: { in: [0.1, 0.95] as [number, number] } },
      ],
    };

    expectHalfMatches(clip, 400, 1000);
  });

  it('carries only the props a group animates onto its boundary frame', () => {
    const clip: SplitClip = {
      ...presetBase,
      opacity: 1,
      keyframes: [
        { tMs: 0, props: { x: 10 } },
        { tMs: 1000, props: { x: 20 } },
      ],
    };
    const split = splitKeyframes(clip, 500);
    const boundary = split.first[split.first.length - 1];
    expect(boundary.tMs).toBe(500);
    expect(boundary.props).toEqual({ x: 15 });
  });

  it('keeps preset eases on groups the cut does not cross', () => {
    const pop = { name: 'Pop', category: 'entrance' as const, base: presetBase };
    const pulse = { name: 'Pulse', category: 'emphasis' as const, loop: true, base: presetBase };
    const exit = { name: 'Fade Out', category: 'exit' as const, base: presetBase };
    const clip: SplitClip = {
      ...presetBase,
      opacity: 1,
      keyframes: [
        { tMs: 0, props: { opacity: 0 }, ease: 'easeOut', animationPreset: pop },
        { tMs: 400, props: { opacity: 1 }, ease: 'easeOut', animationPreset: pop },
        { tMs: 0, props: { width: 1, height: 1 }, ease: 'easeInOut', animationPreset: pulse },
        { tMs: 300, props: { width: 1.08, height: 1.08 }, ease: 'easeInOut', animationPreset: pulse },
        { tMs: 600, props: { width: 1, height: 1 }, ease: 'easeInOut', animationPreset: pulse },
        { tMs: 1500, props: { opacity: 1 }, ease: 'easeIn', animationPreset: exit },
        { tMs: 2000, props: { opacity: 0 }, ease: 'easeIn', animationPreset: exit },
      ],
    };

    expectHalfMatches(clip, 900, 2000);
  });

  it('evaluates an easeInOut midpoint the way the manual group plays', () => {
    const clip: SplitClip = {
      x: 30, y: 0, width: 1, height: 1, rotation: 0, opacity: 1, fontSize: 16,
      keyframes: [
        { tMs: 0, props: { x: 0 }, ease: 'easeInOut' },
        { tMs: 1000, props: { opacity: 0.5 }, ease: 'easeInOut' },
        { tMs: 2000, props: { x: 100 }, ease: 'easeInOut' },
      ],
    };

    expectHalfMatches(clip, 1700, 2000);
  });

  it('keeps a finished entrance and an unstarted exit that still set the opacity', () => {
    const pop = { name: 'Pop', category: 'entrance' as const, base: presetBase };
    const exit = { name: 'Fade Out', category: 'exit' as const, base: presetBase };
    const withPop: SplitClip = {
      ...presetBase,
      opacity: 0.6,
      keyframes: [
        { tMs: 0, props: { opacity: 0 }, ease: 'easeOut', animationPreset: pop },
        { tMs: 400, props: { opacity: 1 }, ease: 'easeOut', animationPreset: pop },
      ],
    };
    const withExit: SplitClip = {
      ...presetBase,
      opacity: 0.6,
      keyframes: [
        { tMs: 1500, props: { opacity: 1 }, ease: 'easeIn', animationPreset: exit },
        { tMs: 2000, props: { opacity: 0 }, ease: 'easeIn', animationPreset: exit },
      ],
    };

    expectHalfMatches(withPop, 1000, 2000);
    expectHalfMatches(withExit, 1000, 2000);
  });

  it('does not give an exit that starts after the cut any frame on the first half', () => {
    const exit = { name: 'Fade Out', category: 'exit' as const, base: presetBase };
    const clip: SplitClip = {
      ...presetBase,
      opacity: 1,
      keyframes: [
        { tMs: 1500, props: { opacity: 1 }, ease: 'easeIn', animationPreset: exit },
        { tMs: 2000, props: { opacity: 0 }, ease: 'easeIn', animationPreset: exit },
      ],
    };
    const split = splitKeyframes(clip, 1000);
    expect(split.first).toEqual([]);
    expect(split.second.map((frame) => frame.tMs)).toEqual([500, 1000]);
  });

  it('splits and rebases each group, carrying only the props that group animates', () => {
    const clip = {
      x: 10, y: 20, width: 640, height: 360, rotation: 0, opacity: 1,
      fontSize: 16, volume: 0.5,
      keyframes: [
        { tMs: 0, props: { x: 0 }, ease: 'linear' as const },
        { tMs: 4000, props: { x: 400 }, ease: 'linear' as const },
        { tMs: 0, props: { opacity: 0 }, ease: 'easeOut' as const, animationPreset: { name: 'Fade In', category: 'entrance' as const, base: presetBase } },
        { tMs: 400, props: { opacity: 1 }, ease: 'easeOut' as const, animationPreset: { name: 'Fade In', category: 'entrance' as const, base: presetBase } },
        { tMs: 3500, props: { opacity: 1 }, ease: 'easeIn' as const, animationPreset: { name: 'Fade Out', category: 'exit' as const, base: presetBase } },
        { tMs: 4000, props: { opacity: 0 }, ease: 'easeIn' as const, animationPreset: { name: 'Fade Out', category: 'exit' as const, base: presetBase } },
      ],
    } as Parameters<typeof splitKeyframes>[0];

    const { first, second } = splitKeyframes(clip, 1500);

    const manualFirst = first.filter((frame) => !frame.animationPreset);
    expect(manualFirst.map((frame) => frame.tMs)).toEqual([0, 1500]);
    expect(manualFirst[1].props).toEqual({ x: 150 });
    // A group that has not started yet must not contribute a boundary frame.
    expect(first.some((frame) => frame.animationPreset?.category === 'exit')).toBe(false);
    // An entrance that finished before the cut must not replay on the resume.
    expect(second.some((frame) => frame.animationPreset?.category === 'entrance')).toBe(false);

    const manualSecond = second.filter((frame) => !frame.animationPreset);
    expect(manualSecond.map((frame) => frame.tMs)).toEqual([0, 2500]);
    expect(manualSecond[0].props).toEqual({ x: 150 });
    expect(
      second
        .filter((frame) => frame.animationPreset?.category === 'exit')
        .map((frame) => frame.tMs)
    ).toEqual([2000, 2500]);
  });

  it('subdivides custom bezier handles without changing the curve', () => {
    const clip = {
      x: 0, y: 0, width: 1, height: 1, rotation: 0, opacity: 1, fontSize: 16,
      keyframes: [
        { tMs: 0, props: { x: 0 }, ease: { out: [0.2, 0.8] as [number, number] } },
        { tMs: 1000, props: { x: 100 }, ease: { in: [0.7, 0.1] as [number, number] } },
      ],
    } as Parameters<typeof splitKeyframes>[0];

    const { first, second } = splitKeyframes(clip, 400);
    const firstClip = { ...clip, keyframes: first };
    const secondClip = { ...clip, keyframes: second };
    // Steep custom handles amplify the evaluator's own 1e-6 bezier inversion,
    // so compare at the precision the shared evaluator can actually resolve.
    for (const tMs of [0, 100, 200, 300, 399]) {
      expect(interpolateClipKeyframes(firstClip, tMs).x).toBeCloseTo(
        interpolateClipKeyframes(clip, tMs).x,
        3
      );
    }
    for (const tMs of [400, 500, 750, 1000]) {
      expect(interpolateClipKeyframes(secondClip, tMs - 400).x).toBeCloseTo(
        interpolateClipKeyframes(clip, tMs).x,
        3
      );
    }
  });
});
