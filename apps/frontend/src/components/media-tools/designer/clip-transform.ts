import { JOB_MAX_POLLS, JOB_POLL_INTERVAL_MS } from './add-media-to-timeline';
import { isArtifactPath } from '@postmill-ai/frontend/components/launches/ai.video';
import { presentJobError } from '@postmill-ai/frontend/components/ai/provider-error';
import {
  beginClipMediaOperation,
  clipAt,
  clipMediaOperationIsLatest,
  clipMediaSourceMatches,
  type ClipMediaOperation,
} from './clip-media';
import type { createDesignerStore, VideoClip, VideoOutput } from './designer.store';
import { timelineTargetSourceFields } from './timeline-job-reattach';

type StoreApi = ReturnType<typeof createDesignerStore>;

/**
 * The two video background-removal models, keyed by the choice the UI offers
 * (Inspector section + timeline clip menu). `white` is lucataco/rembg-video
 * (general salient-object segmentation, best on white backgrounds); `green`
 * is arielreplicate/robust_video_matting (people matting, best on green
 * screens). Both must stay on the backend 'video-background' allowlist
 * (replicate-catalog.allowlist.ts) — the API 400s anything else. Omitting
 * `model` entirely is the "Auto" choice: the org's configured default wins.
 */
export const VIDEO_BG_REMOVAL_MODELS = {
  white: 'lucataco/rembg-video',
  green: 'arielreplicate/robust_video_matting',
} as const;

export interface ClipTransformTarget {
  outputIndex: number;
  trackId: string;
  clipId: string;
}

export interface LandClipTransformArtifactOptions {
  store: StoreApi;
  target: ClipTransformTarget;
  /** The clip the operation started from, captured before the request. */
  before: VideoClip;
  operation: ClipMediaOperation;
  designSession: number;
  artifactUrl: string;
  /** Whole-clip transforms swap src only; segment transforms re-time the clip. */
  wholeClip: boolean;
  probe: (src: string) => Promise<{ durationMs: number }>;
  isMounted?: () => boolean;
  /** Refuse to land the artifact after the open design switched. */
  isStillSameDesign?: () => boolean;
}

/**
 * Land an already-fetched transform artifact on its clip, unless a newer media
 * edit or transform has superseded the request. Segment regeneration probes the
 * result before re-timing, so the freshness check also runs after that probe.
 */
export async function landClipTransformArtifact(
  options: LandClipTransformArtifactOptions
): Promise<boolean> {
  const { store, target, before, operation, designSession, artifactUrl, wholeClip, probe } = options;
  const isMounted = options.isMounted ?? (() => true);
  const stillSameDesign = options.isStillSameDesign ?? (() => true);
  const resultIsCurrent = () =>
    stillSameDesign() &&
    store.getState().designSession === designSession &&
    clipMediaOperationIsLatest(store, target, operation) &&
    clipMediaSourceMatches(before, clipAt(store, target));
  if (!resultIsCurrent()) return false;
  if (wholeClip) {
    const cur = store.getState();
    const updated = cur.updateClipSilent(target.outputIndex, target.trackId, target.clipId, {
      src: artifactUrl,
      fileId: undefined,
    });
    if (updated) cur.pushHistory();
    return updated;
  }
  // The transform output duration may differ slightly from the segment —
  // the clip is re-timed to the probed result (no ripple).
  const { durationMs } = await probe(artifactUrl);
  if (!isMounted() || !resultIsCurrent()) return false;
  const cur = store.getState();
  const curVo = cur.doc.outputs[target.outputIndex] as VideoOutput;
  const middle = curVo.tracks
    .find((t) => t.id === target.trackId)
    ?.clips.find((c) => c.id === target.clipId);
  if (!middle) return false;
  const endMs = middle.startMs + durationMs;
  if (endMs > curVo.durationMs) {
    cur.setVideoDuration(target.outputIndex, endMs);
  }
  const updated = cur.updateClipSilent(target.outputIndex, target.trackId, target.clipId, {
    src: artifactUrl,
    fileId: undefined,
    trimInMs: 0,
    endMs,
  });
  if (updated) cur.pushHistory();
  return updated;
}

