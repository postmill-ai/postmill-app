import { describe, expect, it } from 'vitest';
import {
  moveClipPreservingDuration,
  timelineCollisionToleranceMs,
  timelineIsNewTrackZone,
  timelineSnapThresholdMs,
  timelineTrackAtClientY,
  timelineTrackIndexAtClientY,
  timelineHorizontalScrollDelta,
  timelineDragDeltaMs,
} from './timeline-geometry';

const geometry = { rulerHeight: 22, trackHeight: 36, trackGap: 4 };

describe('timeline row geometry', () => {
  it('measures rows from the scroll viewport, excluding only its ruler', () => {
    expect(timelineTrackIndexAtClientY(140, 100, 0, geometry)).toBe(0);
    expect(timelineTrackIndexAtClientY(180, 100, 0, geometry)).toBe(1);
    expect(timelineTrackIndexAtClientY(140, 100, 80, geometry)).toBe(2);
  });

  it('does not include toolbar height in row hit-testing', () => {
    const tracks = ['first', 'second'];
    expect(timelineTrackAtClientY(tracks, 180, 100, 0, geometry)).toBe('second');
    expect(timelineTrackAtClientY(tracks, 99, 100, 0, geometry)).toBeUndefined();
  });

  it('limits intentional track creation to the virtual row below the last row', () => {
    expect(timelineIsNewTrackZone(2, 40, 220, 100, 0, geometry)).toBe(true);
    expect(timelineIsNewTrackZone(2, 40, 260, 100, 0, geometry)).toBe(false);
    expect(timelineIsNewTrackZone(40, 40, 220, 100, 0, geometry)).toBe(false);
  });

  it('uses cumulative compact and collapsed heights for tracks and the new-track zone', () => {
    const variable = { ...geometry, trackHeight: 36, trackGap: 2, trackHeights: [36, 28, 36] };
    expect(timelineTrackAtClientY(['a', 'b', 'c'], 140, 100, 0, variable)).toBe('a');
    expect(timelineTrackAtClientY(['a', 'b', 'c'], 175, 100, 0, variable)).toBe('b');
    expect(timelineTrackAtClientY(['a', 'b', 'c'], 200, 100, 0, variable)).toBe('c');
    expect(timelineTrackIndexAtClientY(230, 100, 0, variable)).toBe(3);
    expect(timelineTrackIndexAtClientY(270, 100, 0, variable)).toBe(4);
    expect(timelineIsNewTrackZone(3, 40, 230, 100, 0, variable)).toBe(true);
    expect(timelineIsNewTrackZone(3, 40, 270, 100, 0, variable)).toBe(false);
  });
});

describe('timeline thresholds', () => {
  it('keeps edge snapping small and zoom-aware at min/default/max zoom', () => {
    expect(timelineSnapThresholdMs(0.01)).toBe(100);
    expect(timelineSnapThresholdMs(0.25)).toBe(24);
    expect(timelineSnapThresholdMs(4)).toBe(1.5);
  });

  it('uses a separate, tighter tolerance for collision relocation', () => {
    for (const zoom of [0.01, 0.25, 4]) {
      expect(timelineCollisionToleranceMs(zoom)).toBeLessThan(
        timelineSnapThresholdMs(zoom)
      );
      expect(timelineCollisionToleranceMs(zoom)).toBeLessThanOrEqual(40);
    }
  });
});

describe('timelineHorizontalScrollDelta', () => {
  it('ramps toward both horizontal edges and stops outside or in the middle', () => {
    expect(timelineHorizontalScrollDelta(100, 500, 100)).toBe(-8);
    expect(timelineHorizontalScrollDelta(100, 500, 114)).toBe(-4);
    expect(timelineHorizontalScrollDelta(100, 500, 300)).toBe(0);
    expect(timelineHorizontalScrollDelta(100, 500, 486)).toBe(4);
    expect(timelineHorizontalScrollDelta(100, 500, 500)).toBe(8);
    expect(timelineHorizontalScrollDelta(100, 500, 50)).toBe(0);
  });
});

describe('timelineDragDeltaMs', () => {
  it('adds viewport auto-scroll to the pointer displacement in both directions', () => {
    expect(timelineDragDeltaMs(100, 100, 0, 250, 0.25)).toBe(1000);
    expect(timelineDragDeltaMs(100, 100, 250, 0, 0.25)).toBe(-1000);
    expect(timelineDragDeltaMs(100, 150, 0, 250, 0.25)).toBe(1200);
  });
});

describe('moveClipPreservingDuration', () => {
  it('moves both clip edges', () => {
    expect(moveClipPreservingDuration({ startMs: 1000, endMs: 4500 }, 100, 10000)).toEqual({
      startMs: 1100,
      endMs: 4600,
    });
  });

  it('clamps at both composition boundaries without trimming', () => {
    expect(moveClipPreservingDuration({ startMs: 1000, endMs: 4500 }, -5000, 10000)).toEqual({
      startMs: 0,
      endMs: 3500,
    });
    expect(moveClipPreservingDuration({ startMs: 1000, endMs: 4500 }, 9000, 10000)).toEqual({
      startMs: 6500,
      endMs: 10000,
    });
  });

  it('keeps a freeze tail inside the composition when moving right', () => {
    // Visible through 5000 + 2000 = 7000 at the head. The rightmost allowed
    // start is 10000 - 5000 - 2000 = 3000, NOT 5000 (which would render
    // through 12000).
    expect(
      moveClipPreservingDuration(
        { startMs: 0, endMs: 5000, freezeAtMs: 2000 },
        9000,
        10000
      )
    ).toEqual({ startMs: 3000, endMs: 8000 });
  });

  it('still pins a freeze clip at t=0 without shortening it', () => {
    expect(
      moveClipPreservingDuration(
        { startMs: 2000, endMs: 4000, freezeAtMs: 1000 },
        -9000,
        10000
      )
    ).toEqual({ startMs: 0, endMs: 2000 });
  });
});
