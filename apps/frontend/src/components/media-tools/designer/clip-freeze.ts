/**
 * Freeze-tail bounds.
 *
 * A freeze frame keeps a clip visible for `freezeAtMs` past its base `endMs`
 * (see the preview/export `effectiveEnd` helpers). That tail is therefore
 * occupied timeline space: it must stay inside the output and must not run
 * into the next clip on the same track — the same collision rule clip moves
 * use in `clip-geometry.ts` / `timeline-geometry.ts`.
 */

export interface FreezeBoundsClip {
  /** Omitted only for a detached interval; real clips always have an id. */
  id?: string;
  endMs: number;
}

export interface FreezeBoundsTrackClip {
  id: string;
  startMs: number;
  endMs: number;
}

/**
 * Largest freeze hold the clip can take without its visible tail
 * (`endMs + freezeAtMs`) passing the output end or the next clip start.
 * Returns 0 when the base clip already reaches either boundary.
 */
export const maxFreezeAtMs = (
  clip: FreezeBoundsClip,
  trackClips: readonly FreezeBoundsTrackClip[],
  outputDurationMs: number
): number => {
  const outputRoom = outputDurationMs - clip.endMs;
  // Only clips at/after this clip's end can be "next": an overlapping clip
  // already collides in the base interval, which a freeze value cannot fix.
  const nextStart = trackClips.reduce((nearest, other) => {
    if (clip.id !== undefined && other.id === clip.id) return nearest;
    if (other.startMs < clip.endMs) return nearest;
    return Math.min(nearest, other.startMs);
  }, Number.POSITIVE_INFINITY);
  const nextRoom = Number.isFinite(nextStart)
    ? nextStart - clip.endMs
    : Number.POSITIVE_INFINITY;
  return Math.max(0, Math.min(outputRoom, nextRoom));
};

/**
 * Clamp a requested freeze hold into the clip's available tail space.
 * Negative input (the schema allows only >= 0) is treated as no freeze.
 */
export const clampFreezeAtMs = (
  requestedFreezeAtMs: number,
  clip: FreezeBoundsClip,
  trackClips: readonly FreezeBoundsTrackClip[],
  outputDurationMs: number
): number => {
  const requested = Number.isFinite(requestedFreezeAtMs)
    ? Math.max(0, requestedFreezeAtMs)
    : 0;
  return Math.min(requested, maxFreezeAtMs(clip, trackClips, outputDurationMs));
};