interface RunClipTransformOptions {
  store: StoreApi;
  target: ClipTransformTarget;
  endpoint: string;
  body: Record<string, unknown>;
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  translate: (key: string, fallback: string, params?: Record<string, unknown>) => string;
  toaster: { show: (text: string, type?: 'success' | 'warning', href?: string, hrefLabel?: string) => void };
  /** Polling and toasts stop once the owning component unmounts. */
  isMounted?: () => boolean;
}

/**
 * POST a clip transform (upscale / remove background / video-to-video) and
 * swap the clip's src to the resulting artifact — synchronously when the API
 * returns a stored artifact path, otherwise by polling /media/jobs/:id.
 * Shared by the timeline clip context menu and the clip Inspector so both
 * entries run the exact same request/poll/land path. Failures toast
 * `error.message`; nothing throws to the caller.
 */
export async function runClipTransformRequest(options: RunClipTransformOptions): Promise<void> {
  const { store, target, endpoint, body, fetch, translate, toaster } = options;
  const isMounted = options.isMounted ?? (() => true);
  const state = store.getState();
  const clip = clipAt(store, target);
  if (!clip?.src) {
    toaster.show(translate('clip_has_no_source', 'Selected clip has no source'), 'warning');
    return;
  }
  // A transform is async (immediate artifact or polled job). Remember which
  // media/operation/design it started from so a slow, superseded result cannot
  // overwrite a newer transform or a user-selected source. Unlike the short
  // image replacement/background-removal paths, a transform can poll for many
  // minutes while the rest of the document stays editable, so this must not
  // require the history reference to be unchanged: any unrelated edit would
  // otherwise silently discard the finished (and paid-for) result.
  const before = clip;
  const operation = beginClipMediaOperation(store, target);
  const designSession = store.getState().designSession;
  const resultIsCurrent = () =>
    store.getState().designSession === designSession &&
    clipMediaOperationIsLatest(store, target, operation) &&
    clipMediaSourceMatches(before, clipAt(store, target));
  // A render can outlive a design switch. Capture the initiating design and
  // refuse to write the artifact into whatever design happens to be open when
  // it completes.
  const originDesignId = state.designId;
  const originDesignSession = state.designSession;
  const stillSameDesign = () => {
    const current = store.getState();
    if (current.designSession !== originDesignSession) return false;
    return originDesignId === null || current.designId === originDesignId;
  };
  // Tag the job with its owning design and original clip so a remount resumes
  // it into that clip instead of inserting a new one.
  const requestBody = state.designId
    ? {
        ...body,
        designId: state.designId,
        designTarget: {
          kind: 'clip',
          outputIndex: target.outputIndex,
          trackId: target.trackId,
          clipId: target.clipId,
          ...timelineTargetSourceFields(before),
        },
      }
    : body;
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody),
    });
    if (!res.ok) throw new Error(translate('transform_failed', 'Transform failed'));
    const { id } = await res.json();
    if (isArtifactPath(id)) {
      if (!resultIsCurrent() || !stillSameDesign()) return;
      const current = store.getState();
      if (current.updateClipSilent(target.outputIndex, target.trackId, target.clipId, {
        src: id,
        fileId: undefined,
      })) current.pushHistory();
    } else {
      let polls = 0;
      while (polls < JOB_MAX_POLLS) {
        if (!isMounted()) return; // owner unmounted — stop polling
        const jobRes = await fetch(`/media/jobs/${id}`);
        if (!jobRes.ok) throw new Error(translate('failed_to_check_transform_status', 'Failed to check transform status'));
        const job = await jobRes.json();
        if (job.status === 'completed') {
          if (!job.artifactUrl) throw new Error(translate('no_artifact', 'No artifact'));
          if (!resultIsCurrent() || !stillSameDesign()) return;
          const current = store.getState();
          if (current.updateClipSilent(target.outputIndex, target.trackId, target.clipId, {
            src: job.artifactUrl,
            fileId: undefined,
          })) current.pushHistory();
          break;
        }
        if (job.status === 'failed') {
          throw new Error(presentJobError(translate, job.error, 'transform_failed', 'Transform failed').message);
        }
        polls++;
        await new Promise((r) => setTimeout(r, JOB_POLL_INTERVAL_MS));
      }
    }
  } catch (e) {
    if (isMounted()) toaster.show((e as Error).message || translate('transform_failed', 'Transform failed'), 'warning');
  }
}
