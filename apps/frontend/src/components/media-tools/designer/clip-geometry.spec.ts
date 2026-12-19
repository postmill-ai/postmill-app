import { describe, it, expect } from 'vitest';
import { clipEdgeUpdate, clipGeometryUpdate, hasKeyframeAtPlayhead, canDropClipOnTrack, resolveClipPlacement, planTrackDrop, type ClipBox, type TrackDropMember } from './clip-geometry';
import type { VideoClip, VideoTrack } from './designer.store';
import { buildTextAnimationUpdate, TEXT_ANIMATION_PRESETS } from './text-animation-presets';
import { interpolateKeyframes } from './video-preview';

const clip = (over: Partial<VideoClip> = {}): VideoClip =>
  ({
    id: 'c1',
    startMs: 1000,
    endMs: 5000,
    x: 10,
    y: 20,
    width: 100,
    height: 50,
    rotation: 0,
    ...over,
  }) as VideoClip;

const box = (over: Partial<ClipBox> = {}): ClipBox => ({
  x: 10,
  y: 20,
  width: 100,
  height: 50,
  rotation: 0,
  ...over,
});

describe('clipGeometryUpdate', () => {
  it('ignores a gesture that moved nothing', () => {
    expect(clipGeometryUpdate(clip(), box(), box(), 2000)).toBeNull();
  });

  it('writes base props for a clip with no keyframes', () => {
    const update = clipGeometryUpdate(clip(), box(), box({ x: 40, y: 25 }), 2000);
    expect(update).toEqual({ x: 40, y: 25, width: 100, height: 50, rotation: 0 });
  });

  it('applies the gesture as a DELTA, so an animated clip keeps its animation', () => {
    // Rendered at x=200 by a keyframe, base x=10. Dragging 30px right must move
    // the whole animation by 30 — writing the rendered value would slam the base
    // to 230 and make the clip jump.
    const animated = clip({
      keyframes: [
        { tMs: 0, props: { x: 200 } },
        { tMs: 2000, props: { x: 400 } },
      ],
    });
    const update = clipGeometryUpdate(
      animated,
      box({ x: 200 }),
      box({ x: 230 }),
      2500 // between keyframes: 1500ms relative, no keyframe there
    );
    expect(update?.x).toBe(40);
    expect(update?.keyframes).toBeUndefined();
  });

  it('edits the keyframe under the playhead instead of the base props', () => {
    const animated = clip({
      keyframes: [
        { tMs: 0, props: { x: 200 } },
        { tMs: 1000, props: { x: 400 } },
      ],
    });
    // Playhead 2000 = 1000ms into the clip = exactly the second keyframe.
    const update = clipGeometryUpdate(
      animated,
      box({ x: 400 }),
      box({ x: 450 }),
      2000
    );
    expect(update?.x).toBeUndefined();
    expect(update?.keyframes?.[1].props.x).toBe(450);
    // The other keyframe is untouched.
    expect(update?.keyframes?.[0].props.x).toBe(200);
  });

  it('bakes a resize into width/height and never below 1px', () => {
    const update = clipGeometryUpdate(
      clip(),
      box(),
      box({ width: 250, height: 0 }),
      2000
    );
    expect(update?.width).toBe(250);
    expect(update?.height).toBe(1);
  });

  it('carries rotation through', () => {
    const update = clipGeometryUpdate(clip(), box(), box({ rotation: 45 }), 2000);
    expect(update?.rotation).toBe(45);
  });

  it('scales text and its box together from a corner handle', () => {
    const update = clipGeometryUpdate(
      clip({ fontSize: 20 }),
      box(),
      box({ width: 200, height: 100 }),
      2000,
      { trackType: 'text', anchor: 'bottom-right', fontSize: 20 }
    );
    expect(update).toMatchObject({ width: 200, height: 100, fontSize: 40 });
  });

  it('re-wraps from a side handle without scaling text', () => {
    const update = clipGeometryUpdate(
      clip({ fontSize: 20 }),
      box(),
      box({ width: 200, height: 50 }),
      2000,
      { trackType: 'text', anchor: 'middle-right', fontSize: 20 }
    );
    expect(update?.width).toBe(200);
    expect(update?.fontSize).toBeUndefined();
  });

  it('scales the keyframed font size at the playhead without collapsing motion', () => {
    const animated = clip({
      fontSize: 20,
      keyframes: [
        { tMs: 0, props: { x: 0, fontSize: 20 } },
        { tMs: 1000, props: { x: 100, fontSize: 30 } },
      ],
    });
    const update = clipGeometryUpdate(
      animated,
      box({ x: 100 }),
      box({ x: 100, width: 200, height: 100 }),
      2000,
      { trackType: 'text', anchor: 'bottom-right', fontSize: 30 }
    );
    expect(update?.x).toBeUndefined();
    expect(update?.keyframes?.[0]).toEqual({ tMs: 0, props: { x: 0, fontSize: 20 } });
    expect(update?.keyframes?.[1].props).toMatchObject({ x: 100, fontSize: 60 });
  });

  it('seeds absent keyframe props from the rendered box', () => {
    // The keyframe only animates x; resizing at that instant must still record a
    // height rather than dropping the gesture.
    const animated = clip({ keyframes: [{ tMs: 500, props: { x: 300 } }] });
    const update = clipGeometryUpdate(
      animated,
      box({ x: 300 }),
      box({ x: 300, height: 80 }),
      1500
    );
    expect(update?.keyframes?.[0].props.height).toBe(80);
    expect(update?.keyframes?.[0].props.x).toBe(300);
  });

  it('applies a canvas drag only to the tagged frame under the playhead', () => {
    const preset = (name: string) => TEXT_ANIMATION_PRESETS.find((item) => item.name === name)!;
    const base = clip({ startMs: 0, endMs: 5000, x: 100, y: 200, width: 200, height: 100 });
    const entrance = { ...base, ...buildTextAnimationUpdate(preset('Slide In Left'), base) };
    const combined = { ...entrance, ...buildTextAnimationUpdate(preset('Shake'), entrance) };
    const before = interpolateKeyframes(combined, 100);
    const update = clipGeometryUpdate(combined, before, { ...before, x: before.x + 5 }, 100);
    const updated = { ...combined, ...update };

    expect(interpolateKeyframes(updated, 100).x).toBeCloseTo(before.x + 5, 6);
    const entranceFrames = updated.keyframes!.filter((frame) => frame.animationPreset?.category === 'entrance');
    expect(entranceFrames).toEqual(entrance.keyframes);
    const shake = updated.keyframes!.find((frame) => frame.animationPreset?.category === 'emphasis' && frame.tMs === 100)!;
    expect(shake.props.x).toBe(95);
  });

  it('uses the local scale ratio for a tagged frame resize', () => {
    const preset = (name: string) => TEXT_ANIMATION_PRESETS.find((item) => item.name === name)!;
    const base = clip({ startMs: 0, endMs: 5000, x: 100, y: 200, width: 200, height: 100 });
    const entrance = { ...base, ...buildTextAnimationUpdate(preset('Zoom In'), base) };
    const combined = { ...entrance, ...buildTextAnimationUpdate(preset('Pulse'), entrance) };
    const before = interpolateKeyframes(combined, 300);
    const after = { ...before, width: before.width * 1.1 };
    const update = clipGeometryUpdate(combined, before, after, 300);
    const updated = { ...combined, ...update };

    expect(interpolateKeyframes(updated, 300).width).toBeCloseTo(after.width, 6);
    expect(updated.keyframes!.filter((frame) => frame.animationPreset?.category === 'entrance'))
      .toEqual(entrance.keyframes);
  });

  it('moves a combined clip by exactly the base-drag delta between keyframes', () => {
    const preset = (name: string) => TEXT_ANIMATION_PRESETS.find((item) => item.name === name)!;
    for (const names of [
      ['Fade Up', 'Pulse', 'Fade Out'],
      ['Slide In Left', 'Shake', 'Slide Out Left'],
    ]) {
      const base = clip({ startMs: 0, endMs: 5000, x: 100, y: 200, width: 200, height: 100 });
      const combined = names.reduce(
        (current, name) => ({ ...current, ...buildTextAnimationUpdate(preset(name), current) }),
        base
      );
      for (const tMs of [250, 3000]) {
        const before = interpolateKeyframes(combined, tMs);
        const update = clipGeometryUpdate(
          combined,
          before,
          { ...before, x: before.x + 5, y: before.y + 5 },
          tMs
        );
        const updated = { ...combined, ...update };
        const after = interpolateKeyframes(updated, tMs);
        expect(after.x, `${names.join(' + ')} at ${tMs}ms`).toBeCloseTo(before.x + 5, 6);
        expect(after.y, `${names.join(' + ')} at ${tMs}ms`).toBeCloseTo(before.y + 5, 6);
      }
    }
  });

  it('uses the rendered ratio for a base resize during scale presets', () => {
    const preset = (name: string) => TEXT_ANIMATION_PRESETS.find((item) => item.name === name)!;
    for (const names of [['Zoom Out'], ['Zoom Out', 'Pulse', 'Fade Out']]) {
      const base = clip({ startMs: 0, endMs: 5000, x: 100, y: 200, width: 200, height: 100 });
      const combined = names.reduce(
        (current, name) => ({ ...current, ...buildTextAnimationUpdate(preset(name), current) }),
        base
      );
      const before = interpolateKeyframes(combined, 50);
      const update = clipGeometryUpdate(
        combined,
        before,
        { ...before, width: before.width * 1.2, height: before.height * 1.1 },
        50
      );
      const updated = { ...combined, ...update };
      const after = interpolateKeyframes(updated, 50);

      expect(after.width, names.join(' + ')).toBeCloseTo(before.width * 1.2, 6);
      expect(after.height, names.join(' + ')).toBeCloseTo(before.height * 1.1, 6);
      expect(after.x).toBeCloseTo(before.x, 6);
      expect(after.y).toBeCloseTo(before.y, 6);
      expect(after.rotation).toBeCloseTo(before.rotation, 6);
      expect(updated.keyframes!.map((frame) => frame.animationPreset)).toEqual(
        combined.keyframes!.map((frame) => frame.animationPreset)
      );
    }
  });

  it('does not repeat an earlier base move when editing tagged frames', () => {
    const preset = (name: string) => TEXT_ANIMATION_PRESETS.find((item) => item.name === name)!;
    for (const { names, times } of [
      { names: ['Slide In Left', 'Shake'], times: [0, 100] },
      { names: ['Fade Up', 'Pulse', 'Fade Out'], times: [0, 300] },
    ]) {
      const base = clip({ startMs: 0, endMs: 5000, x: 100, y: 200, width: 200, height: 100 });
      const combined = names.reduce(
        (current, name) => ({ ...current, ...buildTextAnimationUpdate(preset(name), current) }),
        base
      );
      const beforeMove = interpolateKeyframes(combined, 3000);
      const moved = {
        ...combined,
        ...clipGeometryUpdate(
          combined,
          beforeMove,
          { ...beforeMove, x: beforeMove.x + 20, y: beforeMove.y + 20 },
          3000
        ),
      };

      for (const tMs of times) {
        const before = interpolateKeyframes(moved, tMs);
        const update = clipGeometryUpdate(moved, before, { ...before, x: before.x + 5 }, tMs);
        const updated = { ...moved, ...update };
        const after = interpolateKeyframes(updated, tMs);
        expect(after.x, `${names.join(' + ')} drag at ${tMs}ms`).toBeCloseTo(before.x + 5, 6);
        expect(after.y, `${names.join(' + ')} drag y at ${tMs}ms`).toBeCloseTo(before.y, 6);
        expect(updated.keyframes!.map((frame) => frame.animationPreset)).toEqual(
          moved.keyframes!.map((frame) => frame.animationPreset)
        );
      }

      const before = interpolateKeyframes(moved, 0);
      const update = clipGeometryUpdate(
        moved,
        before,
        { ...before, width: before.width * 1.2 },
        0
      );
      const updated = { ...moved, ...update };
      const after = interpolateKeyframes(updated, 0);
      expect(after.width, `${names.join(' + ')} resize`).toBeCloseTo(before.width * 1.2, 6);
      expect(after.x, `${names.join(' + ')} resize x`).toBeCloseTo(before.x, 6);
      expect(after.y, `${names.join(' + ')} resize y`).toBeCloseTo(before.y, 6);
    }
  });

  it('prefers the manual frame at a shared playhead timestamp', () => {
    const preset = TEXT_ANIMATION_PRESETS.find((item) => item.name === 'Fade Up')!;
    const base = clip({
      startMs: 0, endMs: 5000, x: 100, y: 200,
      keyframes: [{ tMs: 0, props: { x: 100 } }],
    });
    const combined = { ...base, ...buildTextAnimationUpdate(preset, base) };
    const before = interpolateKeyframes(combined, 0);
    const update = clipGeometryUpdate(combined, before, { ...before, x: before.x + 5 }, 0);

    expect(update?.keyframes?.[0]).toMatchObject({ tMs: 0, props: { x: 105 } });
    expect(update?.keyframes?.[0].animationPreset).toBeUndefined();
    expect(update?.keyframes?.filter((frame) => frame.animationPreset)).toEqual(combined.keyframes.filter((frame) => frame.animationPreset));
  });
});

