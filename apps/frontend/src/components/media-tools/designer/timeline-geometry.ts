import { DRAG_SCROLL_EDGE_PX, DRAG_SCROLL_MAX_SPEED_PX } from './panels/drag-auto-scroll';

export const timelineHorizontalScrollDelta = (
  containerLeft: number,
  containerRight: number,
  pointerX: number,
  edgePx: number = DRAG_SCROLL_EDGE_PX,
  maxSpeedPx: number = DRAG_SCROLL_MAX_SPEED_PX
): number => {
  if (pointerX < containerLeft || pointerX > containerRight) return 0;
  const fromLeft = pointerX - containerLeft;
  if (fromLeft < edgePx) {
    return -Math.max(1, Math.round(maxSpeedPx * (1 - fromLeft / edgePx)));
  }
  const fromRight = containerRight - pointerX;
  if (fromRight < edgePx) {
    return Math.max(1, Math.round(maxSpeedPx * (1 - fromRight / edgePx)));
  }
  return 0;
};

export interface TimelineRowGeometry {
  rulerHeight: number;
  trackHeight: number;
  trackGap: number;
  trackHeights?: number[];
}

export const timelineRowTops = (
  trackCount: number,
  geometry: TimelineRowGeometry
): number[] => {
  if (!geometry.trackHeights) {
    return Array.from({ length: trackCount }, (_, index) =>
      geometry.rulerHeight + index * (geometry.trackHeight + geometry.trackGap)
    );
  }
  let top = geometry.rulerHeight;
  return geometry.trackHeights.slice(0, trackCount).map((height) => {
    const current = top;
    top += height + geometry.trackGap;
    return current;
  });
};

export const timelineTrackIndexAtClientY = (
  clientY: number,
  viewportTop: number,
  scrollTop: number,
  geometry: TimelineRowGeometry
): number => {
  const contentY = clientY - viewportTop + scrollTop - geometry.rulerHeight;
  if (!geometry.trackHeights) {
    return Math.floor(contentY / (geometry.trackHeight + geometry.trackGap));
  }
  if (contentY < 0) return -1;
  let rowTop = 0;
  for (let index = 0; index < geometry.trackHeights.length; index++) {
    if (contentY < rowTop + geometry.trackHeights[index] + geometry.trackGap) return index;
    rowTop += geometry.trackHeights[index] + geometry.trackGap;
  }
  return contentY < rowTop + geometry.trackHeight + geometry.trackGap
    ? geometry.trackHeights.length
    : geometry.trackHeights.length + 1;
};

export const timelineTrackAtClientY = <T>(
  tracks: T[],
  clientY: number,
  viewportTop: number,
  scrollTop: number,
  geometry: TimelineRowGeometry
): T | undefined => {
  const index = timelineTrackIndexAtClientY(clientY, viewportTop, scrollTop, geometry);
  return index >= 0 && index < tracks.length ? tracks[index] : undefined;
};

export const timelineIsNewTrackZone = (
  trackCount: number,
  maxTracks: number,
  clientY: number,
  viewportTop: number,
  scrollTop: number,
  geometry: TimelineRowGeometry
): boolean =>
  trackCount < maxTracks &&
  timelineTrackIndexAtClientY(clientY, viewportTop, scrollTop, geometry) === trackCount;

const boundedScreenThreshold = (
  pixelsPerMs: number,
  screenPx: number,
  maxMs: number
): number => Math.max(1, Math.min(maxMs, screenPx / Math.max(0.0001, pixelsPerMs)));

export const timelineSnapThresholdMs = (pixelsPerMs: number): number =>
  boundedScreenThreshold(pixelsPerMs, 6, 100);

export const timelineCollisionToleranceMs = (pixelsPerMs: number): number =>
  boundedScreenThreshold(pixelsPerMs, 2, 40);

export const timelineDragDeltaMs = (
  startClientX: number,
  clientX: number,
  startScrollLeft: number,
  scrollLeft: number,
  pixelsPerMs: number
): number =>
  (clientX - startClientX + scrollLeft - startScrollLeft) / Math.max(0.0001, pixelsPerMs);

export const moveClipPreservingDuration = (
  clip: { startMs: number; endMs: number; freezeAtMs?: number },
  deltaMs: number,
  durationMs: number
): { startMs: number; endMs: number } => {
  const clipDuration = clip.endMs - clip.startMs;
  // A freeze hold is visible timeline content past endMs; the moved clip must
  // keep that tail inside the composition, not just its base interval.
  const visibleDuration = clipDuration + Math.max(0, clip.freezeAtMs ?? 0);
  const startMs = Math.round(
    Math.max(0, Math.min(durationMs - visibleDuration, clip.startMs + deltaMs))
  );
  return { startMs, endMs: Math.round(startMs + clipDuration) };
};
