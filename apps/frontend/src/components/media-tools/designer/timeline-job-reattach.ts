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
  /**
   * Identity of the clip media the transform started from. Persisted with the
   * job so a remount can refuse to overwrite a clip whose source was replaced
   * while the job was in flight or before the design was reopened.
   */
  sourceFingerprint?: string;
  /** Originating clip src (short values only) for readable target matching. */
  sourceSrc?: string;
  /** Originating clip fileId when present at request time. */
  sourceFileId?: string;
}

export interface TimelineSourceClip {
  src?: string;
  fileId?: string;
  originalSrc?: string;
  originalFileId?: string;
  smartFilters?: unknown;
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
const MAX_FILE_ID_LENGTH = 200;
const MAX_SOURCE_SRC_LENGTH = 2048;
const MAX_FINGERPRINT_LENGTH = 128;

function hashSourceIdentity(input: string): string {
  // Synchronous, dependency-free 64-bit FNV-style digest. This is an identity
  // guard for stale timeline jobs, not a security boundary — a collision only
  // matters between two sources the same user attached to one clip.
  let h1 = 0x811c9dc5;
  let h2 = 0x9747b28c;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ code, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0)
    .toString(16)
    .padStart(8, '0')}`;
}

/**
 * Stable fingerprint of everything that makes up a clip's source media. A
 * transform started from source A must never land on a clip now showing B.
 */
export function clipSourceFingerprint(clip: TimelineSourceClip): string | undefined {
  if (!clip.src) return undefined;
  return hashSourceIdentity(
    JSON.stringify([
      clip.src,
      clip.fileId ?? null,
      clip.originalSrc ?? null,
      clip.originalFileId ?? null,
      clip.smartFilters ?? [],
    ])
  );
}

/** Fields persisted on a target job so remount adoption can verify the source. */
export function timelineTargetSourceFields(
  clip: TimelineSourceClip
): Pick<TimelineDesignTarget, 'sourceFingerprint' | 'sourceSrc' | 'sourceFileId'> {
  const sourceFingerprint = clipSourceFingerprint(clip);
  if (!sourceFingerprint) return {};
  return {
    sourceFingerprint,
    ...(clip.src && clip.src.length <= MAX_SOURCE_SRC_LENGTH
      ? { sourceSrc: clip.src }
      : {}),
    ...(clip.fileId && clip.fileId.length <= MAX_FILE_ID_LENGTH
      ? { sourceFileId: clip.fileId }
      : {}),
  };
}

/**
 * Whether the clip still carries the source a target job started from.
 * Targets persisted before source identity was recorded cannot prove the clip
 * is unchanged, so they are not adopted.
 */
export function timelineTargetSourceMatches(
  target: Pick<TimelineDesignTarget, 'sourceFingerprint' | 'sourceSrc' | 'sourceFileId'>,
  clip: TimelineSourceClip | undefined
): boolean {
  if (!clip?.src) return false;
  const hasFingerprint = typeof target.sourceFingerprint === 'string' && !!target.sourceFingerprint;
  const hasSrc = typeof target.sourceSrc === 'string' && !!target.sourceSrc;
  const hasFileId = typeof target.sourceFileId === 'string' && !!target.sourceFileId;
  if (!hasFingerprint && !hasSrc && !hasFileId) return false;
  if (hasFingerprint && clipSourceFingerprint(clip) !== target.sourceFingerprint) {
    return false;
  }
  if (hasSrc && clip.src !== target.sourceSrc) return false;
  if (hasFileId && clip.fileId !== target.sourceFileId) return false;
  return true;
}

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
  if (
    target.sourceFingerprint !== undefined &&
    (typeof target.sourceFingerprint !== 'string' ||
      !target.sourceFingerprint ||
      target.sourceFingerprint.length > MAX_FINGERPRINT_LENGTH)
  ) {
    return null;
  }
  if (
    target.sourceSrc !== undefined &&
    (typeof target.sourceSrc !== 'string' ||
      !target.sourceSrc ||
      target.sourceSrc.length > MAX_SOURCE_SRC_LENGTH)
  ) {
    return null;
  }
  if (
    target.sourceFileId !== undefined &&
    (typeof target.sourceFileId !== 'string' ||
      !target.sourceFileId ||
      target.sourceFileId.length > MAX_FILE_ID_LENGTH)
  ) {
    return null;
  }
  return {
    kind: target.kind,
    outputIndex: target.outputIndex as number,
    trackId: target.trackId,
    clipId: target.clipId,
    ...(target.sourceFingerprint ? { sourceFingerprint: target.sourceFingerprint } : {}),
    ...(target.sourceSrc ? { sourceSrc: target.sourceSrc } : {}),
    ...(target.sourceFileId ? { sourceFileId: target.sourceFileId } : {}),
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