describe('hasKeyframeAtPlayhead', () => {
  it('is true only within a millisecond of a keyframe', () => {
    const animated = clip({ keyframes: [{ tMs: 1000, props: {} }] });
    expect(hasKeyframeAtPlayhead(animated, 2000)).toBe(true);
    expect(hasKeyframeAtPlayhead(animated, 2001)).toBe(true);
    expect(hasKeyframeAtPlayhead(animated, 2050)).toBe(false);
  });

  it('is false for a clip with no keyframes', () => {
    expect(hasKeyframeAtPlayhead(clip(), 2000)).toBe(false);
  });
});

describe('clipEdgeUpdate', () => {
  const av = { hasSourceWindow: true, maxEndMs: 60000 };

  it('start-edge trim advances trimInMs by the same delta (head is CUT, not slid)', () => {
    const c = clip({ startMs: 1000, endMs: 5000, trimInMs: 0 });
    const update = clipEdgeUpdate(c, 'start', 2500, av);
    expect(update.startMs).toBe(2500);
    expect(update.endMs).toBe(5000);
    expect(update.trimInMs).toBe(1500);
  });

  it('start-edge extension left re-winds trimInMs but never below 0', () => {
    const c = clip({ startMs: 1000, endMs: 5000, trimInMs: 800 });
    // 600ms left: within the available 800ms of trimmed head.
    expect(clipEdgeUpdate(c, 'start', 400, av)).toEqual({
      startMs: 400,
      endMs: 5000,
      trimInMs: 200,
    });
    // 2000ms left: only 800ms of source head exists — the edge stops there.
    const update = clipEdgeUpdate(c, 'start', 0, av);
    expect(update.startMs).toBe(200);
    expect(update.trimInMs).toBe(0);
  });

  it('scales the trim delta by the clip speed', () => {
    const c = clip({ startMs: 1000, endMs: 5000, trimInMs: 0, speed: 2 });
    // 1s of timeline at 2x consumes 2s of source.
    expect(clipEdgeUpdate(c, 'start', 2000, av).trimInMs).toBe(2000);
  });

  it('leaves trimInMs alone on a freeze (speed:0) clip', () => {
    const c = clip({ startMs: 1000, endMs: 5000, trimInMs: 3200, speed: 0 });
    const update = clipEdgeUpdate(c, 'start', 2000, av);
    expect(update.startMs).toBe(2000);
    // Omitted = unchanged: the frozen frame must not move to another time.
    expect(update.trimInMs).toBeUndefined();
  });

  it('end-edge extension is clamped to the probed source duration', () => {
    const c = clip({ startMs: 1000, endMs: 5000, trimInMs: 2000 });
    // Source is 8s: 2s already trimmed in, 4s on the timeline → 2s of headroom.
    const update = clipEdgeUpdate(c, 'end', 30000, { ...av, sourceDurationMs: 8000 });
    expect(update.endMs).toBe(7000);
  });

  it('end-edge headroom shrinks with speed', () => {
    const c = clip({ startMs: 1000, endMs: 5000, trimInMs: 0, speed: 2 });
    // 8s source at 2x → at most 4s of timeline.
    const update = clipEdgeUpdate(c, 'end', 30000, { ...av, sourceDurationMs: 8000 });
    expect(update.endMs).toBe(5000);
  });

  it('end-edge extends freely (up to the output cap) when the source duration is unknown', () => {
    const c = clip({ startMs: 1000, endMs: 5000, trimInMs: 0 });
    const update = clipEdgeUpdate(c, 'end', 30000, av);
    expect(update.endMs).toBe(30000);
  });

  it('image/text clips have no source window: edges move, trimInMs untouched', () => {
    const c = clip({ startMs: 1000, endMs: 5000, trimInMs: 500 });
    expect(
      clipEdgeUpdate(c, 'start', 2000, { hasSourceWindow: false, maxEndMs: 60000 })
    ).toEqual({ startMs: 2000, endMs: 5000 });
    expect(
      clipEdgeUpdate(c, 'end', 40000, { hasSourceWindow: false, maxEndMs: 60000 })
    ).toEqual({ startMs: 1000, endMs: 40000 });
  });

  it('keeps the minimum clip duration on both edges', () => {
    const c = clip({ startMs: 1000, endMs: 5000 });
    expect(clipEdgeUpdate(c, 'start', 4950, av).startMs).toBe(4900);
    expect(clipEdgeUpdate(c, 'end', 1050, av).endMs).toBe(1100);
  });

  it('reverse clips consume source from the other side: start edge keeps trimInMs…', () => {
    const c = clip({ startMs: 1000, endMs: 5000, trimInMs: 1000, reverse: true });
    const update = clipEdgeUpdate(c, 'start', 2500, av);
    // Omitted = unchanged: the reversed end frame stays anchored to trimInMs.
    expect(update.trimInMs).toBeUndefined();
    // …but extending left past the probed source end is still clamped.
    const clamped = clipEdgeUpdate(c, 'start', 0, { ...av, sourceDurationMs: 6000 });
    // Window can be at most 6000 - 1000 = 5000ms → startMs >= 0 here.
    expect(clamped.startMs).toBe(0);
    const tight = clipEdgeUpdate(c, 'start', 0, { ...av, sourceDurationMs: 4000 });
    expect(tight.startMs).toBe(2000); // window capped at 3000ms
  });

  it('reverse end-edge extension pulls trimInMs down and bottoms out at 0', () => {
    const c = clip({ startMs: 1000, endMs: 5000, trimInMs: 1000, reverse: true });
    expect(clipEdgeUpdate(c, 'end', 5500, av)).toEqual({
      startMs: 1000,
      endMs: 5500,
      trimInMs: 500,
    });
    // Only 1000ms of earlier source exists: 3s of extension collapses to 1s.
    const update = clipEdgeUpdate(c, 'end', 8000, av);
    expect(update.endMs).toBe(6000);
    expect(update.trimInMs).toBe(0);
  });
});

