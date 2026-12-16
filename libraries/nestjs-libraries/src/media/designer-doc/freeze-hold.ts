import type {
  DesignerDoc,
  VideoClip,
  VideoOutput,
  VideoTrack,
} from './designer-doc.schema';
import { hasSpeedCurve, sourceTimeForClipTime } from './speed-curve';

/**
 * Repair Freeze Frame holds that an old lenient save clamped to 0.1x.
 *
 * `freezeFrameAt` has always written `speed: 0` for the held segment, but until
 * the schema learned that 0 means "hold" (see `StrictClipSpeedSchema` and
 * `lenientClipSpeed` in `designer-doc.schema`), every save/render/export ran
 * through the lenient parser, which clamped 0 up to the moving-clip minimum,
 * 0.1. The stored hold therefore plays at 1/10 speed instead of standing still.
 *
 * A Freeze Frame hold is identifiable without a marker: it is a 2-second,
 * curve-less clip sitting flush between the two halves of the clip it split,
 * carrying the same source and the source time Freeze Frame computed for the
 * cut (`trimInMs` + elapsed for a constant-speed clip).
 * `next.trimInMs` also equals that time, because `freezeFrameAt` resumes from
 * the frame it held. Requiring all of those together keeps a genuine 0.1x
 * slow-motion clip untouched unless it happens to reproduce the exact split.
 *
 * Runs on load (from `migrateDoc`), so a repaired document keeps the hold after
 * the next save. It is idempotent: a clip already at speed 0 no longer matches.
 */
export const FREEZE_HOLD_DURATION_MS = 2000;
const CLAMPED_HOLD_SPEED = 0.1;
/** Sub-millisecond float noise between the two source-time calculations. */
const SOURCE_TIME_EPSILON_MS = 0.5;

const isClampedFreezeHold = (clips: VideoClip[], index: number): boolean => {
  const hold = clips[index];
  if (!hold || hold.speed !== CLAMPED_HOLD_SPEED) return false;
  if (hold.reverse || hold.speedCurve?.length) return false;
  if (hold.endMs - hold.startMs !== FREEZE_HOLD_DURATION_MS) return false;
  if (typeof hold.trimInMs !== 'number' || !hold.src) return false;

  const before = clips[index - 1];
  const after = clips[index + 1];
  if (!before || !after) return false;
  if (before.endMs !== hold.startMs || after.startMs !== hold.endMs) return false;
  if (before.src !== hold.src || after.src !== hold.src) return false;
  if ((before.fileId ?? null) !== (hold.fileId ?? null)) return false;
  if ((after.fileId ?? null) !== (hold.fileId ?? null)) return false;

  // The resumed segment starts on the frame the hold shows.
  if (after.trimInMs !== hold.trimInMs) return false;

  // And the hold shows the frame `freezeFrameAt` computed for the cut. Without
  // a speed curve that was always `trimInMs + elapsed` (speed and reverse
  // ignored), so a hold split from a 2x, 0.5x or reversed clip still matches;
  // with a curve it was the integrated source time.
  const beforeLengthMs = before.endMs - before.startMs;
  const beforeSourceEnd = hasSpeedCurve(before)
    ? sourceTimeForClipTime(before, beforeLengthMs)
    : (before.trimInMs ?? 0) + beforeLengthMs;
  return Math.abs(beforeSourceEnd - hold.trimInMs) <= SOURCE_TIME_EPSILON_MS;
};

const repairTrack = (track: VideoTrack): VideoTrack => {
  if (track.type !== 'video') return track;
  let repaired: VideoClip[] | null = null;
  track.clips.forEach((clip, index) => {
    if (!isClampedFreezeHold(track.clips, index)) return;
    if (!repaired) repaired = track.clips.slice();
    repaired[index] = { ...clip, speed: 0 };
  });
  return repaired ? { ...track, clips: repaired } : track;
};

const isVideoOutput = (output: DesignerDoc['outputs'][number]): output is VideoOutput =>
  'tracks' in output && Array.isArray(output.tracks);

/** Restore every identifiable clamped Freeze Frame hold. Returns the same doc when none match. */
export const repairClampedFreezeHolds = <T extends DesignerDoc>(doc: T): T => {
  if (doc?.mode !== 'video' || !Array.isArray(doc.outputs)) return doc;

  let changed = false;
  const outputs = doc.outputs.map((output) => {
    if (!isVideoOutput(output)) return output;
    let outputChanged = false;
    const tracks = output.tracks.map((track) => {
      const repaired = repairTrack(track);
      if (repaired !== track) outputChanged = true;
      return repaired;
    });
    if (!outputChanged) return output;
    changed = true;
    return { ...output, tracks };
  });

  return changed ? { ...doc, outputs } : doc;
};
