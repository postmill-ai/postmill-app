/**
 * Designer timeline ownership stored on an AIMediaJob.
 *
 * A timeline job belongs to one design. Jobs that mutate an existing clip
 * (upscale / background removal / video-to-video / segment regenerate) also
 * carry the clip target they must resume into, so remount re-attachment never
 * turns a transform into a brand-new clip. Jobs without a target are insert
 * generations that land at the playhead.
 */
export type TimelineDesignTargetKind = 'clip' | 'segment';

export interface TimelineDesignTarget {
  kind: TimelineDesignTargetKind;
  outputIndex: number;
  trackId: string;
  clipId: string;
}

export interface TimelineMediaContext {
  designId?: string;
  designTarget?: TimelineDesignTarget;
}

const MAX_ID_LENGTH = 64;

export function serializeTimelineDesignTarget(
  target?: TimelineDesignTarget | null,
): string | null {
  if (!target) return null;
  return JSON.stringify({
    kind: target.kind,
    outputIndex: target.outputIndex,
    trackId: target.trackId,
    clipId: target.clipId,
  });
}

/**
 * Parse a persisted `AIMediaJob.designTarget`. Invalid or legacy values resolve
 * to null — callers must treat that as "no target" and never mutate a clip.
 */
export function parseTimelineDesignTarget(
  raw?: string | null,
): TimelineDesignTarget | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<TimelineDesignTarget> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.kind !== 'clip' && parsed.kind !== 'segment') return null;
    if (!Number.isInteger(parsed.outputIndex) || (parsed.outputIndex as number) < 0) {
      return null;
    }
    if (
      typeof parsed.trackId !== 'string' ||
      !parsed.trackId ||
      parsed.trackId.length > MAX_ID_LENGTH
    ) {
      return null;
    }
    if (
      typeof parsed.clipId !== 'string' ||
      !parsed.clipId ||
      parsed.clipId.length > MAX_ID_LENGTH
    ) {
      return null;
    }
    return {
      kind: parsed.kind,
      outputIndex: parsed.outputIndex as number,
      trackId: parsed.trackId,
      clipId: parsed.clipId,
    };
  } catch {
    return null;
  }
}