describe('canDropClipOnTrack', () => {
  it('allows same-type drops and rejects cross-type drops', () => {
    expect(canDropClipOnTrack('video', 'video')).toBe(true);
    expect(canDropClipOnTrack('audio', 'audio')).toBe(true);
    expect(canDropClipOnTrack('video', 'caption')).toBe(false);
    expect(canDropClipOnTrack('caption', 'video')).toBe(false);
    expect(canDropClipOnTrack('image', 'text')).toBe(false);
    expect(canDropClipOnTrack('text', 'caption')).toBe(false);
  });
});

describe('resolveClipPlacement', () => {
  const occupied = [
    { startMs: 1000, endMs: 3000, clipId: 'a' },
    { startMs: 6000, endMs: 9000, clipId: 'b' },
  ];

  it('returns the proposal unchanged when the window is free', () => {
    expect(resolveClipPlacement(occupied, { startMs: 3000, endMs: 6000 })).toEqual({
      startMs: 3000,
      endMs: 6000,
    });
    expect(resolveClipPlacement([], { startMs: 500, endMs: 1500 })).toEqual({
      startMs: 500,
      endMs: 1500,
    });
  });

  it('edge-touching intervals do not overlap', () => {
    expect(resolveClipPlacement(occupied, { startMs: 0, endMs: 1000 })).toEqual({
      startMs: 0,
      endMs: 1000,
    });
    expect(resolveClipPlacement(occupied, { startMs: 9000, endMs: 12000 })).toEqual({
      startMs: 9000,
      endMs: 12000,
    });
  });

  it('never treats the dragged clip itself as an obstacle', () => {
    expect(
      resolveClipPlacement(occupied, { startMs: 1000, endMs: 3000, clipId: 'a' })
    ).toEqual({ startMs: 1000, endMs: 3000 });
  });

  it('snaps to the nearest free gap edge within the threshold', () => {
    // 500ms clip overlapping a's head; flush BEFORE a (500–1000) is a 450ms shift.
    expect(
      resolveClipPlacement(occupied, { startMs: 950, endMs: 1450 }, 500)
    ).toEqual({ startMs: 500, endMs: 1000 });
    // Overlapping a's tail: a's end edge (3000) is the nearest free edge.
    expect(
      resolveClipPlacement(occupied, { startMs: 2900, endMs: 4900 }, 500)
    ).toEqual({ startMs: 3000, endMs: 5000 });
  });

  it('rejects when the nearest free edge is beyond the snap threshold', () => {
    // Dead center of clip a — 500ms to either edge, threshold 100.
    expect(resolveClipPlacement(occupied, { startMs: 1500, endMs: 3500 }, 100)).toBeNull();
  });

  it('threshold 0 is the strict free-window test', () => {
    expect(resolveClipPlacement(occupied, { startMs: 3000, endMs: 6000 }, 0)).not.toBeNull();
    expect(resolveClipPlacement(occupied, { startMs: 3001, endMs: 6001 }, 0)).toBeNull();
  });

  it('skips candidates that would collide with another clip', () => {
    // Gap between a and b is exactly 3000ms; a 4000ms clip cannot fit before b
    // or after a — the only free window is past b.
    expect(
      resolveClipPlacement(occupied, { startMs: 2500, endMs: 6500 }, 10000)
    ).toEqual({ startMs: 9000, endMs: 13000 });
  });

  it('skips candidates outside [0, maxEndMs]', () => {
    // The a–b gap (3000–4000) is narrower than the 2000ms clip and the space
    // past b runs over the 9500ms cap — every candidate is out.
    const tight = [
      { startMs: 1000, endMs: 3000, clipId: 'a' },
      { startMs: 4000, endMs: 9000, clipId: 'b' },
    ];
    expect(
      resolveClipPlacement(tight, { startMs: 1500, endMs: 3500 }, 10000, 9500)
    ).toBeNull();
    // And a free proposal that runs past the cap is rejected outright.
    expect(resolveClipPlacement([], { startMs: 8000, endMs: 12000 }, 0, 10000)).toBeNull();
  });

  it('rejects degenerate intervals', () => {
    expect(resolveClipPlacement(occupied, { startMs: 5000, endMs: 5000 })).toBeNull();
    expect(resolveClipPlacement(occupied, { startMs: 6000, endMs: 5000 })).toBeNull();
  });

  it('handles unsorted and zero-length obstacle input', () => {
    const messy = [
      { startMs: 6000, endMs: 9000, clipId: 'b' },
      { startMs: 2000, endMs: 2000, clipId: 'degenerate' },
      { startMs: 1000, endMs: 3000, clipId: 'a' },
    ];
    expect(resolveClipPlacement(messy, { startMs: 3100, endMs: 5900 })).toEqual({
      startMs: 3100,
      endMs: 5900,
    });
  });

  it('treats a resident freeze tail as occupied timeline content', () => {
    const frozen = [{ startMs: 0, endMs: 5000, freezeAtMs: 2000, clipId: 'a' }];
    // Both render from 5000 through 7000: the proposal must move to the
    // resident clip's effective end, not merely its base end.
    expect(resolveClipPlacement(frozen, { startMs: 5000, endMs: 7000 }, 0)).toBeNull();
    expect(resolveClipPlacement(frozen, { startMs: 5000, endMs: 7000 }, 5000, 10000)).toEqual({
      startMs: 7000,
      endMs: 9000,
    });
  });

  it('counts the proposed freeze tail when testing obstacles and bounds', () => {
    // The proposal's base interval ends at 5000 but its visible tail reaches
    // 7000, inside the resident clip.
    const resident = [{ startMs: 6000, endMs: 9000, clipId: 'b' }];
    expect(
      resolveClipPlacement(resident, { startMs: 0, endMs: 5000, freezeAtMs: 2000 }, 10000, 10000)
    ).toBeNull();
    // A free base window whose tail exceeds maxEndMs is rejected outright.
    expect(
      resolveClipPlacement([], { startMs: 5000, endMs: 10000, freezeAtMs: 2000 }, 0, 10000)
    ).toBeNull();
  });
});

