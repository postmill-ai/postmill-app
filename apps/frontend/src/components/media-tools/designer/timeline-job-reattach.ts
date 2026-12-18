/**
 * Remount re-attachment plan for Designer timeline media jobs.
 *
 * The server stores the owning design on each timeline job, plus the clip
 * target for transform operations. Only jobs whose design matches the design
 * currently open may be resumed; a target job resumes into its original clip
 * instead of inserting a new one.
 */
export type TimelineJobClipType = 'video' | 'audio';

export type TimelineDesignTargetKind = 'clip' | 'segment';

export interface TimelineDesignTarget {
  kind: TimelineDesignTargetKind;
  outputIndex: number;
  trackId: string;
  clipId: string;
}

export interface TimelineJobRow {
  id: string;
  operation: string;
  status: string;
  designId?: string | null;
  designTarget?: unknown;
  createdAt?: string;
}

// Media-job operation → timeline clip type, for the mount-time re-attach of
// in-flight generations. Image / stt / design-export jobs are skipped — they
// don't land as timeline clips here.
export const TIMELINE_JOB_TYPE: Record<string, TimelineJobClipType> = {
  video: 'video',
  avatar: 'video',
  slide: 'video',
  caption: 'video',
  'video-bg': 'video',
  'video-upscale': 'video',
  audio: 'audio',
};

const MAX_ID_LENGTH = 64;

export function parseTimelineDesignTarget(value: unknown): TimelineDesignTarget | null {
  if (!value || typeof value !== 'object') return null;
  const target = value as Partial<TimelineDesignTarget>;
  if (target.kind !== 'clip' && target.kind !== 'segment') return null;
  if (!Number.isInteger(target.outputIndex) || (target.outputIndex as number) < 0) {
    return null;
  }
  if (
    typeof target.trackId !== 'string' ||
    !target.trackId ||
    target.trackId.length > MAX_ID_LENGTH
  ) {
    return null;
  }
  if (
    typeof target.clipId !== 'string' ||
    !target.clipId ||
    target.clipId.length > MAX_ID_LENGTH
  ) {
    return null;
  }
  return {
    kind: target.kind,
    outputIndex: target.outputIndex as number,
    trackId: target.trackId,
    clipId: target.clipId,
  };
}

export type TimelineReattachPlan =
  | { jobId: string; mode: 'insert'; type: TimelineJobClipType }
  | { jobId: string; mode: 'target'; target: TimelineDesignTarget };

/**
 * Filter the org job list down to the current design and classify each job.
 * `designId` must be a real id — a design that has not been saved yet cannot
 * own a server-side job, so it never re-attaches anything.
 */
export function planTimelineReattach(
  jobs: TimelineJobRow[],
  designId: string | null | undefined,
): TimelineReattachPlan[] {
  if (!designId) return [];
  const plans: TimelineReattachPlan[] = [];
  const seen = new Set<string>();
  const seenTargets = new Set<string>();
  // Newest first, so when several transforms are pending on the same clip only
  // the latest one is resumed (an older result must not land after it).
  const ordered = [...jobs].sort(
    (a, b) =>
      (Date.parse(b?.createdAt ?? '') || 0) - (Date.parse(a?.createdAt ?? '') || 0)
  );
  for (const job of ordered) {
    if (!job || typeof job.id !== 'string' || seen.has(job.id)) continue;
    if (job.designId !== designId) continue;
    if (job.status !== 'pending' && job.status !== 'processing') continue;
    seen.add(job.id);

    const hasTarget = job.designTarget !== null && job.designTarget !== undefined;
    const target = parseTimelineDesignTarget(job.designTarget);
    if (target) {
      const targetKey = `${target.outputIndex}:${target.trackId}:${target.clipId}`;
      if (seenTargets.has(targetKey)) continue;
      seenTargets.add(targetKey);
      plans.push({ jobId: job.id, mode: 'target', target });
      continue;
    }
    // A job that claims a target but whose target is corrupt must never fall
    // back to inserting a clip.
    if (hasTarget) continue;
    const type = TIMELINE_JOB_TYPE[job.operation];
    if (!type) continue;
    plans.push({ jobId: job.id, mode: 'insert', type });
  }
  return plans;
}