describe('planTrackDrop', () => {
  const track = (id: string, type: VideoTrack['type'], clips: VideoTrack['clips'] = [], over: Partial<VideoTrack> = {}): VideoTrack =>
    ({ id, type, clips, ...over }) as VideoTrack;
  const member = (over: Partial<TrackDropMember> = {}): TrackDropMember => ({
    trackId: 'v1',
    clipId: 'c1',
    origStart: 0,
    origEnd: 2000,
    startMs: 4000,
    endMs: 6000,
    ...over,
  });
  const opts = { snapThresholdMs: 500, maxEndMs: 20000 };

  it('moves a single clip onto the hovered same-type track', () => {
    const tracks = [track('v1', 'video'), track('v2', 'video')];
    expect(planTrackDrop(tracks, [member()], 'v1', 'v2', opts)).toEqual([
      { trackId: 'v1', clipId: 'c1', toTrackId: 'v2', startMs: 4000, endMs: 6000 },
    ]);
  });

  it('returns null for a drop on the clip’s own track (delta 0)', () => {
    const tracks = [track('v1', 'video'), track('v2', 'video')];
    expect(planTrackDrop(tracks, [member()], 'v1', 'v1', opts)).toBeNull();
  });

  it('rejects type-mismatched and locked targets', () => {
    const tracks = [track('v1', 'video'), track('a1', 'audio'), track('v2', 'video', [], { locked: true })];
    expect(planTrackDrop(tracks, [member()], 'v1', 'a1', opts)).toBeNull();
    expect(planTrackDrop(tracks, [member()], 'v1', 'v2', opts)).toBeNull();
  });

  it('collision-resolves the landing window on the target track', () => {
    const tracks = [
      track('v1', 'video'),
      track('v2', 'video', [clip({ id: 'x', startMs: 3500, endMs: 6100 })]),
    ];
    // Proposed 4000–6000 sits inside x; both flush edges are >2000ms away —
    // beyond the 500ms threshold → null (the drop reverts).
    expect(planTrackDrop(tracks, [member()], 'v1', 'v2', opts)).toBeNull();
    // Clipping x's head by 100ms: snapping flush BEFORE x is a 100ms shift.
    const snug = [
      track('v1', 'video'),
      track('v2', 'video', [clip({ id: 'x', startMs: 5900, endMs: 8000 })]),
    ];
    expect(planTrackDrop(snug, [member()], 'v1', 'v2', opts)).toEqual([
      { trackId: 'v1', clipId: 'c1', toTrackId: 'v2', startMs: 3900, endMs: 5900 },
    ]);
  });

  it('treats the resident freeze tail as occupied when dropping', () => {
    const tracks = [
      track('v1', 'video'),
      track('v2', 'video', [clip({ id: 'x', startMs: 0, endMs: 5000, freezeAtMs: 2000 })]),
    ];
    const dropped = member({ startMs: 5000, endMs: 7000 });
    // Flush against the base end would overlap x's held frame (through 7000).
    expect(planTrackDrop(tracks, [dropped], 'v1', 'v2', opts)).toBeNull();
    expect(
      planTrackDrop(tracks, [dropped], 'v1', 'v2', { ...opts, snapThresholdMs: 5000 })
    ).toEqual([
      { trackId: 'v1', clipId: 'c1', toTrackId: 'v2', startMs: 7000, endMs: 9000 },
    ]);
  });

  it('rejects a freeze tail past the output even with Alt overlap allowed', () => {
    const tracks = [track('v1', 'video'), track('v2', 'video')];
    const dropped = member({ startMs: 5000, endMs: 10000, freezeAtMs: 2000 });
    expect(
      planTrackDrop(tracks, [dropped], 'v1', 'v2', {
        ...opts,
        maxEndMs: 10000,
        allowOverlap: true,
      })
    ).toBeNull();
  });

  it('Alt (allowOverlap) keeps the proposed window even over another clip', () => {
    const tracks = [
      track('v1', 'video'),
      track('v2', 'video', [clip({ id: 'x', startMs: 4000, endMs: 6000 })]),
    ];
    expect(
      planTrackDrop(tracks, [member()], 'v1', 'v2', { ...opts, allowOverlap: true })
    ).toEqual([{ trackId: 'v1', clipId: 'c1', toTrackId: 'v2', startMs: 4000, endMs: 6000 }]);
  });

  it('applies one vertical delta to every group member', () => {
    const tracks = [
      track('v1', 'video'),
      track('a1', 'audio'),
      track('v2', 'video'),
      track('a2', 'audio'),
    ];
    const members = [
      member(),
      member({ trackId: 'a1', clipId: 'c2', origStart: 1000, origEnd: 2500, startMs: 5000, endMs: 6500 }),
    ];
    // Dragging v1's clip onto v2 (delta +2) must land a1's member on a2.
    expect(planTrackDrop(tracks, members, 'v1', 'v2', opts)).toEqual([
      { trackId: 'v1', clipId: 'c1', toTrackId: 'v2', startMs: 4000, endMs: 6000 },
      { trackId: 'a1', clipId: 'c2', toTrackId: 'a2', startMs: 5000, endMs: 6500 },
    ]);
  });

  it('rejects the group when any member’s target row is missing or mismatched', () => {
    const tracks = [track('v1', 'video'), track('a1', 'audio'), track('v2', 'video')];
    const members = [member(), member({ trackId: 'a1', clipId: 'c2', startMs: 5000, endMs: 6500 })];
    // Delta +2 from a1 lands past the last track — no row to receive it.
    expect(planTrackDrop(tracks, members, 'v1', 'v2', opts)).toBeNull();
    // Delta +1 from v1 puts the video member on an AUDIO track.
    expect(planTrackDrop(tracks, members, 'v1', 'a1', opts)).toBeNull();
  });

  it('members moving onto each other’s vacated tracks do not block one another', () => {
    const tracks = [
      track('v1', 'video', [clip({ id: 'c1', startMs: 0, endMs: 2000 })]),
      track('v2', 'video', [clip({ id: 'c2', startMs: 0, endMs: 2000 })]),
      track('v3', 'video'),
    ];
    const members = [
      member({ trackId: 'v1', clipId: 'c1', startMs: 0, endMs: 2000 }),
      member({ trackId: 'v2', clipId: 'c2', startMs: 0, endMs: 2000 }),
    ];
    // Dragging v1's clip onto v2 (delta +1): c1 → v2 at the very window c2 is
    // vacating, c2 → v3. Members are excluded from each other's obstacles.
    expect(planTrackDrop(tracks, members, 'v1', 'v2', opts)).toEqual([
      { trackId: 'v1', clipId: 'c1', toTrackId: 'v2', startMs: 0, endMs: 2000 },
      { trackId: 'v2', clipId: 'c2', toTrackId: 'v3', startMs: 0, endMs: 2000 },
    ]);
  });
});


describe('motion path geometry composition', () => {
  it('translates a path with a whole-clip drag', () => {
    const animated = clip({
      motionPath: { points: [{ x: 10, y: 20, tMs: 0 }, { x: 100, y: 120, tMs: 4000 }] },
    });
    const update = clipGeometryUpdate(animated, box(), box({ x: 40, y: 60 }), 2000);
    expect(update?.motionPath?.points).toEqual([
      { x: 40, y: 60, tMs: 0 },
      { x: 130, y: 160, tMs: 4000 },
    ]);
  });

  it('does not move the path when editing the keyframe under the playhead', () => {
    const animated = clip({
      motionPath: { points: [{ x: 10, y: 20, tMs: 0 }, { x: 100, y: 120, tMs: 4000 }] },
      keyframes: [{ tMs: 1000, props: { x: 10, y: 20 } }],
    });
    const update = clipGeometryUpdate(
      animated,
      box(),
      box({ x: 40, y: 60 }),
      2000
    );
    expect(update?.keyframes?.[0].props).toMatchObject({ x: 40, y: 60 });
    expect(update?.motionPath).toBeUndefined();
  });
});
