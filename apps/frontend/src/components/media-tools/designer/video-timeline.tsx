'use client';

import React, { FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { VideoClip, VideoTrack, VideoOutput, DesignerElement, ClipTransition } from './designer.store';
import { MAX_TRACKS } from './designer.store';
import { VideoPreviewEngine } from './video-preview';
import { trySetPointerCapture } from './pointer-capture';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useModals, usePromptModal } from '@postmill-ai/frontend/components/layout/new-modal';
import { useMediaToolsStatus } from '@postmill-ai/frontend/components/layout/use-media-tools-status';
import { VoiceoverDialog } from './voiceover-dialog';
import { useMediaVoices } from './use-media-voices';
import { MediaVoiceSelect } from './media-voice-select';
import { VoiceoverRecordDialog } from './voiceover-record-dialog';
import { SegmentRegenerateDialog } from './segment-regenerate-dialog';
import {
  defaultSegmentWindow,
  findMiddleClipId,
  isWholeClipWindow,
  planSegmentSplits,
  segmentSourceTrim,
  type SegmentWindow,
} from './segment-regenerate';
import { Stepper } from './controls';
import { addMediaToTimeline, addImageClipToTimeline, addVoiceoverToTimeline, probeAudioDuration, probeVideoMetadata, pollMediaJobArtifact, findClipByJobId, JOB_MAX_POLLS, JOB_POLL_INTERVAL_MS, type JobPollOutcome } from './add-media-to-timeline';
import {
  planTimelineReattach,
  timelineTargetSourceFields,
  timelineTargetSourceMatches,
  type TimelineDesignTarget,
  type TimelineJobRow,
} from './timeline-job-reattach';
import { landClipTransformArtifact, runClipTransformRequest, VIDEO_BG_REMOVAL_MODELS } from './clip-transform';
import {
  beginClipMediaOperation,
  clipAt,
  clipMediaOperationIsLatest,
  clipMediaSourceMatches,
} from './clip-media';
import { postTextToSpeech } from './text-to-speech';
import { readErrorMessage } from './read-error-message';
import { clipEdgeUpdate, planTrackDrop, resolveClipPlacement } from './clip-geometry';
import { getSourceDurationMs } from './clip-source-duration';
import { isMarqueeClick, marqueeHitClips, normalizeMarquee, type MarqueeRect } from './timeline-marquee';
import { useBoundedMenuPlacement } from './use-bounded-menu-placement';
import { expandClipRefs } from './video-selection';
import {
  moveClipPreservingDuration,
  timelineCollisionToleranceMs,
  timelineIsNewTrackZone,
  timelineSnapThresholdMs,
  timelineTrackAtClientY,
  timelineHorizontalScrollDelta,
  timelineDragDeltaMs,
} from './timeline-geometry';
import { dragScrollDelta } from './panels/drag-auto-scroll';
import { directFetchForAbsoluteUrls, type WaveformFetch } from './waveform-fetch';
import { KeyframeLane } from './keyframe-lane';
import { timelineBeats } from './beat-sync';
import { isArtifactPath } from '@postmill-ai/frontend/components/launches/ai.video';
import { presentJobError } from '@postmill-ai/frontend/components/ai/provider-error';
import { FullscreenButton } from '@postmill-ai/frontend/components/media-tools/fullscreen-button';
import { MAX_VIDEO_DURATION_MS } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.limits';
import { aspectBucketForDimensions } from '@postmill-ai/nestjs-libraries/media/slide/slide-aspect';
import { closestAspectRatio } from '@postmill-ai/frontend/components/media-tools/replicate/aspect-ratio';
import { commitCaptionClips as commitCaptionOutput, freezeFrameAt } from './video-output-actions';
import { useMediaPicker } from '@postmill-ai/frontend/components/media-tools/use-media-picker';
import { useContentPackImport } from './use-content-pack-import';
import {
  GenerationProviderPicker,
  useGenerationProviderChoice,
} from '@postmill-ai/frontend/components/media-tools/designer/panels/generation-provider-picker';
import {
  CompactStudio,
  type CompactStudioResult,
} from '@postmill-ai/frontend/components/media-tools/studio-kit/compact-studio';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { AI_SETUP_HREF } from '@postmill-ai/frontend/components/layout/use-ai-active';
import {
  AI_BUDGET_EXCEEDED_FALLBACK,
  AI_BUDGET_EXCEEDED_KEY,
  isBudgetExceededResponse,
} from '@postmill-ai/frontend/components/media-tools/budget-error';
import { CharacterReferenceTray } from './character-reference-tray';
import type { CharacterReference } from './character-references';
import { genId } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.migrate';
import {
  captionClipDefaults,
  cuesToCaptionClips,
  mapTranscriptionToCaptionPhrases,
  parseSubtitles,
  serializeSrt,
  type TranscribedWord,
} from './captions';
import { TimelineTransportControls } from './timeline-transport-controls';
import { canSplitClipAt } from './timeline-split';
import { ClipTimingControls } from './panels/clip-timing-controls';
import { CLIP_TOP_PX, transitionPairs, transitionBadgeGeometry } from './timeline-transitions';
import { useUser } from '@postmill-ai/frontend/components/layout/user.context';
import { hasSupportedAnimation } from '@postmill-ai/nestjs-libraries/media/designer-doc/animation-clipboard';
import {
  copyAnimation as copyAnimationAction,
  pasteAnimation as pasteAnimationAction,
  showAnimationCopyResult,
  showAnimationPasteResult,
} from './animation-clipboard-actions';
import { ChevronDownIcon } from '@postmill-ai/frontend/components/ui/icons';
import { useTimelineWorkspacePreferences } from './use-timeline-workspace-preferences';
import {
  clampTimelineWorkspaceHeight,
  COLLAPSED_TIMELINE_TRACK_HEIGHT,
  MAX_TIMELINE_HEIGHT,
  MIN_TIMELINE_HEIGHT,
  TIMELINE_DENSITY_LAYOUT,
  timelineTrackHeights,
  timelineWorkspaceHeightBounds,
} from './timeline-workspace';
import {
  CLIP_ARRANGEMENT_MENU_COMMANDS,
  clipArrangementFailureText,
  clipArrangementRefsForTarget,
  clipArrangementSelectionFailure,
  runClipArrangement,
} from './clip-arrangement-actions';

interface VideoTimelineProps {
  store: ReturnType<typeof import('./designer.store').createDesignerStore>;
  sendTimelineAwareness?: (playheadMs: number, selectedClipId: string | null) => void;
}

const RULER_HEIGHT = 22;
const MS_PER_PIXEL_DEFAULT = 4;
const TRANSITION_MIN_MS = 100;
const TRANSITION_MAX_MS = 2000;
const TRANSITION_DEFAULT_MS = 500;

const TRACK_COLORS: Record<VideoTrack['type'], string> = {
  video: '#4F46E5',
  image: '#059669',
  text: '#D97706',
  shape: '#2B5CD3',
  raster: '#9333EA',
  caption: '#22C55E',
  audio: '#DC2626',
  sticker: '#9333EA',
};

const formatTime = (ms: number): string => {
  const totalSec = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  const millis = Math.floor((ms % 1000) / 10);
  return `${minutes}:${String(seconds).padStart(2, '0')}.${String(millis).padStart(2, '0')}`;
};

const audioContextSingleton =
  typeof window !== 'undefined'
    ? new (window.AudioContext || (window as any).webkitAudioContext)()
    : null;

// Decode each audio source ONCE into a fixed high-resolution peak array, keyed by
// src only (never by bar count). Trimming/zooming changes bar count continuously,
// so keying by count re-fetched + re-`decodeAudioData`'d the whole file on almost
// every mousemove. Bars are resampled from the cached peaks in memory instead.
const HIRES_BUCKETS = 2048;
// One 2048-bucket array per audio src — bounded LRU so a long-lived tab
// doesn't accumulate one per source ever decoded. Insertion order doubles as
// recency: hits re-insert, overflow evicts the oldest entry.
const PEAKS_CACHE_MAX = 50;
const peaksCache = new Map<string, number[]>();
const peaksInflight = new Map<string, Promise<number[]>>();

async function getPeaks(src: string, fetchFn: WaveformFetch): Promise<number[]> {
  const cached = peaksCache.get(src);
  if (cached) {
    peaksCache.delete(src);
    peaksCache.set(src, cached);
    return cached;
  }
  const inflight = peaksInflight.get(src);
  if (inflight) return inflight;

  const p = (async () => {
    const peaks = new Array(HIRES_BUCKETS).fill(0.1);
    try {
      const res = await fetchFn(src);
      if (!res.ok) throw new Error('fetch failed');
      const arrayBuffer = await res.arrayBuffer();
      const ctx = audioContextSingleton;
      if (!ctx) throw new Error('no audio context');
      const audioBuffer = await ctx.decodeAudioData(arrayBuffer);
      const channel = audioBuffer.getChannelData(0);
      const step = Math.max(1, Math.floor(channel.length / HIRES_BUCKETS));
      let max = 0;
      for (let i = 0; i < HIRES_BUCKETS; i++) {
        let peak = 0;
        const start = i * step;
        const end = Math.min(start + step, channel.length);
        for (let j = start; j < end; j++) {
          const v = Math.abs(channel[j]);
          if (v > peak) peak = v;
        }
        peaks[i] = peak;
        if (peak > max) max = peak;
      }
      if (max > 0) {
        for (let i = 0; i < HIRES_BUCKETS; i++) peaks[i] /= max;
      }
    } catch {
      peaks.fill(0.1);
    }
    peaksCache.set(src, peaks);
    if (peaksCache.size > PEAKS_CACHE_MAX) {
      const oldest = peaksCache.keys().next().value;
      if (oldest !== undefined) peaksCache.delete(oldest);
    }
    peaksInflight.delete(src);
    return peaks;
  })();

  peaksInflight.set(src, p);
  return p;
}

function resamplePeaks(peaks: number[], barCount: number): number[] {
  if (barCount <= 0) return [];
  const out = new Array(barCount).fill(0.1);
  const ratio = peaks.length / barCount;
  for (let i = 0; i < barCount; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.max(start + 1, Math.floor((i + 1) * ratio));
    let peak = 0;
    for (let j = start; j < end && j < peaks.length; j++) {
      if (peaks[j] > peak) peak = peaks[j];
    }
    out[i] = peak;
  }
  return out;
}

function useWaveform(
  src: string | undefined,
  barCount: number,
  fetchFn: WaveformFetch
): number[] | null {
  const [peaks, setPeaks] = useState<number[] | null>(null);
  useEffect(() => {
    if (!src) {
      return;
    }
    let cancelled = false;
    getPeaks(src, fetchFn).then((p) => {
      if (!cancelled) setPeaks(p);
    });
    return () => {
      cancelled = true;
    };
  }, [src, fetchFn]);
  // Resample the cached high-res peaks to the current bar count in memory — no
  // re-fetch, no re-decode. Guard against a missing src so stale peaks from a
  // previous clip are not rendered while the component is still mounted.
  return useMemo(() => (!src || !peaks ? null : resamplePeaks(peaks, barCount)), [src, peaks, barCount]);
}

const WaveformBars = React.memo(function WaveformBars({ src, width }: { src: string | undefined; width: number }) {
  const fetch = useFetch();
  const barCount = Math.max(6, Math.floor(width / 6));
  // Clip srcs are absolute URLs; useFetch would prefix the backend baseUrl onto
  // them (CSP-blocked, no waveform) — see waveform-fetch.ts.
  const waveformFetch = useMemo(() => directFetchForAbsoluteUrls(fetch), [fetch]);
  const bars = useWaveform(src, barCount, waveformFetch);
  if (!bars) {
    return (
      <>
        {Array.from({ length: barCount }).map((_, i) => (
          <div
            key={i}
            className="flex-1 bg-white/70 rounded-xs"
            style={{ height: `${20 + ((i * 7) % 80)}%` }}
          />
        ))}
      </>
    );
  }
  return (
    <>
      {bars.map((h, i) => (
        <div
          key={i}
          className="flex-1 bg-white/70 rounded-xs"
          style={{ height: `${Math.max(4, h * 100)}%` }}
        />
      ))}
    </>
  );
});

// Filmstrip thumbnails for video clips — a horizontal strip of frames captured
// from a hidden <video>, cached per src OUTSIDE React (same discipline as the
// peaks cache above), so ClipRow's memoization never re-captures and a re-render
// only reads the finished dataURL. `null` is the failure sentinel (CORS-tainted
// or unloadable source): cached too, so a bad source is never retried per mount.
const FILMSTRIP_THUMBS = 6;
const FILMSTRIP_HEIGHT = 24;
const FILMSTRIP_CACHE_MAX = 50;
const filmstripCache = new Map<string, string | null>();
const filmstripInflight = new Map<string, Promise<string | null>>();
let filmstripQueue: Promise<void> = Promise.resolve();

export async function captureFilmstrip(src: string): Promise<string | null> {
  if (filmstripCache.has(src)) {
    const hit = filmstripCache.get(src)!;
    filmstripCache.delete(src);
    filmstripCache.set(src, hit);
    return hit;
  }
  const inflight = filmstripInflight.get(src);
  if (inflight) return inflight;

  const run = async (): Promise<string | null> => {
    const video = document.createElement('video');
    try {
      video.crossOrigin = 'anonymous';
      video.muted = true;
      video.playsInline = true;
      video.preload = 'metadata';
      video.src = src;
      await new Promise<void>((resolve, reject) => {
        video.onloadedmetadata = () => resolve();
        video.onerror = () => reject(new Error('filmstrip: video load failed'));
        setTimeout(() => reject(new Error('filmstrip: load timeout')), 10000);
      });
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      const aspect = vw > 0 && vh > 0 ? vw / vh : 16 / 9;
      const thumbW = Math.max(8, Math.round(FILMSTRIP_HEIGHT * aspect));
      const canvas = document.createElement('canvas');
      canvas.width = thumbW * FILMSTRIP_THUMBS;
      canvas.height = FILMSTRIP_HEIGHT;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('filmstrip: no 2d context');
      const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
      for (let i = 0; i < FILMSTRIP_THUMBS; i++) {
        const t = duration > 0 ? Math.max(0, Math.min(duration - 0.05, (duration * (i + 0.5)) / FILMSTRIP_THUMBS)) : 0;
        if (t > 0) {
          video.currentTime = t;
          await new Promise<void>((resolve) => {
            video.onseeked = () => resolve();
            setTimeout(resolve, 2000);
          });
        }
        // Cover-crop each frame into its cell (same rule as fitMode 'cover').
        const scale = Math.max(thumbW / Math.max(1, vw), FILMSTRIP_HEIGHT / Math.max(1, vh));
        const sw = thumbW / scale;
        const sh = FILMSTRIP_HEIGHT / scale;
        ctx.drawImage(video, (vw - sw) / 2, (vh - sh) / 2, sw, sh, i * thumbW, 0, thumbW, FILMSTRIP_HEIGHT);
      }
      // toDataURL throws on a CORS-tainted canvas — the catch below records
      // the failure sentinel and the clip keeps its flat color bar.
      const url = canvas.toDataURL('image/jpeg', 0.6);
      filmstripCache.set(src, url);
      if (filmstripCache.size > FILMSTRIP_CACHE_MAX) {
        const oldest = filmstripCache.keys().next().value;
        if (oldest !== undefined) filmstripCache.delete(oldest);
      }
      return url;
    } catch {
      filmstripCache.set(src, null);
      return null;
    } finally {
      video.removeAttribute('src');
      video.load();
      filmstripInflight.delete(src);
    }
  };

  const p = filmstripQueue.then(run, run);
  filmstripQueue = p.then(() => undefined, () => undefined);
  filmstripInflight.set(src, p);
  return p;
}

const ClipFilmstrip = React.memo(function ClipFilmstrip({ src }: { src: string | undefined }) {
  const [strip, setStrip] = useState<string | null>(() => (src ? filmstripCache.get(src) ?? null : null));
  useEffect(() => {
    if (!src) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      captureFilmstrip(src).then((url) => {
        if (!cancelled && url) setStrip(url);
      });
    }, 50);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [src]);
  if (!src || !strip) return null;
  return (
    <div
      className="absolute inset-0 rounded-[4px] opacity-70 pointer-events-none"
      style={{
        backgroundImage: `url(${strip})`,
        backgroundRepeat: 'repeat-x',
        backgroundSize: 'auto 100%',
      }}
    />
  );
});

/** The source file's basename, for the clip label — undefined for data: URLs. */
const clipFileName = (src?: string): string | undefined => {
  if (!src || src.startsWith('data:') || src.startsWith('blob:')) return undefined;
  const tail = src.split('?')[0].split('/').pop() || '';
  if (!tail) return undefined;
  try {
    return decodeURIComponent(tail);
  } catch {
    return tail;
  }
};

// The playhead ticks per rAF during playback/scrubbing. Its subscribers are
// confined to these small components (and the canvas's video overlay); the
// timeline itself reads the playhead imperatively so a 60fps tick never
// reconciles the whole track tree.

/** Toolbar timecode readout — repaints per playhead tick, by design. */
const PlayheadTimecode: FC<{ store: VideoTimelineProps['store'] }> = ({ store }) => {
  const playheadMs = store((s) => s.playheadMs);
  return (
    <span className="text-[12px] text-textColor font-mono min-w-[70px] tabular-nums">
      {formatTime(playheadMs)}
    </span>
  );
};

/** The red playhead line over the tracks — repaints per playhead tick. */
const PlayheadIndicator: FC<{ store: VideoTimelineProps['store']; pixelsPerMs: number; labelWidth: number }> = ({
  store,
  pixelsPerMs,
  labelWidth,
}) => {
  const playheadMs = store((s) => s.playheadMs);
  return (
    <div
      className="absolute top-0 bottom-0 z-20 pointer-events-none"
      style={{ left: labelWidth + playheadMs * pixelsPerMs }}
    >
      <div className="w-0.5 h-full bg-red-500" />
      <div
        className="w-2.5 h-2.5 bg-red-500 rotate-45 -translate-x-1/2 -translate-y-1/2"
        style={{ marginTop: 0 }}
      />
    </div>
  );
};

interface ClipRowProps {
  trackId: string;
  trackType: VideoTrack['type'];
  clip: VideoClip;
  durationMs: number;
  pixelsPerMs: number;
  selected: boolean;
  primary: boolean;
  locked: boolean;
  compact: boolean;
  trackHeight: number;
  clipTop: number;
  translate: ReturnType<typeof useT>;
  dragMovedRef: { current: boolean };
  onSelectClip: (trackId: string, clipId: string) => void;
  onClipKeyDown: (e: React.KeyboardEvent, trackId: string, clip: VideoClip) => void;
  onSliderKeyUp: (e: React.KeyboardEvent) => void;
  onClipPointerDown: (
    e: React.PointerEvent<HTMLElement>,
    trackId: string,
    trackType: VideoTrack['type'],
    clip: VideoClip,
    edge: 'start' | 'end' | 'move'
  ) => void;
  onClipContextMenu: (e: React.MouseEvent, trackId: string, clipId: string) => void;
  onEdgeKeyDown: (
    e: React.KeyboardEvent,
    trackId: string,
    clip: VideoClip,
    edge: 'start' | 'end'
  ) => void;
}

const ClipRow = React.memo(function ClipRow({
  trackId,
  trackType,
  clip,
  durationMs,
  pixelsPerMs,
  selected,
  primary,
  locked,
  compact,
  trackHeight,
  clipTop,
  translate,
  dragMovedRef,
  onSelectClip,
  onClipKeyDown,
  onSliderKeyUp,
  onClipPointerDown,
  onClipContextMenu,
  onEdgeKeyDown,
}: ClipRowProps) {
  const left = clip.startMs * pixelsPerMs;
  const effectiveEnd = clip.endMs + (clip.freezeAtMs || 0);
  const width = Math.max(4, (effectiveEnd - clip.startMs) * pixelsPerMs);
  // The source filename identifies the clip in a dense timeline; narrow clips
  // fall back to the emoji + duration label.
  const fileName = clipFileName(clip.src);
  const showFileName =
    !!fileName && width >= 96 &&
    (trackType === 'video' || trackType === 'image' || trackType === 'audio');
  const clipHeight = Math.max(16, trackHeight - clipTop - 4);

  return (
    <div
      role="slider"
      aria-label={translate('clip', 'Clip')}
      aria-orientation="horizontal"
      aria-valuenow={Math.round(clip.startMs)}
      aria-valuemin={0}
      aria-valuemax={Math.round(durationMs - (clip.endMs - clip.startMs))}
      aria-valuetext={translate('clip_start_time', 'Start {{time}}', { time: formatTime(clip.startMs) })}
      tabIndex={0}
      className={`absolute rounded-[4px] group touch-none select-none ${
        locked ? 'cursor-not-allowed' : 'cursor-pointer'
      } ${
        // The primary (inspector target) keeps the white ring;
        // other selected clips get the accent ring.
        primary ? 'ring-2 ring-white/60 z-10' : selected ? 'ring-2 ring-designerAccent/80 z-10' : ''
      }`}
      style={{
        top: clipTop,
        left,
        width,
        height: clipHeight,
        backgroundColor: TRACK_COLORS[trackType],
        opacity: clip.opacity ?? 0.9,
      }}
      onClick={(e) => {
        e.stopPropagation();
        // The click that ends a real drag must not collapse the
        // multi-selection the drag just moved; shift was handled
        // at mousedown.
        if (dragMovedRef.current) {
          dragMovedRef.current = false;
          return;
        }
        if (e.shiftKey) return;
        onSelectClip(trackId, clip.id);
      }}
      onKeyDown={(e) => onClipKeyDown(e, trackId, clip)}
      onKeyUp={onSliderKeyUp}
      onPointerDown={(e) => onClipPointerDown(e, trackId, trackType, clip, 'move')}
      onContextMenu={(e) => onClipContextMenu(e, trackId, clip.id)}
    >
      {trackType === 'video' && <ClipFilmstrip src={clip.src} />}
      <div
        className="relative text-[9px] text-white/90 px-1.5 truncate select-none"
        style={{
          lineHeight: `${clipHeight}px`,
          ...(showFileName ? { textShadow: '0 1px 2px rgba(0,0,0,0.8)' } : {}),
        }}
      >
        {showFileName ? (
          fileName
        ) : (
          <>
            {trackType === 'video' && '\uD83C\uDFAC'}
            {trackType === 'image' && '\uD83D\uDDBC'}
            {trackType === 'text' && (clip.text?.substring(0, 10) || translate('clip_label_text_fallback', 'T'))}
            {trackType === 'caption' && (clip.text?.substring(0, 10) || translate('clip_label_caption_fallback', 'CC'))}
            {trackType === 'audio' && '\uD83D\uDD0A'}
          </>
        )}
        {clip.speed !== undefined && clip.speed !== 1 && ` ${clip.speed}x`}
        {clip.reverse && ' \u21A9'}
        {clip.freezeAtMs && clip.freezeAtMs > 0 && ' \u2744'}
        {' '}
        {formatTime(effectiveEnd - clip.startMs)}
      </div>
      {trackType === 'audio' && (
        <div className={`absolute inset-x-1 bottom-0.5 flex items-end gap-px opacity-60 ${compact ? 'h-1.5' : 'h-3'}`}>
          <WaveformBars src={clip.src} width={width} />
        </div>
      )}
      {/* Freeze indicator */}
      {clip.freezeAtMs && clip.freezeAtMs > 0 && (
        <div
          className="absolute top-0 bottom-0 border-l-2 border-dashed border-white/40"
          style={{ left: (clip.endMs - clip.startMs) * pixelsPerMs }}
        />
      )}
      {/* Keyframe dots */}
      {clip.keyframes && clip.keyframes.length > 0 && (
        <div className="absolute bottom-0.5 left-0 right-0 flex gap-0.5 px-1 justify-center">
          {clip.keyframes.map((kf, ki) => (
            <div
              key={ki}
              className="w-1.5 h-1.5 rounded-full bg-white/60"
              style={{
                left: `${kf.tMs / (effectiveEnd - clip.startMs) * 100}%`,
              }}
              title={translate('kf_time', 'KF: {{time}}', { time: formatTime(kf.tMs) })}
            />
          ))}
        </div>
      )}
      {/* Drag edges */}
      <div
        role="slider"
        aria-label={translate('trim_clip_start', 'Trim clip start')}
        aria-orientation="horizontal"
        aria-valuenow={Math.round(clip.startMs)}
        aria-valuemin={0}
        aria-valuemax={Math.round(clip.endMs - 100)}
        aria-valuetext={formatTime(clip.startMs)}
        tabIndex={0}
        className={`absolute left-0 top-0 bottom-0 w-2 mobile:w-4 cursor-ew-resize touch-none bg-black/20 rounded-l-[4px] ${selected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'}`}
        onPointerDown={(e) => onClipPointerDown(e, trackId, trackType, clip, 'start')}
        onKeyDown={(e) => onEdgeKeyDown(e, trackId, clip, 'start')}
        onKeyUp={onSliderKeyUp}
      />
      <div
        role="slider"
        aria-label={translate('trim_clip_end', 'Trim clip end')}
        aria-orientation="horizontal"
        aria-valuenow={Math.round(clip.endMs)}
        aria-valuemin={Math.round(clip.startMs + 100)}
        aria-valuemax={Math.round(durationMs)}
        aria-valuetext={formatTime(clip.endMs)}
        tabIndex={0}
        className={`absolute right-0 top-0 bottom-0 w-2 mobile:w-4 cursor-ew-resize touch-none bg-black/20 rounded-r-[4px] ${selected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'}`}
        onPointerDown={(e) => onClipPointerDown(e, trackId, trackType, clip, 'end')}
        onKeyDown={(e) => onEdgeKeyDown(e, trackId, clip, 'end')}
        onKeyUp={onSliderKeyUp}
      />
    </div>
  );
});

interface TrackRowProps {
  track: VideoTrack;
  /** Disambiguated header label (custom name, or numbered among same-type tracks). */
  label: string;
  collapsed: boolean;
  compact: boolean;
  trackHeight: number;
  trackGap: number;
  clipTop: number;
  labelWidth: number;
  onToggleCollapsed: (trackId: string) => void;
  pairs: { from: VideoClip; to: VideoClip }[];
  durationMs: number;
  totalPixels: number;
  pixelsPerMs: number;
  dragOver: boolean;
  isSelected: (trackId: string, clipId: string) => boolean;
  isPrimary: (trackId: string, clipId: string) => boolean;
  transitionLabel: (type: string) => string;
  translate: ReturnType<typeof useT>;
  dragMovedRef: { current: boolean };
  onSelectClip: (trackId: string, clipId: string) => void;
  onClipKeyDown: (e: React.KeyboardEvent, trackId: string, clip: VideoClip) => void;
  onSliderKeyUp: (e: React.KeyboardEvent) => void;
  onClipPointerDown: ClipRowProps['onClipPointerDown'];
  onClipContextMenu: (e: React.MouseEvent, trackId: string, clipId: string) => void;
  onEdgeKeyDown: ClipRowProps['onEdgeKeyDown'];
  onToggleLock: (trackId: string) => void;
  onToggleHidden: (trackId: string) => void;
  setTrackSettings: React.Dispatch<
    React.SetStateAction<{ trackId: string; x: number; y: number } | null>
  >;
  setTransitionPopover: React.Dispatch<
    React.SetStateAction<{
      trackId: string;
      fromClipId: string;
      toClipId: string;
      x: number;
      y: number;
    } | null>
  >;
}

export const TrackRow = React.memo(function TrackRow({
  track,
  label,
  collapsed,
  compact,
  trackHeight,
  trackGap,
  clipTop,
  labelWidth,
  onToggleCollapsed,
  pairs,
  durationMs,
  totalPixels,
  pixelsPerMs,
  dragOver,
  isSelected,
  isPrimary,
  transitionLabel,
  translate,
  dragMovedRef,
  onSelectClip,
  onClipKeyDown,
  onSliderKeyUp,
  onClipPointerDown,
  onClipContextMenu,
  onEdgeKeyDown,
  onToggleLock,
  onToggleHidden,
  setTrackSettings,
  setTransitionPopover,
}: TrackRowProps) {
  return (
    <div
      data-track-id={track.id}
      data-collapsed={collapsed ? 'true' : 'false'}
      className={`flex items-stretch border-b border-studioBorder/20 transition-colors ${
        dragOver ? 'bg-designerAccent/10' : ''
      }`}
      style={{ height: (collapsed ? COLLAPSED_TIMELINE_TRACK_HEIGHT : trackHeight) + trackGap }}
    >
      {/* Track label */}
      <div
        className="flex flex-col items-end justify-center px-1.5 text-[10px] font-medium uppercase tracking-wider shrink-0 border-r border-studioBorder/30 gap-0.5"
        style={{ width: labelWidth }}
      >
        <div className="flex min-w-0 w-full items-center gap-0.5">
          <button
            type="button"
            className="w-4 h-4 shrink-0 flex items-center justify-center text-textColor/60 hover:text-textColor"
            title={collapsed ? translate('expand_track', 'Expand track') : translate('collapse_track', 'Collapse track')}
            aria-label={collapsed
              ? translate('expand_track_for', 'Expand track: {{name}}', { name: label })
              : translate('collapse_track_for', 'Collapse track: {{name}}', { name: label })}
            aria-expanded={!collapsed}
            onClick={() => onToggleCollapsed(track.id)}
          >
            <ChevronDownIcon size={12} className={collapsed ? '-rotate-90' : ''} />
          </button>
          <span
            style={{ color: TRACK_COLORS[track.type] }}
            className={`min-w-0 flex-1 truncate text-right ${track.name ? 'normal-case' : ''}`}
            title={label}
          >
            {label}
            {track.type === 'audio' && track.muted ? ' \uD83D\uDD07' : ''}
          </span>
        </div>
        <div className={`flex items-center gap-1 ${collapsed ? 'h-3 leading-none' : ''}`}>
          <button
            className={`text-[11px] ${track.locked ? 'text-designerAccent' : 'text-textColor/40 hover:text-textColor'}`}
            title={track.locked ? translate('unlock_track', 'Unlock track') : translate('lock_track', 'Lock track')}
            aria-label={track.locked ? translate('unlock_track', 'Unlock track') : translate('lock_track', 'Lock track')}
            aria-pressed={!!track.locked}
            onClick={() => onToggleLock(track.id)}
          >
            {track.locked ? '🔒' : '🔓'}
          </button>
          <button
            className={`text-[11px] ${track.hidden ? 'text-designerAccent' : 'text-textColor/40 hover:text-textColor'}`}
            title={track.hidden ? translate('show_track', 'Show track') : translate('hide_track', 'Hide track')}
            aria-label={track.hidden ? translate('show_track', 'Show track') : translate('hide_track', 'Hide track')}
            aria-pressed={!!track.hidden}
            onClick={() => onToggleHidden(track.id)}
          >
            👁
          </button>
          <button
            className="text-[11px] text-textColor/40 hover:text-textColor"
            title={translate('track_settings', 'Track settings')}
            aria-label={translate('track_settings_for', 'Track settings: {{name}}', { name: label })}
            aria-haspopup="menu"
            onClick={(e) => {
              const rect = (e.target as HTMLElement).getBoundingClientRect();
              setTrackSettings({ trackId: track.id, x: rect.left + rect.width / 2, y: rect.top });
            }}
          >
            ⋮
          </button>
        </div>
      </div>

      {/* Track content area */}
      <div
        className={`relative flex-1 ${track.hidden ? 'opacity-40' : ''}`}
        style={{ width: totalPixels + 40 }}
      >
        {!collapsed && track.clips.map((clip) => (
          <ClipRow
            key={clip.id}
            trackId={track.id}
            trackType={track.type}
            clip={clip}
            durationMs={durationMs}
            pixelsPerMs={pixelsPerMs}
            selected={isSelected(track.id, clip.id)}
            primary={isPrimary(track.id, clip.id)}
            locked={!!track.locked}
            compact={compact}
            trackHeight={trackHeight}
            clipTop={clipTop}
            translate={translate}
            dragMovedRef={dragMovedRef}
            onSelectClip={onSelectClip}
            onClipKeyDown={onClipKeyDown}
            onSliderKeyUp={onSliderKeyUp}
            onClipPointerDown={onClipPointerDown}
            onClipContextMenu={onClipContextMenu}
            onEdgeKeyDown={onEdgeKeyDown}
          />
        ))}

        {/* Transition handles for sequential clips, including across gaps */}
        {!collapsed && pairs.map(({ from, to }) => {
          const handleX = from.endMs * pixelsPerMs;
          const tType = from.transitionOut?.type || to.transitionIn?.type || 'cut';
          const isTransitioning = tType !== 'cut';
          return (
            <div
              key={`trans-${from.id}-${to.id}`}
              className="absolute z-20 pointer-events-none"
              style={transitionBadgeGeometry(handleX)}
            >
              <button
                type="button"
                data-transition-type={tType}
                aria-haspopup="dialog"
                className={`w-full h-full pointer-events-auto flex items-center justify-center rounded-xs border ${
                  isTransitioning
                    ? 'border-designerAccent/70 bg-designerAccent/50 text-white hover:bg-designerAccent/70'
                    : 'border-studioBorder/70 bg-studioBg/80 text-textColor/70 hover:border-designerAccent/60 hover:text-textColor'
                }`}
                onClick={(e) => {
                  e.stopPropagation();
                  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                  setTransitionPopover({
                    trackId: track.id,
                    fromClipId: from.id,
                    toClipId: to.id,
                    x: rect.left + rect.width / 2,
                    y: rect.top,
                  });
                }}
                title={translate('designer_edit_transition_hint', 'Edit {{label}} transition', { label: transitionLabel(tType) })}
                aria-label={translate('transition_hint', '{{label}} transition', { label: transitionLabel(tType) })}
              >
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                  <path d="M4.5 3 1.5 6l3 3M7.5 3l3 3-3 3M2 6h8" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
});

interface AiVideoDialogProps {
  fetch: ReturnType<typeof useFetch>;
  toaster: ReturnType<typeof useToaster>;
  selectedImageSrc?: string;
  designId?: string | null;
  onResult: (
    type: 'video' | 'audio',
    idOrUrl: string | false,
    fileId?: string,
    details?: Pick<CompactStudioResult, 'fileType' | 'metadata'>
  ) => Promise<number | false>;
  onGenerateVoiceover?: (text: string, voiceId: string, instructions?: string, provider?: string, startMs?: number) => Promise<void>;
  outputWidth?: number;
  outputHeight?: number;
  initialCharacterReferences?: CharacterReference[];
  onCharacterReferencesChange?: (references: CharacterReference[]) => void;
}

export const AiVideoDialog: FC<AiVideoDialogProps> = ({ fetch, toaster, selectedImageSrc, designId, onResult, onGenerateVoiceover, outputWidth, outputHeight, initialCharacterReferences = [], onCharacterReferencesChange }) => {
  const t = useT();
  const modals = useModals();
  const [prompt, setPrompt] = useState('');
  const [characterReferences, setCharacterReferences] = useState(initialCharacterReferences);
  const updateCharacterReferences = useCallback((references: CharacterReference[]) => {
    setCharacterReferences(references);
    onCharacterReferencesChange?.(references);
  }, [onCharacterReferencesChange]);
  const [useImage, setUseImage] = useState(false);
  const [loading, setLoading] = useState(false);
  const [provider, setProvider] = useGenerationProviderChoice('video');
  const [includeVoiceover, setIncludeVoiceover] = useState(false);
  const [script, setScript] = useState('');
  const [voiceProvider, setVoiceProvider] = useGenerationProviderChoice('video-voiceover');
  const [voiceId, setVoiceId] = useState('');
  const [instructions, setInstructions] = useState('');
  const { data: voices, isLoading: voicesLoading, error: voicesError } = useMediaVoices(
    voiceProvider || undefined,
    includeVoiceover
  );
  const canvasAspect = useMemo(
    () => closestAspectRatio(outputWidth, outputHeight),
    [outputWidth, outputHeight]
  );
  const voiceoverReady = !includeVoiceover || !!(onGenerateVoiceover && script.trim() && voiceId);

  const addVoiceover = useCallback(async (startMs: number) => {
    if (!includeVoiceover || !onGenerateVoiceover) return;
    await onGenerateVoiceover(
      script.trim(),
      voiceId,
      instructions.trim() || undefined,
      voiceProvider || undefined,
      startMs
    );
  }, [includeVoiceover, onGenerateVoiceover, script, voiceId, instructions, voiceProvider]);

  const generate = useCallback(async () => {
    if (!prompt.trim() || !voiceoverReady) {
      toaster.show(
        prompt.trim()
          ? t('designer_faceless_voiceover_incomplete', 'Add a narration script and choose a voice')
          : t('please_enter_a_prompt', 'Please enter a prompt'),
        'warning'
      );
      return;
    }
    setLoading(true);
    modals.closeAll();
    try {
      const res = await fetch('/media/generate-video', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt,
          imageUrl: useImage ? selectedImageSrc : undefined,
          ...(designId ? { designId } : {}),
        }),
      });
      if (!res.ok) {
        if (await isBudgetExceededResponse(res)) {
          toaster.show(
            t(AI_BUDGET_EXCEEDED_KEY, AI_BUDGET_EXCEEDED_FALLBACK),
            'warning',
            AI_SETUP_HREF,
            t('provider_error_open_settings', 'Open settings')
          );
          return;
        }
        throw new Error(await readErrorMessage(res, t('video_generation_failed', 'Video generation failed')));
      }
      const data = await res.json();
      const visualStart = await onResult('video', data === false ? false : data.id);
      if (visualStart !== false) await addVoiceover(visualStart);
    } catch (e) {
      toaster.show((e as Error).message || t('video_generation_failed', 'Video generation failed'), 'warning');
    } finally {
      setLoading(false);
    }
  }, [fetch, prompt, voiceoverReady, useImage, selectedImageSrc, designId, onResult, addVoiceover, toaster, modals, t]);

  const handleStudioGenerated = useCallback(
    async (result: CompactStudioResult) => {
      modals.closeAll();
      const visualStart = await onResult('video', result.artifactUrl, result.fileId || undefined, result);
      if (visualStart !== false) await addVoiceover(visualStart);
    },
    [modals, onResult, addVoiceover]
  );

  return (
    <div className="flex flex-col gap-3 min-w-[280px]">
      <textarea
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
        placeholder={t('describe_the_video_you_want_to_generate', 'Describe the video you want to generate...')}
        className="w-full bg-newBgColor border border-studioBorder rounded-sm p-2 text-[12px] text-textColor placeholder:text-textColor/40 outline-hidden min-h-[80px]"
      />
      <p className="text-[10px] text-newTableText">
        {t(
          'designer_video_text_baked_hint',
          "Text rendered inside a generated video is baked into the video — it can't be edited as text afterwards."
        )}
      </p>
      <GenerationProviderPicker
        operation="video"
        dialogKey="video"
        value={provider}
        onChange={setProvider}
      />
      <CharacterReferenceTray value={characterReferences} onChange={updateCharacterReferences} />
      <label className="flex items-center gap-2 text-[11px] text-textColor cursor-pointer">
        <input
          type="checkbox"
          checked={includeVoiceover}
          onChange={(e) => {
            setIncludeVoiceover(e.target.checked);
            setVoiceId('');
          }}
          className="accent-designerAccent w-3 h-3"
        />
        {t('designer_faceless_include_voiceover', 'Include voiceover (faceless video)')}
      </label>
      {includeVoiceover && (
        <div className="flex flex-col gap-2 rounded-sm border border-studioBorder p-2">
          <textarea
            aria-label={t('designer_faceless_narration_label', 'Narration script')}
            value={script}
            onChange={(e) => setScript(e.target.value)}
            placeholder={t('designer_faceless_narration_placeholder', 'Narration script…')}
            className="w-full bg-newBgColor border border-studioBorder rounded-sm p-2 text-[12px] text-textColor placeholder:text-textColor/40 outline-hidden min-h-[60px]"
          />
          <GenerationProviderPicker
            operation="tts"
            dialogKey="video-voiceover"
            value={voiceProvider}
            onChange={(next) => {
              setVoiceProvider(next);
              setVoiceId('');
            }}
            requireCompact={false}
            label={t('designer_faceless_voice_provider', 'Voice provider:')}
          />
          {voicesLoading && <span className="text-[11px] text-newTextColor/60">{t('designer_loading_voices', 'Loading voices…')}</span>}
          {voicesError && <span className="text-[11px] text-dangerText">{t('designer_voiceover_load_error', 'Could not load voices. Make sure a TTS-capable provider is configured.')}</span>}
          {!voicesLoading && !voicesError && (
            <MediaVoiceSelect
              ariaLabel={t('designer_voice_label', 'Voice')}
              voices={voices || []}
              value={voiceId}
              onChange={setVoiceId}
              className="w-full px-2 py-1 rounded-lg border border-studioBorder bg-newBgColorInner text-textColor text-xs outline-hidden focus:border-designerAccent"
            />
          )}
          <input
            aria-label={t('designer_voiceover_tone_label', 'Tone / style (optional)')}
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
            placeholder={t('designer_voiceover_tone_placeholder', 'e.g. warm and conversational, energetic…')}
            className="w-full px-2 py-1 rounded-lg border border-studioBorder bg-newBgColorInner text-textColor text-xs outline-hidden focus:border-designerAccent"
          />
        </div>
      )}
      {provider ? (
        <CompactStudio
          key={provider}
          provider={provider}
          operation="video"
          prompt={prompt}
          aspectRatio={canvasAspect}
          characterReferences={characterReferences}
          onGenerated={handleStudioGenerated}
          submitDisabled={!voiceoverReady}
        />
      ) : (
        <>
          {characterReferences.length > 0 && (
            <p className="text-[10px] text-newTextColor/60" role="note">
              {t(
                'designer_character_references_default_not_used',
                'The default provider does not use saved character references. Choose MiniMax Subject Reference, Replicate Veo 3.1, or ElevenLabs Veo 3.1 to use them.'
              )}
            </p>
          )}
          {selectedImageSrc && (
            <label className="flex items-center gap-2 text-[11px] text-textColor cursor-pointer">
              <input
                type="checkbox"
                checked={useImage}
                onChange={(e) => setUseImage(e.target.checked)}
                className="accent-designerAccent w-3 h-3"
              />
              {t('use_selected_image', 'Use selected image')}
            </label>
          )}
          <button
            onClick={generate}
            disabled={loading || !prompt.trim() || !voiceoverReady}
            className="px-3 py-1.5 rounded-sm text-[12px] border border-studioBorder text-textColor hover:bg-studioBorder/30 disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {loading ? t('generating', 'Generating...') : t('generate', 'Generate')}
          </button>
        </>
      )}
    </div>
  );
};

interface MusicDialogProps {
  fetch: ReturnType<typeof useFetch>;
  toaster: ReturnType<typeof useToaster>;
  designId?: string | null;
  onResult: (
    type: 'video' | 'audio',
    idOrUrl: string | false,
    fileId?: string,
    details?: Pick<CompactStudioResult, 'fileType' | 'metadata'>
  ) => Promise<number | false>;
}

export const MusicDialog: FC<MusicDialogProps> = ({ fetch, toaster, designId, onResult }) => {
  const t = useT();
  const modals = useModals();
  const [prompt, setPrompt] = useState('');
  const [loading, setLoading] = useState(false);
  // '' = org default provider (legacy path); an explicit provider embeds its
  // compact studio, which owns generation inside the modal.
  const [provider, setProvider] = useGenerationProviderChoice('audio');

  const generate = useCallback(async () => {
    if (!prompt.trim()) {
      toaster.show(t('please_enter_a_prompt', 'Please enter a prompt'), 'warning');
      return;
    }
    setLoading(true);
    modals.closeAll();
    try {
      const res = await fetch('/media/generate-music', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt, ...(designId ? { designId } : {}) }),
      });
      if (!res.ok) {
        if (await isBudgetExceededResponse(res)) {
          toaster.show(
            t(AI_BUDGET_EXCEEDED_KEY, AI_BUDGET_EXCEEDED_FALLBACK),
            'warning',
            AI_SETUP_HREF,
            t('provider_error_open_settings', 'Open settings')
          );
          return;
        }
        throw new Error(await readErrorMessage(res, t('music_generation_failed', 'Music generation failed')));
      }
      const data = await res.json();
      await onResult('audio', data === false ? false : data.id);
    } catch (e) {
      toaster.show((e as Error).message || t('music_generation_failed', 'Music generation failed'), 'warning');
    } finally {
      setLoading(false);
    }
  }, [fetch, prompt, designId, onResult, toaster, modals, t]);

  const handleStudioGenerated = useCallback(
    async (result: CompactStudioResult) => {
      // Already-complete artifact — land it like a finished landOrPoll (the
      // artifactUrl takes the no-poll path there).
      modals.closeAll();
      await onResult('audio', result.artifactUrl, result.fileId || undefined, result);
    },
    [modals, onResult]
  );

  return (
    <div className="flex flex-col gap-3 min-w-[280px]">
      <textarea
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
        placeholder={t('describe_the_music_you_want_to_generate', 'Describe the music you want to generate...')}
        className="w-full bg-newBgColor border border-studioBorder rounded-sm p-2 text-[12px] text-textColor placeholder:text-textColor/40 outline-hidden min-h-[80px]"
      />
      <GenerationProviderPicker
        operation="audio"
        dialogKey="audio"
        value={provider}
        onChange={setProvider}
      />
      {provider ? (
        // key: remount on provider switch so the previous provider's field
        // values (model!) can't leak into the new provider's submit.
        <CompactStudio
          key={provider}
          provider={provider}
          operation="audio"
          prompt={prompt}
          onGenerated={handleStudioGenerated}
        />
      ) : (
        <button
          onClick={generate}
          disabled={loading || !prompt.trim()}
          className="px-3 py-1.5 rounded-sm text-[12px] border border-studioBorder text-textColor hover:bg-studioBorder/30 disabled:opacity-40 disabled:cursor-not-allowed"
        >
          {loading ? t('generating', 'Generating...') : t('generate', 'Generate')}
        </button>
      )}
    </div>
  );
};

interface AvatarDialogProps {
  fetch: ReturnType<typeof useFetch>;
  toaster: ReturnType<typeof useToaster>;
  selectedImageSrc?: string;
  designId?: string | null;
  onResult: (
    type: 'video' | 'audio',
    idOrUrl: string | false,
    fileId?: string,
    details?: Pick<CompactStudioResult, 'fileType' | 'metadata'>
  ) => Promise<number | false>;
}

export const AvatarDialog: FC<AvatarDialogProps> = ({ fetch, toaster, selectedImageSrc, designId, onResult }) => {
  const t = useT();
  const modals = useModals();
  const importContentPack = useContentPackImport();
  const [script, setScript] = useState('');
  const [imageUrl, setImageUrl] = useState<string | undefined>(undefined);
  const portraitPicker = useMediaPicker({
    title: t('pick_portrait', 'Pick portrait'),
    kinds: ['image'],
    onSelect: async (item) => {
      let resolved = item;
      try {
        // The avatar provider must receive the licensed file, never the
        // content-pack comp URL the search returned.
        resolved = await importContentPack(item);
      } catch (error) {
        toaster.show(
          (error as Error).message || t('import_failed', 'Import failed'),
          'warning'
        );
        return false;
      }
      setImageUrl(resolved.url);
      return resolved.fileId ? [resolved.fileId] : true;
    },
  });
  const [loading, setLoading] = useState(false);
  // '' = org default avatar provider (legacy path); an explicit provider embeds
  // its compact avatar studio, which owns generation inside the modal.
  const [provider, setProvider] = useGenerationProviderChoice('avatar');

  const generate = useCallback(async () => {
    if (!script.trim()) {
      toaster.show(t('please_enter_a_script', 'Please enter a script'), 'warning');
      return;
    }
    setLoading(true);
    modals.closeAll();
    try {
      const res = await fetch('/media/generate-avatar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ script, imageUrl, ...(designId ? { designId } : {}) }),
      });
      if (!res.ok) {
        if (await isBudgetExceededResponse(res)) {
          toaster.show(
            t(AI_BUDGET_EXCEEDED_KEY, AI_BUDGET_EXCEEDED_FALLBACK),
            'warning',
            AI_SETUP_HREF,
            t('provider_error_open_settings', 'Open settings')
          );
          return;
        }
        throw new Error(await readErrorMessage(res, t('avatar_generation_failed', 'Avatar generation failed')));
      }
      const data = await res.json();
      await onResult('video', data === false ? false : data.id);
    } catch (e) {
      toaster.show((e as Error).message || t('avatar_generation_failed', 'Avatar generation failed'), 'warning');
    } finally {
      setLoading(false);
    }
  }, [fetch, script, imageUrl, designId, onResult, toaster, modals, t]);

  const handleStudioGenerated = useCallback(
    async (result: CompactStudioResult) => {
      // Already-complete artifact — land it like a finished landOrPoll (the
      // artifactUrl takes the no-poll path there).
      modals.closeAll();
      await onResult('video', result.artifactUrl, result.fileId || undefined, result);
    },
    [modals, onResult]
  );

  return (
    <div className="flex flex-col gap-3 min-w-[280px]">
      <textarea
        value={script}
        onChange={(e) => setScript(e.target.value)}
        placeholder={t('enter_the_script_for_the_avatar', 'Enter the script for the avatar...')}
        className="w-full bg-newBgColor border border-studioBorder rounded-sm p-2 text-[12px] text-textColor placeholder:text-textColor/40 outline-hidden min-h-[80px]"
      />
      <GenerationProviderPicker
        operation="avatar"
        dialogKey="avatar"
        value={provider}
        onChange={setProvider}
      />
      {provider ? (
        // Avatar studios are descriptor `video` tabs (script + portrait model);
        // the dialog's script textarea drives the studio's prompt field.
        // key: remount on provider switch so the previous provider's field
        // values (model!) can't leak into the new provider's submit.
        <CompactStudio
          key={provider}
          provider={provider}
          operation="video"
          prompt={script}
          onGenerated={handleStudioGenerated}
        />
      ) : (
        <>
          <div className="flex flex-wrap gap-2">
            <button
              onClick={portraitPicker.open}
              className="px-2 py-1 rounded-sm text-[11px] border border-studioBorder text-textColor hover:bg-studioBorder/30"
            >
              {t('pick_portrait', 'Pick portrait')}
            </button>
            {selectedImageSrc && (
              <button
                onClick={() => setImageUrl(selectedImageSrc)}
                className="px-2 py-1 rounded-sm text-[11px] border border-studioBorder text-textColor hover:bg-studioBorder/30"
              >
                {t('use_selected_image', 'Use selected image')}
              </button>
            )}
          </div>
          {imageUrl && (
            <div className="text-[10px] text-textColor/60 truncate">{t('portrait_name', 'Portrait: {{name}}', { name: imageUrl.split('/').pop() })}</div>
          )}
          <button
            onClick={generate}
            disabled={loading || !script.trim()}
            className="px-3 py-1.5 rounded-sm text-[12px] border border-studioBorder text-textColor hover:bg-studioBorder/30 disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {loading ? t('generating', 'Generating...') : t('generate', 'Generate')}
          </button>
        </>
      )}
      {portraitPicker.element}
    </div>
  );
};

interface SlideshowDialogProps {
  fetch: ReturnType<typeof useFetch>;
  toaster: ReturnType<typeof useToaster>;
  onResult: (
    type: 'video' | 'audio',
    idOrUrl: string | false,
    fileId?: string,
    details?: Pick<CompactStudioResult, 'fileType' | 'metadata'>
  ) => Promise<number | false>;
  // Current video output's canvas — drives the generated frames' aspect and
  // the server-side per-slide normalization. Absent = legacy server behavior.
  designId?: string | null;
  outputWidth?: number;
  outputHeight?: number;
}

export const SlideshowDialog: FC<SlideshowDialogProps> = ({ fetch, toaster, designId, onResult, outputWidth, outputHeight }) => {
  const t = useT();
  const modals = useModals();
  const importContentPack = useContentPackImport();
  const [prompt, setPrompt] = useState('');
  const [imageUrls, setImageUrls] = useState<string[]>([]);
  // 'cover' default: filling the canvas (cropping overflow) is what social
  // outputs almost always want; 'contain' letterboxes on black.
  const [fitMode, setFitMode] = useState<'contain' | 'cover'>('cover');
  const imagesPicker = useMediaPicker({
    title: t('add_images', 'Add images'),
    kinds: ['image'],
    multiple: true,
    onConfirm: async (items) => {
      let resolved = items;
      try {
        // Content-pack picks arrive as previews; mint every licensed file so
        // the generation provider never receives (or stores) a comp URL.
        resolved = await Promise.all(items.map((item) => importContentPack(item)));
      } catch (error) {
        toaster.show(
          (error as Error).message || t('import_failed', 'Import failed'),
          'warning'
        );
        return false;
      }
      setImageUrls((prev) => [...prev, ...resolved.map((i) => i.url)]);
      return resolved
        .map((i) => i.fileId)
        .filter((id): id is string => !!id);
    },
  });
  const [loading, setLoading] = useState(false);
  const hasCanvas = !!(outputWidth && outputHeight);

  const generate = useCallback(async () => {
    if (!prompt.trim() && imageUrls.length === 0) {
      toaster.show(t('please_enter_a_prompt', 'Please enter a prompt'), 'warning');
      return;
    }
    setLoading(true);
    modals.closeAll();
    try {
      const res = await fetch('/media/generate-slide', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt,
          imageUrls: imageUrls.length ? imageUrls : undefined,
          ...(designId ? { designId } : {}),
          fitMode,
          ...(hasCanvas
            ? {
                aspect: aspectBucketForDimensions(outputWidth!, outputHeight!),
                width: outputWidth,
                height: outputHeight,
              }
            : {}),
        }),
      });
      if (!res.ok) {
        if (await isBudgetExceededResponse(res)) {
          toaster.show(
            t(AI_BUDGET_EXCEEDED_KEY, AI_BUDGET_EXCEEDED_FALLBACK),
            'warning',
            AI_SETUP_HREF,
            t('provider_error_open_settings', 'Open settings')
          );
          return;
        }
        throw new Error(await readErrorMessage(res, t('slideshow_generation_failed', 'Slideshow generation failed')));
      }
      const data = await res.json();
      await onResult('video', data === false ? false : data.id);
    } catch (e) {
      toaster.show((e as Error).message || t('slideshow_generation_failed', 'Slideshow generation failed'), 'warning');
    } finally {
      setLoading(false);
    }
  }, [fetch, prompt, imageUrls, designId, fitMode, hasCanvas, outputWidth, outputHeight, onResult, toaster, modals, t]);

  return (
    <div className="flex flex-col gap-3 min-w-[280px]">
      <input
        type="text"
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
        placeholder={t('describe_the_slideshow', 'Describe the slideshow...')}
        className="w-full bg-newBgColor border border-studioBorder rounded-sm p-2 text-[12px] text-textColor placeholder:text-textColor/40 outline-hidden"
      />
      <button
        onClick={imagesPicker.open}
        className="px-2 py-1 rounded-sm text-[11px] border border-studioBorder text-textColor hover:bg-studioBorder/30 self-start"
      >
        {t('add_images', 'Add images')}
      </button>
      {imageUrls.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {imageUrls.map((url, i) => (
            <div key={`${url}-${i}`} className="flex items-center gap-1 px-1.5 py-0.5 rounded-sm bg-newBgColorInner border border-studioBorder text-[10px] text-textColor">
              <span className="truncate max-w-[120px]">{url.split('/').pop()}</span>
              <button
                onClick={() => setImageUrls((prev) => prev.filter((_, idx) => idx !== i))}
                className="text-textColor/60 hover:text-textColor"
                aria-label={t('remove_image', 'Remove image')}
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      )}
      {hasCanvas && (
        <div className="flex items-center gap-2">
          <span className="text-[11px] text-textColor/70">{t('image_fit', 'Image fit')}</span>
          <div className="flex gap-1">
            {(['cover', 'contain'] as const).map((mode) => (
              <button
                key={mode}
                onClick={() => setFitMode(mode)}
                className={`px-2 py-1 rounded-sm text-[11px] border border-studioBorder text-textColor hover:bg-studioBorder/30 ${fitMode === mode ? 'bg-studioBorder/40' : ''}`}
              >
                {mode === 'cover'
                  ? t('fit_fill_crop', 'Fill (crop)')
                  : t('fit_letterbox', 'Fit (letterbox)')}
              </button>
            ))}
          </div>
        </div>
      )}
      <button
        onClick={generate}
        // Images alone are enough — the backend substitutes a default topic
        // when no prompt is given but reference images were supplied.
        disabled={loading || (!prompt.trim() && imageUrls.length === 0)}
        title={
          !prompt.trim() && imageUrls.length === 0
            ? t('slideshow_needs_prompt_or_images', 'Describe the slideshow or add images first')
            : undefined
        }
        className="px-3 py-1.5 rounded-sm text-[12px] border border-studioBorder text-textColor hover:bg-studioBorder/30 disabled:opacity-40 disabled:cursor-not-allowed"
      >
        {loading ? t('generating', 'Generating...') : t('generate', 'Generate')}
      </button>
      {imagesPicker.element}
    </div>
  );
};

const trackTypeKeys: Record<VideoTrack['type'], [string, string]> = {
  video: ['track_type_video', 'video'],
  image: ['file_type_image', 'image'],
  text: ['track_type_text', 'text'],
  shape: ['track_type_shape', 'shape'],
  raster: ['track_type_paint', 'paint'],
  caption: ['track_type_caption', 'caption'],
  audio: ['track_type_audio', 'audio'],
  sticker: ['track_type_sticker', 'sticker'],
};

const transitionKeys: Record<string, [string, string]> = {
  cut: ['transition_cut', 'Cut'],
  fade: ['transition_fade', 'Fade'],
  dissolve: ['transition_dissolve', 'Dissolve'],
  slide: ['transition_slide', 'Slide'],
  wipe: ['transition_wipe', 'Wipe'],
  zoom: ['transition_zoom', 'Zoom'],
  blur: ['transition_blur', 'Blur'],
};

const directionKeys: Record<'left' | 'right' | 'up' | 'down', [string, string]> = {
  left: ['direction_left', 'left'],
  right: ['direction_right', 'right'],
  up: ['direction_up', 'up'],
  down: ['direction_down', 'down'],
};

export const VideoTimeline: FC<VideoTimelineProps> = ({ store, sendTimelineAwareness }) => {
  // Named `translate` (not `t`) because this component uses `t` pervasively as the
  // conventional loop/find/reduce callback var for a VideoTrack throughout its body.
  const translate = useT();
  const orgId = useUser()?.orgId;
  const trackTypeLabel = useCallback(
    (type: VideoTrack['type']) => translate(...trackTypeKeys[type]),
    [translate],
  );
  const transitionLabel = useCallback(
    (type: string) => (transitionKeys[type] ? translate(...transitionKeys[type]) : type),
    [translate],
  );
  const directionLabel = useCallback(
    (dir: 'left' | 'right' | 'up' | 'down') => translate(...directionKeys[dir]),
    [translate],
  );
  // Voiceover (TTS) and Captions (STT) hit media-provider endpoints — gate them on the
  // shared status so we don't offer a generation the org has no provider for (it would
  // 409). Optimistic while loading / fail-open on error.
  const { operationAvailable, toolAvailable, tool } = useMediaToolsStatus();
  const ttsAvailable = operationAvailable('tts');
  const sttAvailable = operationAvailable('stt');
  const textToVideoAvailable = toolAvailable('text-to-video');
  const imageToVideoAvailable = toolAvailable('image-to-video');
  const videoUpscaleAvailable = toolAvailable('video-upscale');
  const videoBackgroundAvailable = toolAvailable('video-background');
  const videoToVideoAvailable = toolAvailable('video-to-video');
  const textToMusicAvailable = toolAvailable('text-to-music');
  const videoAvatarAvailable = toolAvailable('video-avatar');
  const imageSlideAvailable = toolAvailable('image-slide');
  const doc = store((s) => s.doc);
  const currentDesignId = store((s) => s.designId);
  const currentOutput = store((s) => s.currentOutput);
  // No root playheadMs subscription: the preview engine ticks per rAF, and a
  // subscription here reconciled the whole timeline at 60fps. The playhead is
  // read imperatively (store.getState()) in handlers, and the small
  // PlayheadTimecode / PlayheadIndicator components subscribe for display.
  const selectedClip = store((s) => s.selectedClip);
  const selectedClips = store((s) => s.selectedClips);
  const selectedIds = store((s) => s.selectedIds);
  const hasKeyframeClipboard = store((s) => !!s.keyframeClipboard?.length);
  const hasAnimationClipboard = store((s) => s.animationClipboard?.orgId === orgId && !!s.animationClipboard);
  const timelineSnap = store((s) => s.timelineSnap);
  const timelineHeight = store((s) => s.timelineHeight);
  const timelineDensity = store((s) => s.timelineDensity);
  const collapsedTrackIds = store((s) => s.collapsedTimelineTrackIds);
  const timelineCollapsed = store((s) => s.timelineCollapsed);
  const layout = TIMELINE_DENSITY_LAYOUT[timelineDensity];
  const labelWidth = layout.labelWidth;
  useTimelineWorkspacePreferences(
    store,
    typeof window !== 'undefined' && window.innerWidth <= 1025
  );
  const setPlayhead = useCallback(
    (ms: number) => store.getState().setPlayhead(ms),
    [store],
  );
  const setSelectedClip = useCallback(
    (clip: { outputIndex: number; trackId: string; clipId: string } | null) =>
      store.getState().setSelectedClip(clip),
    [store],
  );

  const [zoomPxPerMs, setZoomPxPerMs] = useState(1 / MS_PER_PIXEL_DEFAULT);
  const [keyframeLaneOpen, setKeyframeLaneOpen] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  // Mirror playback state into the store so sibling subtrees (the canvas
  // overlay's repaint loop) can gate per-frame work on it — the timeline owns
  // the play/pause state, and DesignerCanvas sits in a different subtree.
  useEffect(() => {
    store.getState().setIsPlaying(isPlaying);
  }, [isPlaying, store]);
  const [loopPlayback, setLoopPlayback] = useState(false);
  const [dragging, setDragging] = useState<{
    trackId: string;
    clipId: string;
    edge: 'start' | 'end' | 'move';
    pointerId: number;
    startX: number;
    startY: number;
    startScrollLeft: number;
    origStart: number;
    origEnd: number;
    /** The clip as it was at mousedown — trim deltas are computed against it. */
    origClip: VideoClip;
    trackType: VideoTrack['type'];
    sourceDurationMs?: number;
    /**
     * Multi-clip move: when the dragged clip is part of a multi-selection, the
     * mousedown snapshot of EVERY selected clip (origStart/origEnd + track).
     * Present only for 'move' drags with 2+ members. A member's `trackId` is
     * its ORIGINAL track (clips never change track mid-drag); a cross-track
     * drop applies the same vertical track delta to every member on mouseup.
     */
    group?: {
      trackId: string;
      clipId: string;
      origStart: number;
      origEnd: number;
      freezeAtMs?: number;
    }[];
  } | null>(null);
  // Set once a drag actually moved, so the click that follows mouseup does not
  // collapse a multi-selection the user just finished dragging.
  const dragMovedRef = useRef(false);
  const dragPointerPositionRef = useRef({ x: 0, y: 0 });
  // Rubber-band selection rect in scroll-content coordinates (null = inactive).
  const [marquee, setMarquee] = useState<MarqueeRect | null>(null);
  const marqueeAnchorRef = useRef<{ x: number; y: number } | null>(null);
  const [transitionPopover, setTransitionPopover] = useState<{
    trackId: string;
    fromClipId: string;
    toClipId: string;
    x: number;
    y: number;
  } | null>(null);
  const [clipMenu, setClipMenu] = useState<{
    x: number;
    y: number;
    outputIndex: number;
    trackId: string;
    clipId: string;
  } | null>(null);
  const [clipTransformPrompt, setClipTransformPrompt] = useState('');
  const [clipTransformMode, setClipTransformMode] = useState<'upscale' | 'remove-bg' | 'video-to-video' | null>(null);
  const clipMenuRef = useRef<HTMLDivElement>(null);
  const clipMenuPoint = useMemo(
    () => (clipMenu ? { x: clipMenu.x, y: clipMenu.y + 8 } : null),
    [clipMenu],
  );
  const clipMenuPlacement = useBoundedMenuPlacement(clipMenuRef, clipMenuPoint, clipTransformMode ?? 'main');
  const [trackSettings, setTrackSettings] = useState<{
    trackId: string;
    x: number;
    y: number;
  } | null>(null);
  const [addTrackMenu, setAddTrackMenu] = useState<{ x: number; y: number } | null>(null);
  const [captionsMenu, setCaptionsMenu] = useState<{ x: number; y: number } | null>(null);
  // Ruler right-click: add a marker at the clicked time, or rename/delete the
  // marker already within snap range of it.
  const [rulerMenu, setRulerMenu] = useState<{ x: number; y: number; ms: number; markerId: string | null } | null>(null);
  const captionFileRef = useRef<HTMLInputElement>(null);
  const [dragOverTrackId, setDragOverTrackId] = useState<string | null>(null);
  // True while a dragged clip hovers the virtual row below the last track —
  // dropping there creates a new track of the clip's type and lands on it.
  const [dragOverNewTrack, setDragOverNewTrack] = useState(false);
  const dragOverNewTrackRef = useRef(false);
  useEffect(() => {
    dragOverNewTrackRef.current = dragOverNewTrack;
  }, [dragOverNewTrack]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const timelineRootRef = useRef<HTMLDivElement>(null);
  const [workspaceHeight, setWorkspaceHeight] = useState(0);
  const previewRef = useRef<VideoPreviewEngine | null>(null);
  const rulerRef = useRef<HTMLDivElement>(null);

  const fetch = useFetch();
  const toaster = useToaster();
  const modals = useModals();
  const promptModal = usePromptModal();

  const vo = doc.outputs[currentOutput] as VideoOutput | undefined;
  const isVideo = doc.mode === 'video' && !!vo;
  const collapsedTrackIdSet = useMemo(() => new Set(collapsedTrackIds), [collapsedTrackIds]);
  const trackHeights = useMemo(
    () => timelineTrackHeights(vo?.tracks || [], timelineDensity, collapsedTrackIds),
    [vo?.tracks, timelineDensity, collapsedTrackIds]
  );
  const rowGeometry = useMemo(() => ({
    rulerHeight: RULER_HEIGHT,
    trackHeight: layout.trackHeight,
    trackGap: layout.trackGap,
    trackHeights,
  }), [layout, trackHeights]);
  const heightBounds = timelineWorkspaceHeightBounds(workspaceHeight);
  const designTrackIds = useMemo(() => doc.outputs.flatMap((output) =>
    'tracks' in output ? output.tracks.map((track) => track.id) : []
  ), [doc.outputs]);

  useEffect(() => {
    const validIds = new Set(designTrackIds);
    const next = collapsedTrackIds.filter((id) => validIds.has(id));
    if (next.length !== collapsedTrackIds.length) {
      store.getState().setCollapsedTimelineTrackIds(next);
    }
  }, [designTrackIds, collapsedTrackIds, store]);

  useEffect(() => {
    const workspace = timelineRootRef.current?.parentElement;
    if (!workspace || !isVideo) return;
    const update = () => {
      const available = workspace.getBoundingClientRect().height;
      setWorkspaceHeight(available);
      const bounds = timelineWorkspaceHeightBounds(available);
      const current = store.getState().timelineHeight;
      if (current > bounds.max) store.getState().setTimelineHeight(bounds.max);
    };
    update();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null;
    observer?.observe(workspace);
    window.addEventListener('resize', update);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', update);
    };
  }, [isVideo, store]);

  const selectedTimingTrack = selectedClip?.outputIndex === currentOutput
    ? vo?.tracks.find((track) => track.id === selectedClip.trackId)
    : undefined;
  const selectedTimingClip = selectedTimingTrack?.clips.find((clip) => clip.id === selectedClip?.clipId);

  const pixelsPerMs = zoomPxPerMs;
  const totalPixels = isVideo ? vo.durationMs * pixelsPerMs : 0;

  const selectedImageSrc = useMemo(() => {
    const out = doc.outputs[currentOutput] as any;
    if (!out?.children) return undefined;
    const selected = (out.children as DesignerElement[]).filter(
      (el) => selectedIds.includes(el.id) && el.type === 'image' && el.src
    );
    if (selected.length === 1) return selected[0].src;
    return undefined;
  }, [doc.outputs, currentOutput, selectedIds]);

  const sortedTrackClips = useMemo(() => {
    if (!isVideo || !vo) return {};
    const map: Record<string, VideoClip[]> = {};
    for (const track of vo.tracks) {
      map[track.id] = [...track.clips].sort((a, b) => a.startMs - b.startMs);
    }
    return map;
  }, [isVideo, vo]);

  const sortedAdjacentPairs = useMemo(() => {
    if (!isVideo || !vo) return {};
    const pairs: Record<string, { from: VideoClip; to: VideoClip }[]> = {};
    for (const track of vo.tracks) {
      pairs[track.id] = transitionPairs(
        sortedTrackClips[track.id] || [],
        pixelsPerMs
      );
    }
    return pairs;
  }, [isVideo, vo, sortedTrackClips, pixelsPerMs]);

  // Header labels: a custom name always wins; duplicate-type tracks get a
  // running number ("Video 2", "Audio 2", …) so same-type rows stay
  // distinguishable once multi-track timelines are the norm.
  const trackLabels = useMemo(() => {
    const map: Record<string, string> = {};
    if (!isVideo || !vo) return map;
    const totals = new Map<VideoTrack['type'], number>();
    for (const t of vo.tracks) totals.set(t.type, (totals.get(t.type) ?? 0) + 1);
    const seen = new Map<VideoTrack['type'], number>();
    for (const t of vo.tracks) {
      if (t.name) {
        map[t.id] = t.name;
        continue;
      }
      seen.set(t.type, (seen.get(t.type) ?? 0) + 1);
      map[t.id] =
        (totals.get(t.type) ?? 0) > 1
          ? `${trackTypeLabel(t.type)} ${seen.get(t.type)}`
          : trackTypeLabel(t.type);
    }
    return map;
  }, [isVideo, vo, trackTypeLabel]);

  // Warm the source-duration cache so the first edge drag already clamps.
  useEffect(() => {
    if (!isVideo || !vo) return;
    for (const track of vo.tracks) {
      if (track.type !== 'video' && track.type !== 'audio') continue;
      for (const clip of track.clips) {
        if (clip.src) getSourceDurationMs(clip.src, track.type);
      }
    }
  }, [isVideo, vo]);

  const rulerMarks = useMemo(() => {
    if (!isVideo) return [];
    const marks: { ms: number; label: string; major: boolean }[] = [];
    const stepMs = pixelsPerMs > 0.5 ? 250 : pixelsPerMs > 0.2 ? 500 : 1000;
    for (let t = 0; t <= vo.durationMs; t += stepMs) {
      marks.push({
        ms: t,
        label: t % 1000 === 0 ? `${t / 1000}s` : t % 500 === 0 ? `.${t / 500 * 5}` : '',
        major: t % 1000 === 0,
      });
    }
    return marks;
  }, [isVideo, vo, pixelsPerMs]);

  // CapCut-style scroll follow: during playback the view only chases the
  // playhead once it LEAVES the visible window, and any user scroll detaches
  // the follow until the next seek or play. `programmaticScrollRef` tells the
  // scroll listener that the next scroll event came from us, not the user.
  const followPlaybackRef = useRef(true);
  const programmaticScrollRef = useRef(false);

  const setScrollLeft = useCallback((px: number) => {
    const el = scrollRef.current;
    if (!el) return;
    programmaticScrollRef.current = true;
    el.scrollLeft = Math.max(0, px);
  }, []);

  const scrollToPlayhead = useCallback(() => {
    if (!scrollRef.current) return;
    followPlaybackRef.current = true;
    const playheadPx = store.getState().playheadMs * pixelsPerMs - 200;
    setScrollLeft(playheadPx);
  }, [store, pixelsPerMs, setScrollLeft]);

  const handlePlayPause = useCallback(() => {
    if (!isVideo || !vo) return;
    if (isPlaying) {
      previewRef.current?.pause();
      setIsPlaying(false);
      return;
    }
    if (!previewRef.current) {
      previewRef.current = new VideoPreviewEngine(store);
    }
    previewRef.current.play({
      loop: loopPlayback,
      onTick: (ms) => {
        setPlayhead(ms);
      },
      onEnd: () => {
        setIsPlaying(false);
      },
    });
    setIsPlaying(true);
    scrollToPlayhead();
  }, [isVideo, vo, isPlaying, loopPlayback, store, setPlayhead, scrollToPlayhead]);

  // Guards the long-running poll loops (landOrPoll / runClipTransform) so they
  // stop touching the store / firing toasts after the timeline unmounts.
  const mountedRef = useRef(true);

  // Applying a text-animation preset (clip inspector) asks for a one-shot
  // preview over the animation window: play from the playhead the inspector
  // just set to the clip start, then auto-pause. Without this the click looks
  // dead — every preset animates only the clip's first few hundred ms.
  const previewAnimTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!isVideo) return;
    const onPreview = (e: Event) => {
      if (!vo) return;
      if (previewAnimTimerRef.current) clearTimeout(previewAnimTimerRef.current);
      previewRef.current?.pause();
      if (!previewRef.current) {
        previewRef.current = new VideoPreviewEngine(store);
      }
      const durationMs =
        (e as CustomEvent<{ durationMs?: number }>).detail?.durationMs ?? 1500;
      previewRef.current.play({
        loop: false,
        onTick: (ms) => {
          setPlayhead(ms);
        },
        onEnd: () => {
          setIsPlaying(false);
        },
      });
      setIsPlaying(true);
      previewAnimTimerRef.current = setTimeout(() => {
        previewAnimTimerRef.current = null;
        previewRef.current?.pause();
        setIsPlaying(false);
      }, durationMs);
    };
    window.addEventListener('designer:preview-clip-animation', onPreview);
    return () => {
      window.removeEventListener('designer:preview-clip-animation', onPreview);
      if (previewAnimTimerRef.current) clearTimeout(previewAnimTimerRef.current);
    };
  }, [isVideo, vo, store, setPlayhead]);

  useEffect(() => {
    return () => {
      mountedRef.current = false;
      // destroy() (not just pause()) removes the hidden <video>/<audio> DOM nodes
      // and drops buffers — otherwise they leak for the whole SPA session.
      previewRef.current?.destroy();
      previewRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!isPlaying) return;
    scrollToPlayhead();
    let prev = store.getState().playheadMs;
    return store.subscribe((state) => {
      if (state.playheadMs === prev) return;
      prev = state.playheadMs;
      if (!followPlaybackRef.current) return;
      const el = scrollRef.current;
      if (!el) return;
      const playheadPx = labelWidth + state.playheadMs * pixelsPerMs;
      // Chase only when the playhead leaves the visible window (with a small
      // margin so it doesn't hug the edge); otherwise the user's scroll wins.
      const margin = 60;
      const viewStart = el.scrollLeft + labelWidth;
      const viewEnd = el.scrollLeft + el.clientWidth;
      if (playheadPx < viewStart + margin || playheadPx > viewEnd - margin) {
        setScrollLeft(playheadPx - labelWidth - 200);
      }
    });
  }, [isPlaying, scrollToPlayhead, store, pixelsPerMs, setScrollLeft, labelWidth]);

  // A scroll NOT caused by our own follow/anchor writes detaches the follow
  // for the rest of this playback run (seeking or pressing play re-arms it).
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => {
      if (programmaticScrollRef.current) {
        programmaticScrollRef.current = false;
        return;
      }
      if (isPlaying) followPlaybackRef.current = false;
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
    // isVideo: the scroll container only exists once video mode renders, so
    // re-attach when it appears (the component stays mounted across modes).
  }, [isVideo, isPlaying]);

  // The ruler's aria value tracks the playhead imperatively — re-rendering
  // the ruler per tick would repaint every tick mark for an attribute change.
  useEffect(() => {
    return store.subscribe((state) => {
      const el = rulerRef.current;
      if (!el) return;
      el.setAttribute('aria-valuenow', String(Math.round(state.playheadMs)));
      el.setAttribute('aria-valuetext', formatTime(state.playheadMs));
    });
  }, [store]);

  const seekFromClientX = useCallback(
    (clientX: number) => {
      if (!scrollRef.current) return;
      const rect = scrollRef.current.getBoundingClientRect();
      const x = clientX - rect.left + scrollRef.current.scrollLeft - labelWidth;
      let ms = Math.max(0, Math.min(vo?.durationMs ?? MAX_VIDEO_DURATION_MS, x / pixelsPerMs));
      // Scrubbing snaps to markers while timeline snapping is on (same
      // threshold a clip edge snaps with).
      const state = store.getState();
      if (state.timelineSnap) {
        const markers = (state.doc.outputs[currentOutput] as VideoOutput | undefined)?.markers || [];
        const threshold = timelineSnapThresholdMs(pixelsPerMs);
        for (const m of markers) {
          if (Math.abs(m.tMs - ms) <= threshold) {
            ms = m.tMs;
            break;
          }
        }
      }
      // A deliberate seek re-arms the playback scroll follow.
      followPlaybackRef.current = true;
      setPlayhead(ms);
      if (previewRef.current) previewRef.current.seek(ms);
    },
    [pixelsPerMs, setPlayhead, vo?.durationMs, store, currentOutput, labelWidth],
  );

  // Ruler drag-scrub uses pointer capture so touch and mouse share one path.
  const [scrubbing, setScrubbing] = useState(false);
  const scrubRafRef = useRef<number | null>(null);
  const scrubLastXRef = useRef(0);
  const scrubPointerIdRef = useRef<number | null>(null);

  const handleRulerPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || !e.isPrimary) return;
      e.currentTarget.focus({ preventScroll: true });
      trySetPointerCapture(e.currentTarget, e.pointerId);
      scrubPointerIdRef.current = e.pointerId;
      seekFromClientX(e.clientX);
      scrubLastXRef.current = e.clientX;
      setScrubbing(true);
    },
    [seekFromClientX],
  );

  useEffect(() => {
    if (!scrubbing) return;
    let finished = false;
    const onMove = (e: PointerEvent) => {
      if (finished || e.pointerId !== scrubPointerIdRef.current) return;
      scrubLastXRef.current = e.clientX;
      if (scrubRafRef.current !== null) return;
      scrubRafRef.current = requestAnimationFrame(() => {
        scrubRafRef.current = null;
        seekFromClientX(scrubLastXRef.current);
      });
    };
    const finish = (pointerId?: number) => {
      if (finished || (pointerId !== undefined && pointerId !== scrubPointerIdRef.current)) return;
      finished = true;
      scrubPointerIdRef.current = null;
      setScrubbing(false);
    };
    const onUp = (e: PointerEvent) => finish(e.pointerId);
    const onBlur = () => finish();
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('lostpointercapture', onUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('lostpointercapture', onUp);
      window.removeEventListener('blur', onBlur);
      if (scrubRafRef.current !== null) cancelAnimationFrame(scrubRafRef.current);
      scrubRafRef.current = null;
    };
  }, [scrubbing, seekFromClientX]);

  const handleZoomIn = useCallback(() => {
    setZoomPxPerMs((z) => Math.min(z * 1.5, 4));
  }, []);

  const handleZoomOut = useCallback(() => {
    setZoomPxPerMs((z) => Math.max(z / 1.5, 0.01));
  }, []);

  // Zoom so the whole composition fits the visible track area.
  const handleZoomToFit = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !vo) return;
    const available = el.clientWidth - labelWidth - 40;
    setZoomPxPerMs(Math.max(0.01, Math.min(4, available / vo.durationMs)));
    setScrollLeft(0);
  }, [vo, setScrollLeft, labelWidth]);

  // Ctrl/Cmd+wheel zooms anchored at the cursor: the time under the pointer
  // stays put across the zoom (standard NLE behavior). Attached natively —
  // React's wheel listener is passive and could not preventDefault the scroll.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const msAtCursor = Math.max(0, (e.clientX - rect.left + el.scrollLeft - labelWidth) / pixelsPerMs);
      const factor = e.deltaY < 0 ? 1.2 : 1 / 1.2;
      const next = Math.max(0.01, Math.min(4, pixelsPerMs * factor));
      if (next === pixelsPerMs) return;
      setZoomPxPerMs(next);
      // Re-anchor after the zoom re-render has applied the new content width.
      requestAnimationFrame(() => {
        setScrollLeft(labelWidth + msAtCursor * next - (e.clientX - rect.left));
      });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
    // isVideo: the scroll container only exists once video mode renders.
  }, [isVideo, pixelsPerMs, setScrollLeft, labelWidth]);

  const SLIDER_STEP_MS = 100;
  const SLIDER_BIG_STEP_MS = 1000;

  const handleRulerKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (
        !['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(
          e.key
        )
      ) {
        return;
      }
      e.preventDefault();
      const state = store.getState();
      const vo = state.doc.outputs[currentOutput] as VideoOutput | undefined;
      const max = vo?.durationMs ?? 0;
      const step = e.shiftKey ? SLIDER_BIG_STEP_MS : SLIDER_STEP_MS;
      let next = state.playheadMs;
      if (e.key === 'ArrowLeft') next -= step;
      else if (e.key === 'ArrowRight') next += step;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = max;
      else if (e.key === 'PageUp') next -= step * 5;
      else if (e.key === 'PageDown') next += step * 5;
      next = Math.max(0, Math.min(max, next));
      followPlaybackRef.current = true;
      setPlayhead(next);
      previewRef.current?.seek(next);
    },
    [currentOutput, setPlayhead, store]
  );

  const handleClipKeyDown = useCallback(
    (e: React.KeyboardEvent, trackId: string, clip: VideoClip) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        setSelectedClip({ outputIndex: currentOutput, trackId, clipId: clip.id });
        return;
      }
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      e.stopPropagation();
      const state = store.getState();
      const vo = state.doc.outputs[currentOutput] as VideoOutput | undefined;
      // Keyboard moves are edits too — a locked track refuses them.
      if (vo?.tracks.find((t) => t.id === trackId)?.locked) return;
      const max = vo?.durationMs ?? 0;
      const step =
        (e.shiftKey ? SLIDER_BIG_STEP_MS : SLIDER_STEP_MS) *
        (e.key === 'ArrowLeft' ? -1 : 1);
      state.updateClipSilent(
        currentOutput,
        trackId,
        clip.id,
        moveClipPreservingDuration(clip, step, max)
      );
    },
    [currentOutput, setSelectedClip, store]
  );

  const handleEdgeKeyDown = useCallback(
    (
      e: React.KeyboardEvent,
      trackId: string,
      clip: VideoClip,
      edge: 'start' | 'end'
    ) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      e.stopPropagation();
      const state = store.getState();
      const vo = state.doc.outputs[currentOutput] as VideoOutput | undefined;
      if (!vo) return;
      const track = vo.tracks.find((t) => t.id === trackId);
      // Keyboard trims are edits too — a locked track refuses them.
      if (track?.locked) return;
      const step =
        (e.shiftKey ? SLIDER_BIG_STEP_MS : SLIDER_STEP_MS) *
        (e.key === 'ArrowLeft' ? -1 : 1);
      // Same trim rules as an edge drag: the start edge cuts source (trimInMs
      // follows), the end edge cannot run past the probed source duration.
      const update = clipEdgeUpdate(
        clip,
        edge,
        (edge === 'start' ? clip.startMs : clip.endMs) + step,
        {
          sourceDurationMs:
            track && (track.type === 'video' || track.type === 'audio') && clip.src
              ? getSourceDurationMs(clip.src, track.type)
              : undefined,
          hasSourceWindow: track?.type === 'video' || track?.type === 'audio',
          maxEndMs: vo.durationMs,
        }
      );
      state.updateClipSilent(currentOutput, trackId, clip.id, {
        startMs: Math.round(update.startMs),
        endMs: Math.round(update.endMs),
        ...(update.trimInMs !== undefined ? { trimInMs: Math.round(update.trimInMs) } : {}),
      });
    },
    [currentOutput, store]
  );

  const handleSliderKeyUp = useCallback(
    (e: React.KeyboardEvent) => {
      if (
        ['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(
          e.key
        )
      ) {
        store.getState().pushHistory();
      }
    },
    [store]
  );

  const handleClipPointerDown = useCallback(
    (e: React.PointerEvent<HTMLElement>, trackId: string, trackType: VideoTrack['type'], clip: VideoClip, edge: 'start' | 'end' | 'move') => {
      e.stopPropagation();
      if (e.button !== 0 || !e.isPrimary) return;
      dragMovedRef.current = false;
      // Shift-click is pure selection: toggle membership and never start a
      // drag, or the toggle would immediately drag the clip it just selected.
      if (e.shiftKey && edge === 'move') {
        store.getState().toggleClipSelection(trackId, clip.id);
        return;
      }
      const inSelection = store
        .getState()
        .selectedClips.some((c) => c.trackId === trackId && c.clipId === clip.id);
      // Pressing an unselected clip collapses the selection to it (the drag
      // that follows is single-clip); pressing a selected clip keeps the group.
      if (!inSelection) {
        setSelectedClip({ outputIndex: currentOutput, trackId, clipId: clip.id });
      }
      // A locked track refuses drags/trims (selection still works, so the clip
      // stays inspectable); delete and split are refused in the store actions.
      const downState = store.getState();
      const downVo = downState.doc.outputs[currentOutput] as VideoOutput | undefined;
      if (downVo?.tracks.find((t) => t.id === trackId)?.locked) return;
      // Multi-clip move: snapshot every selected clip's geometry at pointerdown
      // so pointermove can apply one dx to all of them (silent writes, one
      // history entry on pointerup — the same discipline as a single drag).
      let group: {
        trackId: string;
        clipId: string;
        origStart: number;
        origEnd: number;
        freezeAtMs?: number;
      }[] | undefined;
      if (edge === 'move' && inSelection) {
        const state = store.getState();
        const groupVo = state.doc.outputs[currentOutput] as VideoOutput | undefined;
        const snapshot = state.selectedClips.flatMap((ref) => {
          const memberTrack = groupVo?.tracks.find((t) => t.id === ref.trackId);
          // Locked-track members stay put when the group moves.
          if (memberTrack?.locked) return [];
          const member = memberTrack?.clips.find((c) => c.id === ref.clipId);
          return member
            ? [{
                trackId: ref.trackId,
                clipId: ref.clipId,
                origStart: member.startMs,
                origEnd: member.endMs,
                freezeAtMs: member.freezeAtMs,
              }]
            : [];
        });
        if (snapshot.length > 1) group = snapshot;
      }
      dragPointerPositionRef.current = { x: e.clientX, y: e.clientY };
      e.preventDefault();
      e.currentTarget.focus({ preventScroll: true });
      trySetPointerCapture(e.currentTarget, e.pointerId);
      setDragging({
        trackId,
        clipId: clip.id,
        edge,
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        startScrollLeft: scrollRef.current?.scrollLeft ?? 0,
        origStart: clip.startMs,
        origEnd: clip.endMs,
        origClip: clip,
        trackType,
        sourceDurationMs:
          (trackType === 'video' || trackType === 'audio') && clip.src
            ? getSourceDurationMs(clip.src, trackType)
            : undefined,
        group,
      });
    },
    [currentOutput, setSelectedClip, store],
  );

  useEffect(() => {
    if (!dragging || !isVideo || !vo) return;
    let finished = false;
    let autoScrollRaf: number | null = null;
    const pointerPosition = dragPointerPositionRef.current;

    const trackAtY = (clientY: number): VideoTrack | undefined => {
      const viewport = scrollRef.current;
      if (!viewport) return undefined;
      return timelineTrackAtClientY(
        vo.tracks,
        clientY,
        viewport.getBoundingClientRect().top,
        viewport.scrollTop,
        rowGeometry
      );
    };
    // Exactly one virtual row below the last track is the "drop here to create
    // a track" zone; further down is outside the affordance.
    const isNewTrackZone = (clientY: number): boolean => {
      const viewport = scrollRef.current;
      return !!viewport && timelineIsNewTrackZone(
        vo.tracks.length,
        MAX_TRACKS,
        clientY,
        viewport.getBoundingClientRect().top,
        viewport.scrollTop,
        rowGeometry
      );
    };

    const autoScroll = () => {
      if (finished) return;
      const viewport = scrollRef.current;
      if (viewport && dragMovedRef.current) {
        const rect = viewport.getBoundingClientRect();
        const previousLeft = viewport.scrollLeft;
        const previousTop = viewport.scrollTop;
        viewport.scrollLeft += timelineHorizontalScrollDelta(rect.left, rect.right, pointerPosition.x);
        viewport.scrollTop += dragScrollDelta(rect.top, rect.bottom, pointerPosition.y);
        if (viewport.scrollLeft !== previousLeft || viewport.scrollTop !== previousTop) {
          handlePointerMove({
            pointerId: dragging.pointerId,
            clientX: pointerPosition.x,
            clientY: pointerPosition.y,
          } as PointerEvent);
        }
      }
      autoScrollRaf = requestAnimationFrame(autoScroll);
    };
    autoScrollRaf = requestAnimationFrame(autoScroll);

    // The drop's proposed members: pointerdown geometry (orig*, for reverts)
    // plus the CURRENT dragged timing read off the live tracks.
    const dropMembers = (tracks: VideoTrack[]) => {
      const base = dragging.group ?? [
        {
          trackId: dragging.trackId,
          clipId: dragging.clipId,
          origStart: dragging.origStart,
          origEnd: dragging.origEnd,
        },
      ];
      return base.flatMap((m) => {
        const clip = tracks
          .find((t) => t.id === m.trackId)
          ?.clips.find((c) => c.id === m.clipId);
        return clip
          ? [{ ...m, startMs: clip.startMs, endMs: clip.endMs, freezeAtMs: clip.freezeAtMs }]
          : [];
      });
    };

    const snapEdges = (value: number, excludeClipId: string): number => {
      // The snapping toggle (toolbar magnet) turns every snap target off at
      // once — drag, trim and scrub all read this one pref.
      if (!store.getState().timelineSnap) return value;
      const snapCandidates: number[] = [0, vo.durationMs];
      for (const t of vo.tracks) {
        for (const c of t.clips) {
          if (c.id === excludeClipId) continue;
          snapCandidates.push(c.startMs, c.endMs + (c.freezeAtMs || 0));
        }
      }
      // Beats join the clip edges as snap targets, so a cut lands on the music
      // rather than near it. Empty until an audio clip has been analysed.
      snapCandidates.push(...timelineBeats(vo.tracks));
      // Markers are snap targets too (CapCut parity).
      for (const m of vo.markers || []) snapCandidates.push(m.tMs);
      const threshold = timelineSnapThresholdMs(pixelsPerMs);
      let best = value;
      let bestDelta = threshold;
      for (const target of snapCandidates) {
        const delta = Math.abs(target - value);
        if (delta < bestDelta) {
          bestDelta = delta;
          best = target;
        }
      }
      return best;
    };

    const handlePointerMove = (e: PointerEvent) => {
      if (finished || e.pointerId !== dragging.pointerId) return;
      pointerPosition.x = e.clientX;
      pointerPosition.y = e.clientY;
      const hovered = trackAtY(e.clientY);
      // Drop affordances (move drags only). A cross-track target highlights
      // when EVERY member of the (possibly grouped) drag can land one track-
      // delta over — planTrackDrop with allowOverlap is the structural check;
      // collision resolution itself happens at the drop. Below the last track
      // the virtual new-track row lights up instead (single clips only).
      const snapMs = timelineCollisionToleranceMs(pixelsPerMs);
      const dropPlan =
        dragging.edge === 'move' && hovered
          ? planTrackDrop(vo.tracks, dropMembers(vo.tracks), dragging.trackId, hovered.id, {
              snapThresholdMs: snapMs,
              maxEndMs: vo.durationMs,
              allowOverlap: true,
            })
          : null;
      setDragOverTrackId(dropPlan && hovered ? hovered.id : null);
      setDragOverNewTrack(
        dragging.edge === 'move' && !dragging.group && !hovered && isNewTrackZone(e.clientY)
      );

      // Include auto-scroll displacement so a held pointer keeps moving the
      // clip through time instead of only moving the viewport beneath it.
      const dx = timelineDragDeltaMs(
        dragging.startX,
        e.clientX,
        dragging.startScrollLeft,
        scrollRef.current?.scrollLeft ?? dragging.startScrollLeft,
        pixelsPerMs
      );
      if (Math.abs(e.clientX - dragging.startX) > 3) dragMovedRef.current = true;

      if (dragging.edge === 'move') {
        if (dragging.group) {
          // Group clamp: the whole selection moves by one shared dx, bounded so
          // the earliest clip cannot pass t=0 and the latest visible end —
          // freeze tail included — cannot pass the output duration (same bounds
          // a single drag respects).
          const minStart = Math.min(...dragging.group.map((g) => g.origStart));
          const maxEnd = Math.max(
            ...dragging.group.map((g) => g.origEnd + (g.freezeAtMs || 0))
          );
          let groupDx = Math.max(-minStart, Math.min(vo.durationMs - maxEnd, dx));
          // Snap guides apply to the primary clip only, then re-clamp so a
          // snap cannot push another member out of bounds.
          const snappedStart = snapEdges(dragging.origStart + groupDx, dragging.clipId);
          groupDx = Math.max(-minStart, Math.min(vo.durationMs - maxEnd, snappedStart - dragging.origStart));
          for (const member of dragging.group) {
            store.getState().updateClipSilent(currentOutput, member.trackId, member.clipId, {
              startMs: Math.round(member.origStart + groupDx),
              endMs: Math.round(member.origEnd + groupDx),
            });
          }
          return;
        }
        const duration = dragging.origEnd - dragging.origStart;
        const visibleDuration = duration + (dragging.origClip.freezeAtMs || 0);
        let nextStart = Math.max(
          0,
          Math.min(vo.durationMs - visibleDuration, dragging.origStart + dx)
        );
        nextStart = snapEdges(nextStart, dragging.clipId);
        store.getState().updateClipSilent(currentOutput, dragging.trackId, dragging.clipId, {
          startMs: Math.round(nextStart),
          endMs: Math.round(nextStart + duration),
        });
        return;
      }

      const proposed =
        (dragging.edge === 'start' ? dragging.origStart : dragging.origEnd) + dx;
      const update = clipEdgeUpdate(dragging.origClip, dragging.edge, snapEdges(proposed, dragging.clipId), {
        sourceDurationMs: dragging.sourceDurationMs,
        hasSourceWindow: dragging.trackType === 'video' || dragging.trackType === 'audio',
        maxEndMs: vo.durationMs,
      });
      store.getState().updateClipSilent(currentOutput, dragging.trackId, dragging.clipId, {
        startMs: Math.round(update.startMs),
        endMs: Math.round(update.endMs),
        ...(update.trimInMs !== undefined ? { trimInMs: Math.round(update.trimInMs) } : {}),
      });
    };

    const handlePointerUp = (e: PointerEvent) => {
      if (finished || e.pointerId !== dragging.pointerId) return;
      finished = true;
      const hovered = trackAtY(e.clientY);
      // Rendering the virtual row can scroll it into view before mouseup. The
      // active hover state still identifies the intentional drop zone when that
      // scroll shifts the pointer onto the following computed row index.
      const newTrackZone =
        dragging.edge === 'move' &&
        !dragging.group &&
        (dragOverNewTrackRef.current || isNewTrackZone(e.clientY));
      const allowOverlap = e.altKey;
      const snapMs = timelineCollisionToleranceMs(pixelsPerMs);
      const state = store.getState();
      const liveVo = state.doc.outputs[currentOutput] as VideoOutput | undefined;
      setDragging(null);
      setDragOverTrackId(null);
      setDragOverNewTrack(false);
      if (!liveVo || liveVo.frozen) return;

      if (dragging.edge === 'move') {
        const members = dropMembers(liveVo.tracks);
        const memberIds = new Set(members.map((m) => m.clipId));
        // Back the drag out to its mousedown geometry — used when the landing
        // has no room, so a refused drop never leaves the clip half-moved.
        const revert = () => {
          for (const m of members) {
            state.updateClipSilent(currentOutput, m.trackId, m.clipId, {
              startMs: m.origStart,
              endMs: m.origEnd,
            });
          }
          state.pushHistory('move_clip');
          toaster.show(
            translate('no_room_on_track_clip_overlaps', 'No room on that track — clip overlaps'),
            'warning'
          );
        };

        // 1. Drop below the last track: create a track of the clip's type and
        //    land the clip on it — one history entry via moveClips.
        if (newTrackZone) {
          const moved = state.moveClips(
            currentOutput,
            members.map((m) => ({
              trackId: m.trackId,
              clipId: m.clipId,
              toTrackId: null,
              startMs: m.startMs,
              endMs: m.endMs,
            })),
            { newTrackType: dragging.trackType }
          );
          if (!moved) revert();
          return;
        }

        // 2. Cross-track drop (single or group): the vertical track delta
        //    applies to every member; placements are collision-resolved unless
        //    Alt asks for the overlap. No room → revert with an explanation.
        if (hovered) {
          const plan = planTrackDrop(liveVo.tracks, members, dragging.trackId, hovered.id, {
            snapThresholdMs: snapMs,
            maxEndMs: liveVo.durationMs,
            allowOverlap,
          });
          if (plan) {
            if (!state.moveClips(currentOutput, plan)) revert();
            return;
          }
          const structural = planTrackDrop(liveVo.tracks, members, dragging.trackId, hovered.id, {
            snapThresholdMs: snapMs,
            maxEndMs: liveVo.durationMs,
            allowOverlap: true,
          });
          if (structural && !allowOverlap) {
            revert();
            return;
          }
          // Not a legal cross-track target at all (same row, type mismatch,
          // locked) — fall through: the drag was horizontal-only.
        }

        // 3. Same-track move: resolve overlaps the horizontal drag introduced
        //    (members keep their mousedown overlap relative to each other).
        if (!allowOverlap && dragMovedRef.current) {
          const resolvedMoves: { trackId: string; clipId: string; startMs: number; endMs: number }[] = [];
          let failed = false;
          for (const m of members) {
            if (m.startMs === m.origStart && m.endMs === m.origEnd) continue;
            const obstacles = (liveVo.tracks.find((t) => t.id === m.trackId)?.clips ?? []).filter(
              (c) => !memberIds.has(c.id)
            );
            const resolved = resolveClipPlacement(
              obstacles,
              {
                startMs: m.startMs,
                endMs: m.endMs,
                freezeAtMs: m.freezeAtMs,
                clipId: m.clipId,
              },
              snapMs,
              liveVo.durationMs
            );
            if (!resolved) {
              failed = true;
              break;
            }
            if (resolved.startMs !== m.startMs || resolved.endMs !== m.endMs) {
              resolvedMoves.push({ trackId: m.trackId, clipId: m.clipId, ...resolved });
            }
          }
          if (failed) {
            revert();
            return;
          }
          for (const r of resolvedMoves) {
            state.updateClipSilent(currentOutput, r.trackId, r.clipId, {
              startMs: r.startMs,
              endMs: r.endMs,
            });
          }
        }
      }
      state.pushHistory(dragging.edge === 'move' ? 'move_clip' : 'trim_clip');
    };

    // A lost pointerup (pointercancel, lost capture, or window blur) ends the
    // gesture where it stands without inventing a cross-track drop.
    const handleCancel = (pointerId?: number) => {
      if (finished || (pointerId !== undefined && pointerId !== dragging.pointerId)) return;
      finished = true;
      setDragging(null);
      setDragOverTrackId(null);
      setDragOverNewTrack(false);
      if (dragMovedRef.current && !vo.frozen) store.getState().pushHistory(dragging.edge === 'move' ? 'move_clip' : 'trim_clip');
    };
    const handlePointerCancel = (e: PointerEvent) => handleCancel(e.pointerId);
    const handleBlur = () => handleCancel();

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);
    window.addEventListener('lostpointercapture', handlePointerCancel);
    window.addEventListener('blur', handleBlur);
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerCancel);
      window.removeEventListener('lostpointercapture', handlePointerCancel);
      window.removeEventListener('blur', handleBlur);
      if (autoScrollRaf !== null) cancelAnimationFrame(autoScrollRaf);
    };
  }, [dragging, isVideo, vo, pixelsPerMs, store, currentOutput, toaster, translate, rowGeometry]);

  useEffect(() => () => {
    setDragging(null);
    setScrubbing(false);
    setDragOverTrackId(null);
    setDragOverNewTrack(false);
    if (dragMovedRef.current) {
      store.getState().pushHistory('edit_clip_timing');
      dragMovedRef.current = false;
    }
  }, [currentOutput, isVideo, store]);

  // Marquee (rubber-band) selection: mousedown on empty track area starts the
  // rect; clips/edges/ruler/buttons stopPropagation or are excluded by the
  // closest() guard, so this never fights a clip drag or a ruler scrub.
  const MARQUEE_GEOM = useMemo(
    () => ({ ...rowGeometry, labelWidth, collapsedTrackIds: collapsedTrackIdSet }),
    [rowGeometry, collapsedTrackIdSet, labelWidth],
  );

  // Attached natively on the scroll container: a JSX onMouseDown on the
  // static wrapper trips jsx-a11y/no-static-element-interactions, and the
  // marquee is a pointer gesture (keyboard selection is shift-click).
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onMouseDown = (e: MouseEvent) => {
      if (e.button !== 0) return;
      const target = e.target as HTMLElement;
      if (target.closest('[role="slider"], button, input, textarea, a')) return;
      const rect = el.getBoundingClientRect();
      const x = e.clientX - rect.left + el.scrollLeft;
      const y = e.clientY - rect.top + el.scrollTop;
      // The ruler row is drag-scrub territory — never a marquee origin.
      if (y < RULER_HEIGHT) return;
      marqueeAnchorRef.current = { x, y };
      setMarquee({ left: x, right: x, top: y, bottom: y });
    };
    el.addEventListener('mousedown', onMouseDown);
    return () => el.removeEventListener('mousedown', onMouseDown);
    // isVideo: the scroll container only exists once video mode renders, so
    // re-attach when it appears (the component stays mounted across modes).
  }, [isVideo]);

  // Keying on the boolean (not the rect) keeps the listeners stable while the
  // rect updates per mousemove.
  const marqueeActive = marquee !== null;

  useEffect(() => {
    if (!marqueeActive || !isVideo || !vo) return;
    const toContent = (e: MouseEvent) => {
      const el = scrollRef.current;
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      return { x: e.clientX - rect.left + el.scrollLeft, y: e.clientY - rect.top + el.scrollTop };
    };
    const onMove = (e: MouseEvent) => {
      const anchor = marqueeAnchorRef.current;
      const p = toContent(e);
      if (!anchor || !p) return;
      setMarquee(normalizeMarquee(anchor.x, anchor.y, p.x, p.y));
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        marqueeAnchorRef.current = null;
        setMarquee(null);
      }
    };
    const onUp = (e: MouseEvent) => {
      const anchor = marqueeAnchorRef.current;
      const p = toContent(e);
      marqueeAnchorRef.current = null;
      setMarquee(null);
      if (!anchor || !p) return;
      const rect = normalizeMarquee(anchor.x, anchor.y, p.x, p.y);
      if (isMarqueeClick(rect)) {
        // A click on empty track area clears the selection (standard NLE).
        store.getState().setSelectedClips([]);
        return;
      }
      store.getState().setSelectedClips(
        expandClipRefs(vo, marqueeHitClips(vo.tracks, rect, pixelsPerMs, MARQUEE_GEOM))
      );
    };
    // A lost mouseup abandons the marquee without touching the selection —
    // there is no pointer position to finalize a rect from.
    const onCancel = () => {
      marqueeAnchorRef.current = null;
      setMarquee(null);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('blur', onCancel);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('blur', onCancel);
    };
  }, [marqueeActive, isVideo, vo, pixelsPerMs, store, MARQUEE_GEOM]);

  const handleFreezeFrame = useCallback(
    (trackId: string, clipId: string) => {
      freezeFrameAt(store, currentOutput, trackId, clipId);
    },
    [store, currentOutput],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (!isVideo || !vo) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest?.('input,textarea,select,[contenteditable]:not([contenteditable="false"])')) return;

      if (e.key === 'Delete' || e.key === 'Backspace') {
        // Delete acts on the WHOLE multi-selection (the primary clip when it
        // stands alone) as one history step; Shift = ripple: later clips on
        // the same tracks close the gaps.
        const state = store.getState();
        const refs = state.selectedClips.length
          ? state.selectedClips
          : selectedClip && selectedClip.outputIndex === currentOutput
          ? [{ trackId: selectedClip.trackId, clipId: selectedClip.clipId }]
          : [];
        if (refs.length) {
          if (e.shiftKey) {
            state.rippleDeleteClips(currentOutput, refs);
          } else {
            state.removeClips(currentOutput, refs);
          }
        }
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
        const state = store.getState();
        if (state.selectedClips.length) {
          e.preventDefault();
          state.copySelectedClips();
        }
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') {
        const state = store.getState();
        if (state.clipClipboard.length) {
          e.preventDefault();
          state.pasteClips(state.playheadMs);
        }
      } else if (
        (e.key === ',' || e.key === '.') &&
        !e.ctrlKey && !e.metaKey && !e.altKey
      ) {
        // Frame step: ,/. walk the playhead one frame back/forward (CapCut
        // muscle memory), bounded to the timeline.
        e.preventDefault();
        const frameMs = 1000 / (vo.fps || 30);
        const next = Math.max(
          0,
          Math.min(vo.durationMs, store.getState().playheadMs + (e.key === '.' ? frameMs : -frameMs))
        );
        setPlayhead(next);
        previewRef.current?.seek(next);
      } else if (
        e.key.toLowerCase() === 'm' &&
        !e.ctrlKey && !e.metaKey && !e.altKey
      ) {
        // M drops a marker at the playhead (CapCut muscle memory).
        e.preventDefault();
        store.getState().addMarker(currentOutput, store.getState().playheadMs);
      } else if (e.key === ' ') {
        e.preventDefault();
        handlePlayPause();
      } else if (
        e.key.toLowerCase() === 's' &&
        !e.ctrlKey && !e.metaKey && !e.altKey &&
        selectedClip && selectedClip.outputIndex === currentOutput
      ) {
        // Plain S splits; Ctrl/Cmd+S must fall through to the global Save handler
        // (the timeline is focusable, so overloading Ctrl+S silently split the
        // clip AND saved the mutated doc).
        e.preventDefault();
        const state = store.getState();
        if (canSplitClipAt(vo, selectedClip.trackId, selectedClip.clipId, state.playheadMs)) {
          state.splitClip(currentOutput, selectedClip.trackId, selectedClip.clipId, state.playheadMs);
        }
      } else if (
        e.key.toLowerCase() === 'f' &&
        (e.ctrlKey || e.metaKey) &&
        selectedClip && selectedClip.outputIndex === currentOutput
      ) {
        // Freeze frame: Ctrl on Windows/Linux, ⌘ on macOS.
        e.preventDefault();
        handleFreezeFrame(selectedClip.trackId, selectedClip.clipId);
      }
    },
    [isVideo, vo, selectedClip, store, currentOutput, handlePlayPause, setPlayhead, handleFreezeFrame],
  );

  const selectedKeySet = useMemo(
    () => new Set(selectedClips.map((c) => `${c.trackId}:${c.clipId}`)),
    [selectedClips],
  );

  const isSelected = useCallback(
    (trackId: string, clipId: string) => selectedKeySet.has(`${trackId}:${clipId}`),
    [selectedKeySet],
  );

  const isPrimary = useCallback(
    (trackId: string, clipId: string) =>
      selectedClip?.outputIndex === currentOutput &&
      selectedClip?.trackId === trackId &&
      selectedClip?.clipId === clipId,
    [selectedClip, currentOutput],
  );

  // Timeline awareness rides a store subscription so the per-frame playhead
  // tick doesn't re-render the timeline to broadcast it.
  useEffect(() => {
    if (!sendTimelineAwareness) return;
    const clipIdOf = (s: { selectedClip: { outputIndex: number; clipId: string } | null; currentOutput: number }) =>
      s.selectedClip?.outputIndex === s.currentOutput ? s.selectedClip.clipId : null;
    sendTimelineAwareness(store.getState().playheadMs, clipIdOf(store.getState()));
    let prev = store.getState();
    return store.subscribe((state) => {
      const before = clipIdOf(prev);
      const after = clipIdOf(state);
      if (state.playheadMs === prev.playheadMs && before === after) {
        prev = state;
        return;
      }
      prev = state;
      sendTimelineAwareness(state.playheadMs, after);
    });
  }, [sendTimelineAwareness, store]);

  const handleSelectClip = useCallback(
    (trackId: string, clipId: string) => {
      setSelectedClip({ outputIndex: currentOutput, trackId, clipId });
    },
    [setSelectedClip, currentOutput],
  );

  const handleClipContextMenu = useCallback(
    (e: React.MouseEvent, trackId: string, clipId: string) => {
      e.preventDefault();
      e.stopPropagation();
      if (dragMovedRef.current) return;
      // A stationary long-press opens the menu instead of leaving a pending drag.
      setDragging(null);
      // Right-clicking a clip that is already in the multi-selection keeps the
      // group (so Copy/etc. apply to it); otherwise the selection collapses.
      const inSelection = store
        .getState()
        .selectedClips.some((c) => c.trackId === trackId && c.clipId === clipId);
      if (!inSelection) {
        setSelectedClip({ outputIndex: currentOutput, trackId, clipId });
      }
      setClipMenu({ x: e.clientX, y: e.clientY, outputIndex: currentOutput, trackId, clipId });
    },
    [currentOutput, setSelectedClip, store],
  );

  const handleSetTransition = useCallback(
    (trackId: string, fromClipId: string, toClipId: string, type: ClipTransition['type'], direction?: 'left' | 'right' | 'up' | 'down') => {
      const state = store.getState();
      const vo = state.doc.outputs[currentOutput] as VideoOutput | undefined;
      const track = vo?.tracks.find((t) => t.id === trackId);
      // Switching type keeps a custom duration the user already dialled in;
      // only a fresh transition starts at the 500 ms default.
      const existing =
        track?.clips.find((c) => c.id === fromClipId)?.transitionOut?.durationMs ??
        track?.clips.find((c) => c.id === toClipId)?.transitionIn?.durationMs;
      const durationMs = type === 'cut' ? 0 : existing && existing > 0 ? existing : TRANSITION_DEFAULT_MS;
      const fromUpdated = state.updateClipSilent(currentOutput, trackId, fromClipId, {
        transitionOut: { type, durationMs, direction },
      });
      const toUpdated = state.updateClipSilent(currentOutput, trackId, toClipId, {
        transitionIn: { type, durationMs, direction },
      });
      setTransitionPopover(null);
      if (fromUpdated || toUpdated) store.getState().pushHistory();
    },
    [store, currentOutput],
  );

  const handleSetTransitionDuration = useCallback(
    (trackId: string, fromClipId: string, toClipId: string, durationMs: number) => {
      const state = store.getState();
      const clamped = Math.max(TRANSITION_MIN_MS, Math.min(TRANSITION_MAX_MS, Math.round(durationMs)));
      const vo = state.doc.outputs[currentOutput] as VideoOutput | undefined;
      const track = vo?.tracks.find((t) => t.id === trackId);
      const from = track?.clips.find((c) => c.id === fromClipId);
      const to = track?.clips.find((c) => c.id === toClipId);
      const fromUpdated = from?.transitionOut
        ? state.updateClipSilent(currentOutput, trackId, fromClipId, {
          transitionOut: { ...from.transitionOut, durationMs: clamped },
        })
        : false;
      const toUpdated = to?.transitionIn
        ? state.updateClipSilent(currentOutput, trackId, toClipId, {
          transitionIn: { ...to.transitionIn, durationMs: clamped },
        })
        : false;
      if (fromUpdated || toUpdated) store.getState().pushHistory();
    },
    [store, currentOutput],
  );

  const handleRenameTrack = useCallback(
    async (trackId: string) => {
      setTrackSettings(null);
      const state = store.getState();
      const vo = state.doc.outputs[currentOutput] as VideoOutput | undefined;
      const track = vo?.tracks.find((t) => t.id === trackId);
      if (!track) return;
      // promptModal resolves null on dismiss — that means "keep the old name",
      // while a submitted empty string clears back to the type label.
      const name = await promptModal.open({
        title: translate('rename_track', 'Rename track'),
        label: translate('track_name', 'Track name'),
        initialValue: track.name ?? '',
      });
      if (name === null) return;
      store.getState().renameTrack(currentOutput, trackId, name);
    },
    [store, currentOutput, promptModal, translate],
  );

  const handleDeleteTrack = useCallback(
    (trackId: string) => {
      setTrackSettings(null);
      const state = store.getState();
      if (state.selectedClip?.outputIndex === currentOutput && state.selectedClip?.trackId === trackId) {
        state.setSelectedClip(null);
      }
      store.getState().removeTrack(currentOutput, trackId);
    },
    [store, currentOutput],
  );

  const handleToggleTrackLock = useCallback(
    (trackId: string) => {
      const state = store.getState();
      const vo = state.doc.outputs[currentOutput] as VideoOutput | undefined;
      const track = vo?.tracks.find((t) => t.id === trackId);
      if (!track) return;
      state.setTrackLocked(currentOutput, trackId, !track.locked);
    },
    [store, currentOutput],
  );

  const handleToggleTrackHidden = useCallback(
    (trackId: string) => {
      const state = store.getState();
      const vo = state.doc.outputs[currentOutput] as VideoOutput | undefined;
      const track = vo?.tracks.find((t) => t.id === trackId);
      if (!track) return;
      state.setTrackHidden(currentOutput, trackId, !track.hidden);
    },
    [store, currentOutput],
  );

  // Ruler right-click: the marker within snap range of the click (if any) is
  // the menu's rename/delete target; otherwise the menu adds one there.
  const handleRulerContextMenu = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      if (!scrollRef.current) return;
      const rect = scrollRef.current.getBoundingClientRect();
      const x = e.clientX - rect.left + scrollRef.current.scrollLeft - labelWidth;
      const ms = Math.max(0, Math.min(vo?.durationMs ?? MAX_VIDEO_DURATION_MS, x / pixelsPerMs));
      const threshold = timelineSnapThresholdMs(pixelsPerMs);
      const near = (vo?.markers || []).find((m) => Math.abs(m.tMs - ms) <= threshold);
      setRulerMenu({ x: e.clientX, y: e.clientY, ms: near ? near.tMs : Math.round(ms), markerId: near?.id ?? null });
    },
    [vo, pixelsPerMs, labelWidth],
  );

  const handleRulerMenuAddMarker = useCallback(() => {
    if (!rulerMenu) return;
    store.getState().addMarker(currentOutput, rulerMenu.ms);
    setRulerMenu(null);
  }, [rulerMenu, store, currentOutput]);

  const handleRulerMenuRenameMarker = useCallback(async () => {
    if (!rulerMenu?.markerId) return;
    const markerId = rulerMenu.markerId;
    const state = store.getState();
    const vo = state.doc.outputs[currentOutput] as VideoOutput | undefined;
    const marker = vo?.markers?.find((m) => m.id === markerId);
    setRulerMenu(null);
    if (!marker) return;
    const name = await promptModal.open({
      title: translate('rename_marker', 'Rename marker'),
      label: translate('marker_name', 'Marker name'),
      initialValue: marker.name ?? '',
    });
    if (name === null) return;
    store.getState().renameMarker(currentOutput, markerId, name);
  }, [rulerMenu, store, currentOutput, promptModal, translate]);

  const handleRulerMenuDeleteMarker = useCallback(() => {
    if (!rulerMenu?.markerId) return;
    store.getState().removeMarker(currentOutput, rulerMenu.markerId);
    setRulerMenu(null);
  }, [rulerMenu, store, currentOutput]);

  const handleToggleTrackCollapsed = useCallback((trackId: string) => {
    const state = store.getState();
    const next = new Set(state.collapsedTimelineTrackIds);
    if (next.has(trackId)) next.delete(trackId);
    else next.add(trackId);
    state.setCollapsedTimelineTrackIds([...next]);
  }, [store]);

  const handleToggleAllTracks = useCallback(() => {
    if (!vo) return;
    const allCollapsed = vo.tracks.length > 0 && vo.tracks.every(
      (track) => collapsedTrackIdSet.has(track.id)
    );
    const next = new Set(store.getState().collapsedTimelineTrackIds);
    for (const track of vo.tracks) {
      if (allCollapsed) next.delete(track.id);
      else next.add(track.id);
    }
    store.getState().setCollapsedTimelineTrackIds([...next]);
  }, [collapsedTrackIdSet, store, vo]);

  const resizeTimeline = useCallback((height: number) => {
    store.getState().setTimelineHeight(clampTimelineWorkspaceHeight(height, workspaceHeight));
  }, [store, workspaceHeight]);

  const handleToggleDensity = useCallback(() => {
    if (!vo) return;
    const nextDensity = timelineDensity === 'compact' ? 'comfortable' : 'compact';
    const nextLayout = TIMELINE_DENSITY_LAYOUT[nextDensity];
    const nextHeights = timelineTrackHeights(vo.tracks, nextDensity, collapsedTrackIds);
    const currentRowsHeight = trackHeights.reduce((sum, height) => sum + height, 0)
      + layout.trackGap * trackHeights.length;
    const nextRowsHeight = nextHeights.reduce((sum, height) => sum + height, 0)
      + nextLayout.trackGap * nextHeights.length;
    resizeTimeline(store.getState().timelineHeight - currentRowsHeight + nextRowsHeight);
    store.getState().setTimelineDensity(nextDensity);
  }, [collapsedTrackIds, layout, resizeTimeline, store, timelineDensity, trackHeights, vo]);

  const handleSplitterPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      trySetPointerCapture(e.currentTarget, e.pointerId);
      const startY = e.clientY;
      const startHeight = store.getState().timelineHeight;
      const onMove = (ev: PointerEvent) => {
        resizeTimeline(startHeight + (startY - ev.clientY));
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        window.removeEventListener('blur', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
      window.addEventListener('blur', onUp);
    },
    [store, resizeTimeline],
  );

  const handleSplitterKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    const current = store.getState().timelineHeight;
    const bounds = timelineWorkspaceHeightBounds(workspaceHeight);
    const next = e.key === 'ArrowUp'
      ? current + 16
      : e.key === 'ArrowDown'
        ? current - 16
        : e.key === 'Home'
          ? bounds.min
          : e.key === 'End'
            ? bounds.max
            : undefined;
    if (next === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    resizeTimeline(next);
  }, [resizeTimeline, store, workspaceHeight]);

  const handleAddTrack = useCallback(
    (type: VideoTrack['type']) => {
      setAddTrackMenu(null);
      store.getState().addTrack(currentOutput, type);
    },
    [store, currentOutput],
  );

  const handleDuplicateClip = useCallback(() => {
    if (!clipMenu) return;
    const id = store.getState().duplicateClip(clipMenu.outputIndex, clipMenu.trackId, clipMenu.clipId);
    if (!id) {
      toaster.show(translate('no_room_to_duplicate_clip', 'No room to duplicate — the timeline is at the 180 s limit'), 'warning');
    }
    setClipMenu(null);
  }, [clipMenu, store, toaster, translate]);

  const handleCopyClips = useCallback(() => {
    store.getState().copySelectedClips();
    setClipMenu(null);
  }, [store]);

  const handleCopyClipKeyframes = useCallback(() => {
    if (!clipMenu) return;
    store.getState().copyClipKeyframes(clipMenu.outputIndex, clipMenu.trackId, clipMenu.clipId);
    setClipMenu(null);
  }, [clipMenu, store]);

  const handlePasteClipKeyframes = useCallback(() => {
    if (!clipMenu) return;
    store.getState().setSelectedClip({
      outputIndex: clipMenu.outputIndex,
      trackId: clipMenu.trackId,
      clipId: clipMenu.clipId,
    });
    store.getState().pasteClipKeyframes();
    setClipMenu(null);
  }, [clipMenu, store]);

  const handleCopyAnimation = useCallback(() => {
    if (!clipMenu) return;
    showAnimationCopyResult(copyAnimationAction(store, clipMenu, orgId), toaster, translate);
    setClipMenu(null);
  }, [clipMenu, store, orgId, toaster, translate]);

  const handlePasteAnimation = useCallback(() => {
    if (!clipMenu) return;
    showAnimationPasteResult(pasteAnimationAction(store, clipMenu, orgId), toaster, translate);
    setClipMenu(null);
  }, [clipMenu, store, orgId, toaster, translate]);

  const handleRippleDeleteClip = useCallback(() => {
    if (!clipMenu) return;
    store.getState().rippleDeleteClip(clipMenu.outputIndex, clipMenu.trackId, clipMenu.clipId);
    setClipMenu(null);
  }, [clipMenu, store]);

  const handleDeleteClips = useCallback(() => {
    if (!clipMenu) return;
    const state = store.getState();
    // Mirror the Delete key: when the menu's clip is part of a multi-selection,
    // the whole selection goes as one history step.
    const inSelection = state.selectedClips.some(
      (c) => c.trackId === clipMenu.trackId && c.clipId === clipMenu.clipId
    );
    const refs =
      inSelection && state.selectedClips.length
        ? state.selectedClips
        : [{ trackId: clipMenu.trackId, clipId: clipMenu.clipId }];
    state.removeClips(clipMenu.outputIndex, refs);
    setClipMenu(null);
  }, [clipMenu, store]);

  const handleSplitClipAtPlayhead = useCallback(() => {
    if (!clipMenu) return;
    const state = store.getState();
    const output = state.doc.outputs[clipMenu.outputIndex] as VideoOutput | undefined;
    if (canSplitClipAt(output, clipMenu.trackId, clipMenu.clipId, state.playheadMs)) {
      state.splitClip(clipMenu.outputIndex, clipMenu.trackId, clipMenu.clipId, state.playheadMs);
    }
    setClipMenu(null);
  }, [clipMenu, store]);

  const handleFreezeFrameClip = useCallback(() => {
    if (!clipMenu) return;
    handleFreezeFrame(clipMenu.trackId, clipMenu.clipId);
    setClipMenu(null);
  }, [clipMenu, handleFreezeFrame]);

  const generateVoiceover = useCallback(
    async (text: string, voiceId: string, instructions?: string, provider?: string, startMs?: number) => {
      if (!vo) return;
      // Capture the design that started this paid TTS request. The response can
      // arrive after the user opened another design, and the artifact must never
      // land in (or autosave) that design. `designSession` distinguishes
      // reloads/switches even when the id is still null (an unsaved design that
      // autosaves mid-request keeps the same session and may land).
      const originDesignId = store.getState().designId;
      const originDesignSession = store.getState().designSession;
      const stillSameDesign = () => {
        const current = store.getState();
        if (current.designSession !== originDesignSession) return false;
        return originDesignId === null || current.designId === originDesignId;
      };
      const announceSavedToFiles = () =>
        toaster.show(
          translate(
            'voiceover_saved_to_files_design_switched',
            'Voiceover saved to Files — it was not added because you switched designs'
          ),
          'warning'
        );
      try {
        const res = await postTextToSpeech(fetch, { text, voiceId, instructions, provider });
        if (!res.ok) {
          if (await isBudgetExceededResponse(res)) {
            toaster.show(
              translate(AI_BUDGET_EXCEEDED_KEY, AI_BUDGET_EXCEEDED_FALLBACK),
              'warning',
              AI_SETUP_HREF,
              translate('provider_error_open_settings', 'Open settings')
            );
            return;
          }
          toaster.show(
            await readErrorMessage(res, translate('voiceover_generation_failed', 'Voiceover generation failed')),
            'warning'
          );
          return;
        }
        const { id, path } = await res.json();
        if (!stillSameDesign()) {
          if (mountedRef.current) announceSavedToFiles();
          return;
        }
        // Landing (probe → audio track → clip at the playhead) is shared with
        // the mic-recording dialog — see addVoiceoverToTimeline. The script,
        // voice, tone instructions and provider pin ride on the clip so the
        // inspector can re-voice it in place with the same settings.
        const landed = await addVoiceoverToTimeline(store, {
          url: path,
          fileId: id,
          startMs,
          designGuard: stillSameDesign,
          voiceover: {
            script: text,
            voice: voiceId,
            ...(instructions ? { instructions } : {}),
            ...(provider ? { provider } : {}),
          },
        });
        if (!mountedRef.current) return;
        if (landed === 'design-switched') {
          announceSavedToFiles();
          return;
        }
        if (!landed) {
          // Generation SUCCEEDED and the file is in Files — only the timeline
          // landing failed, so say that instead of "generation failed".
          toaster.show(
            translate(
              'voiceover_generated_but_no_room',
              'Voiceover generated, but there is no room on the timeline — the file is in your media library'
            ),
            'warning'
          );
          return;
        }
        if (landed === 'relocated') {
          toaster.show(
            translate(
              'voiceover_relocated_no_room_at_playhead',
              'No room at the playhead — the voiceover was placed where it fits'
            ),
            'success'
          );
          return;
        }
        toaster.show(translate('voiceover_added_to_timeline', 'Voiceover added to timeline'), 'success');
      } catch {
        toaster.show(translate('voiceover_generation_failed', 'Voiceover generation failed'), 'warning');
      }
    },
    [vo, store, fetch, toaster, translate]
  );

  // Mic recording → upload as a visible media-library File (same as TTS
  // output) → land via the shared helper. A failure RETHROWS (with the
  // server's real reason) instead of toast-and-return: the record dialog only
  // closes on success, so the recording survives for a retry — closing the
  // dialog would GC the MediaRecorder blob.
  const recordVoiceover = useCallback(
    async (blob: Blob, mimeType: string) => {
      if (!vo) return;
      // Capture the design that started this upload. The upload and audio
      // probe can outlive the dialog, and the recording must never land in
      // (or autosave) a design opened in the meantime. `designSession`
      // distinguishes reloads/switches even when the id is still null.
      const originDesignId = store.getState().designId;
      const originDesignSession = store.getState().designSession;
      const stillSameDesign = () => {
        const current = store.getState();
        if (current.designSession !== originDesignSession) return false;
        return originDesignId === null || current.designId === originDesignId;
      };
      const failure = translate('voiceover_generation_failed', 'Voiceover generation failed');
      const ext = mimeType.includes('mp4') ? 'mp4' : mimeType.includes('ogg') ? 'ogg' : 'webm';
      const form = new FormData();
      form.append('file', blob, `voiceover-${Date.now()}.${ext}`);
      // The upload can finish after this timeline unmounts or switches designs,
      // suppressing its toast; the server records a persistent Files notice for
      // the uploader, matching the synchronous TTS voiceover path.
      form.append('voiceoverRecording', 'true');
      const uploadRes = await fetch('/files/upload-simple', { method: 'POST', body: form });
      if (!uploadRes.ok) {
        throw new Error(await readErrorMessage(uploadRes, failure));
      }
      const uploaded = await uploadRes.json();
      const landed = await addVoiceoverToTimeline(store, {
        url: uploaded.path,
        fileId: uploaded.id,
        designGuard: stillSameDesign,
      });
      if (landed === 'design-switched') {
        if (mountedRef.current) {
          toaster.show(
            translate(
              'voiceover_saved_to_files_design_switched',
              'Voiceover saved to Files — it was not added because you switched designs'
            ),
            'warning'
          );
        }
        return;
      }
      if (!landed) {
        // The recording uploaded fine (it is in Files) — only the landing failed.
        throw new Error(
          translate(
            'voiceover_generated_but_no_room',
            'Voiceover generated, but there is no room on the timeline — the file is in your media library'
          )
        );
      }
      if (!mountedRef.current) return;
      if (landed === 'relocated') {
        toaster.show(
          translate(
            'voiceover_relocated_no_room_at_playhead',
            'No room at the playhead — the voiceover was placed where it fits'
          ),
          'success'
        );
        return;
      }
      toaster.show(translate('voiceover_added_to_timeline', 'Voiceover added to timeline'), 'success');
    },
    [vo, store, fetch, toaster, translate]
  );

  const mediaRecorderSupported = typeof MediaRecorder !== 'undefined';

  const handleRecordVoiceover = useCallback(() => {
    if (!vo || !mediaRecorderSupported) return;
    modals.openModal({
      children: (
        <VoiceoverRecordDialog
          onClose={() => modals.closeAll()}
          onAdd={recordVoiceover}
        />
      ),
    });
  }, [vo, modals, recordVoiceover, mediaRecorderSupported]);

  const handleGenerateVoiceover = useCallback(() => {
    if (!vo) return;
    modals.openModal({
      children: (
        <VoiceoverDialog
          onClose={() => modals.closeAll()}
          onGenerate={generateVoiceover}
        />
      ),
    });
  }, [vo, modals, generateVoiceover]);

  // Write a batch of caption clips into the output's caption track (creating
  // it when absent) as ONE guarded undo step — per-clip addClip would push a
  // history entry per phrase.
  const commitCaptionClips = useCallback(
    (clips: VideoClip[]) => commitCaptionOutput(store, currentOutput, clips),
    [store, currentOutput],
  );

  const handleGenerateCaptions = useCallback(async () => {
    if (!vo) return;
    setCaptionsMenu(null);
    // Audio-bearing clips: every audio clip with a source, plus video clips
    // whose own audio is audible (an unset volume defaults to 1, matching the
    // preview engine). Freeze (speed:0) clips hold one frame — no advancing
    // audio to transcribe.
    const audioBearing = vo.tracks.flatMap((t) =>
      t.clips.filter(
        (c) =>
          !!c.src &&
          c.speed !== 0 &&
          (t.type === 'audio' || (t.type === 'video' && (c.volume ?? 1) > 0))
      )
    );
    if (audioBearing.length === 0) {
      toaster.show(translate('no_audio_clips_to_transcribe', 'No audio clips to transcribe'), 'warning');
      return;
    }
    // A selected audio-bearing clip narrows the batch to just that clip.
    const selected =
      selectedClip?.outputIndex === currentOutput
        ? audioBearing.find((c) => c.id === selectedClip.clipId)
        : undefined;
    const targets = selected ? [selected] : audioBearing;

    const captions: VideoClip[] = [];
    let failed = 0;
    let silent = 0;
    const defaults = captionClipDefaults(vo);
    for (const clip of targets) {
      // A clip that fails (or has no speech) is skipped — the batch continues.
      try {
        const res = await fetch('/media/speech-to-text-words', {
          method: 'POST',
          body: JSON.stringify({ audioUrl: clip.src }),
        });
        if (!res.ok) {
          failed++;
          continue;
        }
        const { words } = (await res.json()) as { words?: TranscribedWord[] };
        if (!words?.length) {
          silent++;
          continue;
        }
        // Speech-to-text timings cover the FULL source; the mapping re-bases
        // them for the clip's trim-in and speed and offsets by its startMs.
        for (const phrase of mapTranscriptionToCaptionPhrases(words, clip, vo.durationMs)) {
          captions.push({
            id: genId(),
            startMs: phrase.startMs,
            endMs: phrase.endMs,
            text: phrase.text,
            words: phrase.words,
            ...defaults,
          } as VideoClip);
        }
      } catch {
        failed++;
      }
      if (!mountedRef.current) return;
    }

    if (!captions.length) {
      toaster.show(
        failed > 0
          ? translate('caption_generation_failed', 'Caption generation failed')
          : translate('no_speech_detected', 'No speech detected'),
        'warning'
      );
      return;
    }
    if (!commitCaptionClips(captions)) return;
    if (failed > 0 || silent > 0) {
      toaster.show(
        translate('some_clips_could_not_be_transcribed', 'Captions added — some clips could not be transcribed'),
        'warning'
      );
      return;
    }
    toaster.show(translate('captions_added_to_timeline', 'Captions added to timeline'), 'success');
  }, [vo, currentOutput, fetch, toaster, translate, selectedClip, commitCaptionClips]);

  const handleImportCaptions = useCallback(() => {
    setCaptionsMenu(null);
    captionFileRef.current?.click();
  }, []);

  const handleCaptionFilePicked = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      // Reset so re-picking the same file fires onChange again.
      e.target.value = '';
      if (!file || !vo) return;
      const cues = parseSubtitles(await file.text());
      if (!cues.length) {
        toaster.show(translate('no_captions_found_in_file', 'No captions found in that file'), 'warning');
        return;
      }
      const { clips, skipped } = cuesToCaptionClips(cues, vo, genId);
      if (!clips.length) {
        toaster.show(
          translate('cues_beyond_composition_end', 'All cues start past the end of the composition'),
          'warning'
        );
        return;
      }
      if (!commitCaptionClips(clips)) return;
      toaster.show(translate('captions_imported', 'Captions imported'), 'success');
      if (skipped > 0) {
        toaster.show(
          translate('some_cues_skipped_beyond_end', 'Some cues start past the end of the composition and were skipped'),
          'warning'
        );
      }
    },
    [vo, toaster, translate, commitCaptionClips],
  );

  const hasCaptionClips = useMemo(
    () => !!vo && vo.tracks.some((t) => t.type === 'caption' && t.clips.length > 0),
    [vo],
  );

  const handleExportCaptions = useCallback(() => {
    setCaptionsMenu(null);
    if (!vo) return;
    const clips = vo.tracks
      .filter((t) => t.type === 'caption')
      .flatMap((t) => t.clips);
    if (!clips.length) return;
    const blob = new Blob([serializeSrt(clips)], { type: 'text/srt' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${store.getState().designName || 'captions'}.srt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }, [vo, store]);

  const landOrPoll = useCallback(async (
    type: 'video' | 'audio',
    idOrUrl: string | false,
    fileId?: string,
    details?: Pick<CompactStudioResult, 'fileType' | 'metadata'>
  ) => {
    // Capture the design that initiated this job. A long render can outlive a
    // design switch, and the landing callback must never write A's artifact
    // into B. `designSession` distinguishes reloads/switches even when the id
    // is still null (an unsaved design that autosaves mid-render keeps the
    // same session and is allowed to land).
    const originDesignId = store.getState().designId;
    const originDesignSession = store.getState().designSession;
    const stillSameDesign = () => {
      const current = store.getState();
      if (current.designSession !== originDesignSession) return false;
      return originDesignId === null || current.designId === originDesignId;
    };
    // A real job id (not a direct artifact URL) is persisted on the landed
    // clip, so re-landing the same job — from a remount re-attach or a second
    // session's poll — is idempotent instead of inserting a duplicate.
    const jobId =
      typeof idOrUrl === 'string' && !isArtifactPath(idOrUrl) ? idOrUrl : undefined;
    // Generated clips land at the playhead. Seek/select the result so it is
    // visibly on the canvas instead of looking like nothing happened.
    const landAndReveal = async (
      url: string,
      landedFileId?: string,
      fileType?: string | null,
      metadata?: CompactStudioResult['metadata']
    ): Promise<number | false> => {
      if (!stillSameDesign()) return false;
      // A legacy or provider-specific video-operation job can complete with an
      // image artifact — land it as an image clip, not a video clip that can't
      // decode. addImageClipToTimeline places at the playhead and selects the
      // clip itself.
      if (type === 'video' && fileType === 'image') {
        const clipId = addImageClipToTimeline(store, {
          url,
          fileId: landedFileId,
          width: metadata?.dimensions?.width,
          height: metadata?.dimensions?.height,
          jobId,
        });
        if (!clipId) {
          toaster.show(
            translate('generated_clip_couldnt_be_placed', "The generated clip couldn't be placed on the timeline — find it in your media library."),
            'warning'
          );
          return false;
        }
        const output = store.getState().doc.outputs[store.getState().currentOutput] as VideoOutput;
        return output.tracks.flatMap((track) => track.clips).find((clip) => clip.id === clipId)?.startMs ?? false;
      }
      const landed = await addMediaToTimeline(store, {
        type,
        url,
        fileId: landedFileId,
        width: metadata?.dimensions?.width,
        height: metadata?.dimensions?.height,
        durationMs: metadata?.durationMs,
        jobId,
        isStillValid: stillSameDesign,
      });
      if (landed?.probeFailed) {
        toaster.show(
          translate('couldnt_read_video_metadata', "Couldn't read the video's metadata — placed with fallback timing or sizing"),
          'warning'
        );
      }
      if (landed) {
        store.getState().setPlayhead(landed.startMs);
        store.getState().setSelectedClip({
          outputIndex: landed.outputIndex,
          trackId: landed.trackId,
          clipId: landed.clipId,
        });
        return landed.startMs;
      }
      // addClip rejected the insert — the asset itself is safe in Files (the
      // job lifecycle landed it there), so say where it went instead of
      // staying silent.
      toaster.show(
        translate('generated_clip_couldnt_be_placed', "The generated clip couldn't be placed on the timeline — find it in your media library."),
        'warning'
      );
      return false;
    };
    if (idOrUrl === false) {
      toaster.show(translate('generation_was_blocked_or_returned_empty', 'Generation was blocked or returned empty.'), 'warning');
      return false;
    }
    // This job already landed in this document — a peer's insert can arrive
    // through collaboration before our poll finishes. Nothing left to do.
    if (jobId && findClipByJobId(store, jobId)) return false;
    if (isArtifactPath(idOrUrl)) {
      return landAndReveal(idOrUrl, fileId, details?.fileType, details?.metadata);
    }
    let outcome: JobPollOutcome;
    try {
      outcome = await pollMediaJobArtifact({
        jobId: idOrUrl,
        fetch,
        isMounted: () => mountedRef.current,
        messages: {
          checkFailed: translate('failed_to_check_job_status', 'Failed to check job status'),
          noArtifact: translate('job_completed_but_no_artifact', 'Job completed but no artifact'),
          generationFailed: translate('generation_failed', 'Generation failed'),
        },
      });
    } catch (e) {
      if (mountedRef.current) toaster.show((e as Error).message, 'warning');
      return false;
    }
    if (outcome.kind === 'unmounted') return false;
    if (outcome.kind === 'timeout') {
      // The job may still finish server-side — deep-link the render queue
      // (it re-lists and polls recent jobs) instead of a dead-end toast.
      if (mountedRef.current) toaster.show(
        translate('generation_timed_out', 'Generation timed out'),
        'warning',
        `/media/queue?job=${idOrUrl}`,
        translate('media_queue_view_job', 'View in queue')
      );
      return false;
    }
    return landAndReveal(outcome.url, outcome.fileId ?? undefined, outcome.fileType, outcome.metadata);
  }, [fetch, store, toaster, translate]);

  // Resume a target-based transform (upscale / background removal /
  // video-to-video / segment regenerate) into the clip it originally belonged
  // to. This never inserts: a missing target means the job is ignored.
  const resumeTargetJob = useCallback(async (
    jobId: string,
    target: TimelineDesignTarget,
  ) => {
    const originDesignId = store.getState().designId;
    const originDesignSession = store.getState().designSession;
    const stillSameDesign = () => {
      const current = store.getState();
      if (current.designSession !== originDesignSession) return false;
      return originDesignId === null || current.designId === originDesignId;
    };
    // A resumed transform must not overwrite media the user replaced after the
    // reload, before this remount, nor an older job landing after a newer one
    // on the same clip. Require the clip to still match the source recorded on
    // the job, then use the same operation/source guards as the live path.
    const before = clipAt(store, target);
    if (!before?.src) return;
    if (!timelineTargetSourceMatches(target, before)) return;
    const operation = beginClipMediaOperation(store, target);
    const resultIsCurrent = () =>
      stillSameDesign() &&
      clipMediaOperationIsLatest(store, target, operation) &&
      clipMediaSourceMatches(before, clipAt(store, target));
    let outcome: JobPollOutcome;
    try {
      outcome = await pollMediaJobArtifact({
        jobId,
        fetch,
        isMounted: () => mountedRef.current,
        messages: {
          checkFailed: translate('failed_to_check_job_status', 'Failed to check job status'),
          noArtifact: translate('job_completed_but_no_artifact', 'Job completed but no artifact'),
          generationFailed: translate('generation_failed', 'Generation failed'),
        },
      });
    } catch (e) {
      if (mountedRef.current && stillSameDesign()) {
        toaster.show((e as Error).message, 'warning');
      }
      return;
    }
    if (outcome.kind !== 'completed' || !mountedRef.current || !resultIsCurrent()) {
      return;
    }
    const current = store.getState();
    const output = current.doc.outputs[target.outputIndex] as VideoOutput | undefined;
    const clip = output?.tracks
      .find((track) => track.id === target.trackId)
      ?.clips.find((candidate) => candidate.id === target.clipId);
    if (!clip) return;

    let endMs: number | undefined;
    if (target.kind === 'segment') {
      const { durationMs } = await probeVideoMetadata(outcome.url);
      // The probe is async — re-check the design and the clip's source before
      // touching the store.
      if (!mountedRef.current || !resultIsCurrent()) return;
      endMs = clip.startMs + durationMs;
      if (endMs > (output?.durationMs ?? 0)) {
        current.setVideoDuration(target.outputIndex, endMs);
      }
    }
    const updated = current.updateClipSilent(
      target.outputIndex,
      target.trackId,
      target.clipId,
      {
        src: outcome.url,
        fileId: undefined,
        ...(endMs !== undefined ? { trimInMs: 0, endMs } : {}),
      }
    );
    if (updated) current.pushHistory();
  }, [fetch, store, toaster, translate]);

  // In-flight generations used to be lost on a designer remount: the server
  // lifecycle finished them (the artifact surfaced in Files later) but the
  // timeline never re-attached its poll loop, so the user only saw the error
  // toast. On mount (and on design switch), adopt only the still-running jobs
  // owned by THIS design: inserts land at the playhead, target transforms
  // resume into their original clip. Org-scoped jobs without a design id are
  // deliberately ignored.
  const reattachedDesignRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isVideo || !currentDesignId) return;
    if (reattachedDesignRef.current === currentDesignId) return;
    reattachedDesignRef.current = currentDesignId;
    (async () => {
      const load = async (status: 'pending' | 'processing'): Promise<TimelineJobRow[]> => {
        const res = await fetch(
          `/dashboard/media-jobs?designId=${encodeURIComponent(currentDesignId)}&status=${status}&limit=100`
        );
        if (!res.ok) return [];
        const data = await res.json();
        return Array.isArray(data?.jobs) ? (data.jobs as TimelineJobRow[]) : [];
      };
      let jobs: TimelineJobRow[];
      try {
        const [pending, processing] = await Promise.all([
          load('pending'),
          load('processing'),
        ]);
        jobs = [...pending, ...processing];
      } catch {
        return;
      }
      if (!mountedRef.current) return;
      // The user may have switched designs while the list was loading.
      if (store.getState().designId !== currentDesignId) return;
      for (const plan of planTimelineReattach(jobs, currentDesignId)) {
        if (plan.mode === 'insert') {
          // The clip may already be here: this session's own live poll landed
          // it, or a collaborator's insert arrived through Yjs while this
          // design was loading. Insertion is idempotent per job id anyway;
          // skipping the poll avoids a redundant duplicate completion.
          if (findClipByJobId(store, plan.jobId)) continue;
          void landOrPoll(plan.type, plan.jobId);
        } else {
          void resumeTargetJob(plan.jobId, plan.target);
        }
      }
    })();
  }, [isVideo, currentDesignId, fetch, store, landOrPoll, resumeTargetJob]);

  const runClipTransform = useCallback(async (
    endpoint: string,
    body: Record<string, unknown>,
    clearMenu = true
  ) => {
    if (!clipMenu) return;
    try {
      // Shared with the clip Inspector's AI actions — both surfaces run the
      // same request/poll/land path (clip-transform.ts).
      await runClipTransformRequest({
        store,
        target: clipMenu,
        endpoint,
        body,
        fetch,
        translate,
        toaster,
        isMounted: () => mountedRef.current,
      });
    } finally {
      if (clearMenu && mountedRef.current) setClipMenu(null);
    }
  }, [clipMenu, fetch, store, toaster, translate]);

  /**
   * Trim-aware AI regenerate: split the clip around the chosen window (each
   * split is its own undo step), POST the source-time bounds to
   * /media/video-segment-transform, then swap the middle segment's src to the
   * transformed artifact on completion (a second undo step). The middle clip's
   * endMs is reset to the probed result duration — when it differs from the
   * segment span, nothing ripple-shifts: later clips stay put, so a longer
   * result overlaps them and a shorter one leaves a gap (and the output
   * duration grows if the segment now runs past it).
   */
  const runSegmentTransform = useCallback(async (
    menu: { outputIndex: number; trackId: string; clipId: string },
    window: SegmentWindow,
    prompt: string
  ) => {
    const state = store.getState();
    const originDesignId = state.designId;
    const originDesignSession = state.designSession;
    const stillSameDesign = () => {
      const current = store.getState();
      if (current.designSession !== originDesignSession) return false;
      return originDesignId === null || current.designId === originDesignId;
    };
    const vo = state.doc.outputs[menu.outputIndex] as VideoOutput;
    const track = vo.tracks.find((t) => t.id === menu.trackId);
    const clip = track?.clips.find((c) => c.id === menu.clipId);
    if (!clip?.src) {
      toaster.show(translate('clip_has_no_source', 'Selected clip has no source'), 'warning');
      return;
    }
    const clipDurationMs = clip.endMs - clip.startMs;
    const wholeClip = isWholeClipWindow(window, clipDurationMs);
    const trim = segmentSourceTrim(clip, window);
    const plan = planSegmentSplits(clip, window);

    let targetClipId = menu.clipId;
    if (!wholeClip) {
      // Split at the start bound first: splitClip re-ids both halves, so the
      // end split must target the freshly-read right part.
      if (plan.startSplitMs !== null) {
        state.splitClip(menu.outputIndex, menu.trackId, menu.clipId, plan.startSplitMs);
      }
      if (plan.endSplitMs !== null) {
        const t1 = (store.getState().doc.outputs[menu.outputIndex] as VideoOutput).tracks
          .find((t) => t.id === menu.trackId);
        const right = plan.startSplitMs !== null
          ? t1?.clips.find((c) => c.startMs === plan.startSplitMs)
          : t1?.clips.find((c) => c.id === menu.clipId);
        if (right) {
          store.getState().splitClip(menu.outputIndex, menu.trackId, right.id, plan.endSplitMs);
        }
      }
      const t2 = (store.getState().doc.outputs[menu.outputIndex] as VideoOutput).tracks
        .find((t) => t.id === menu.trackId);
      const middleId = t2 ? findMiddleClipId(t2.clips, plan) : null;
      if (!middleId) {
        toaster.show(translate('segment_isolate_failed', 'Could not isolate the segment'), 'warning');
        return;
      }
      targetClipId = middleId;
    }

    // Remember the media this request started from. Both the whole-clip and
    // segment paths must refuse a late artifact after the target was replaced
    // or another transform superseded this one.
    const target = {
      outputIndex: menu.outputIndex,
      trackId: menu.trackId,
      clipId: targetClipId,
    };
    const before = clipAt(store, target);
    if (!before) return;
    const operation = beginClipMediaOperation(store, target);
    const designSession = store.getState().designSession;
    const finish = (artifactUrl: string) => landClipTransformArtifact({
      store,
      target,
      before,
      operation,
      designSession,
      artifactUrl,
      wholeClip,
      probe: probeVideoMetadata,
      isMounted: () => mountedRef.current,
      isStillSameDesign: stillSameDesign,
    });

    try {
      const res = await fetch(
        wholeClip ? '/media/video-to-video' : '/media/video-segment-transform',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...(wholeClip
              ? { videoUrl: clip.src, prompt }
              : { videoUrl: clip.src, prompt, trimStartMs: trim.trimStartMs, trimEndMs: trim.trimEndMs }),
            ...(state.designId
              ? {
                  designId: state.designId,
                  designTarget: {
                    kind: wholeClip ? 'clip' : 'segment',
                    outputIndex: menu.outputIndex,
                    trackId: menu.trackId,
                    clipId: targetClipId,
                    ...timelineTargetSourceFields(before),
                  },
                }
              : {}),
          }),
        }
      );
      if (!res.ok) throw new Error(translate('transform_failed', 'Transform failed'));
      const { id } = await res.json();
      if (isArtifactPath(id)) {
        await finish(id);
        return;
      }
      let polls = 0;
      while (polls < JOB_MAX_POLLS) {
        if (!mountedRef.current) return; // timeline unmounted — stop polling
        const jobRes = await fetch(`/media/jobs/${id}`);
        if (!jobRes.ok) throw new Error(translate('failed_to_check_transform_status', 'Failed to check transform status'));
        const job = await jobRes.json();
        if (job.status === 'completed') {
          if (!job.artifactUrl) throw new Error(translate('no_artifact', 'No artifact'));
          await finish(job.artifactUrl);
          break;
        }
        if (job.status === 'failed') {
          throw new Error(presentJobError(translate, job.error, 'transform_failed', 'Transform failed').message);
        }
        polls++;
        await new Promise((r) => setTimeout(r, JOB_POLL_INTERVAL_MS));
      }
    } catch (e) {
      if (mountedRef.current) toaster.show((e as Error).message || translate('transform_failed', 'Transform failed'), 'warning');
    }
  }, [store, fetch, toaster, translate]);

  const handleRegenerateSegment = useCallback(() => {
    if (!clipMenu) return;
    const state = store.getState();
    const vo = state.doc.outputs[clipMenu.outputIndex] as VideoOutput;
    const track = vo.tracks.find((t) => t.id === clipMenu.trackId);
    const clip = track?.clips.find((c) => c.id === clipMenu.clipId);
    if (!clip?.src) return;
    const menu = { outputIndex: clipMenu.outputIndex, trackId: clipMenu.trackId, clipId: clipMenu.clipId };
    const clipDurationMs = clip.endMs - clip.startMs;
    const playheadOffset = Math.max(0, Math.min(store.getState().playheadMs - clip.startMs, clipDurationMs));
    const def = defaultSegmentWindow(clipDurationMs, playheadOffset);
    setClipMenu(null);
    modals.openModal({
      title: translate('regenerate_segment_with_ai', 'Regenerate segment with AI'),
      children: (
        <SegmentRegenerateDialog
          clipDurationMs={clipDurationMs}
          defaultStartMs={def.startMs}
          defaultEndMs={def.endMs}
          onClose={() => modals.closeAll()}
          onConfirm={(window, prompt) => runSegmentTransform(menu, window, prompt)}
        />
      ),
    });
  }, [clipMenu, store, modals, translate, runSegmentTransform]);

  const handleGenerateVideo = useCallback(() => {
    modals.openModal({
      title: translate('ai_video_label', 'AI Video'),
      children: (
        <AiVideoDialog
          fetch={fetch}
          toaster={toaster}
          selectedImageSrc={selectedImageSrc}
          designId={currentDesignId}
          onResult={landOrPoll}
          onGenerateVoiceover={generateVoiceover}
          outputWidth={vo?.width}
          outputHeight={vo?.height}
          initialCharacterReferences={store.getState().doc.characterReferences ?? []}
          onCharacterReferencesChange={(references) => store.getState().setCharacterReferences(references)}
        />
      ),
    });
  }, [modals, store, fetch, toaster, selectedImageSrc, currentDesignId, landOrPoll, generateVoiceover, translate, vo?.width, vo?.height]);

  const handleGenerateMusic = useCallback(() => {
    modals.openModal({
      title: translate('generate_music_modal', 'Generate Music'),
      children: (
        <MusicDialog
          fetch={fetch}
          toaster={toaster}
          designId={currentDesignId}
          onResult={landOrPoll}
        />
      ),
    });
  }, [modals, fetch, toaster, currentDesignId, landOrPoll, translate]);

  const handleGenerateAvatar = useCallback(() => {
    modals.openModal({
      title: translate('generate_avatar_video_modal', 'Generate Avatar Video'),
      children: (
        <AvatarDialog
          fetch={fetch}
          toaster={toaster}
          selectedImageSrc={selectedImageSrc}
          designId={currentDesignId}
          onResult={landOrPoll}
        />
      ),
    });
  }, [modals, fetch, toaster, selectedImageSrc, currentDesignId, landOrPoll, translate]);

  const handleGenerateSlideshow = useCallback(() => {
    modals.openModal({
      title: translate('generate_slideshow_modal', 'Generate Slideshow'),
      children: (
        <SlideshowDialog
          fetch={fetch}
          toaster={toaster}
          designId={currentDesignId}
          onResult={landOrPoll}
          outputWidth={vo?.width}
          outputHeight={vo?.height}
        />
      ),
    });
  }, [modals, fetch, toaster, currentDesignId, landOrPoll, translate, vo?.width, vo?.height]);

  /**
   * Open a dialog the Tools menu asked for.
   *
   * The menu can't reach these handlers — they close over `landOrPoll`, which
   * lands a finished asset on a track — so it names what it wants on the store
   * and this clears the request once it has been served.
   */
  const generateRequest = store((s) => s.generateRequest);
  const openRequested = useRef<((kind: string) => void) | null>(null);
  // Writing the ref in an effect rather than during render is what
  // react-hooks/refs requires (same pattern as canvas.tsx's penDraftRef).
  useEffect(() => {
    openRequested.current = (kind: string) => {
      if (kind === 'video') handleGenerateVideo();
      else if (kind === 'music') handleGenerateMusic();
      else if (kind === 'voiceover') handleGenerateVoiceover();
      else if (kind === 'record-voiceover') handleRecordVoiceover();
    };
  }, [handleGenerateVideo, handleGenerateMusic, handleGenerateVoiceover, handleRecordVoiceover]);
  useEffect(() => {
    if (!generateRequest) return;
    openRequested.current?.(generateRequest);
    store.getState().requestGenerate(null);
  }, [generateRequest, store]);

  if (!isVideo || !vo) {
    return null;
  }
  const allTracksCollapsed = vo.tracks.length > 0 && vo.tracks.every(
    (track) => collapsedTrackIdSet.has(track.id)
  );
  // Keep the transition popover inside the viewport when its handle sits near
  // the bottom of a tall timeline; the popover grows further once a transition
  // with duration/direction controls is selected.
  const transitionPopoverTop = transitionPopover
    ? Math.min(transitionPopover.y + 8, Math.max(8, window.innerHeight - 320))
    : 0;

  return (
    <div
      ref={timelineRootRef}
      className="shrink-0 border-t border-studioBorder bg-newBgColorInner flex flex-col"
      role="toolbar"
      tabIndex={0}
      aria-label={translate('video_timeline', 'Video timeline')}
      aria-disabled={vo.frozen === true}
      onKeyDown={handleKeyDown}
    >
      {/* Height splitter — drag to resize the timeline panel (persisted). */}
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label={translate('resize_timeline', 'Resize timeline')}
        aria-valuemin={MIN_TIMELINE_HEIGHT}
        aria-valuemax={heightBounds.max}
        aria-valuenow={timelineHeight}
        tabIndex={0} // eslint-disable-line jsx-a11y/no-noninteractive-tabindex
        className={`${timelineCollapsed ? 'hidden' : ''} mobile:hidden h-2 shrink-0 cursor-row-resize touch-none bg-studioBorder/40 hover:bg-designerAccent/60 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent`}
        onPointerDown={handleSplitterPointerDown}
        onKeyDown={handleSplitterKeyDown}
      />
      {/* Caption import picker — opened from the Captions menu. */}
      <input
        ref={captionFileRef}
        type="file"
        accept=".srt,.vtt"
        className="hidden"
        tabIndex={-1}
        aria-hidden="true"
        onChange={handleCaptionFilePicked}
      />
      <div className="flex items-center gap-2 px-3 py-1.5 border-b border-studioBorder mobile:flex-wrap">
        <button
          onClick={handlePlayPause}
          className="w-7 h-7 flex items-center justify-center rounded-sm text-textColor hover:bg-studioBorder/30 text-[13px]"
          title={isPlaying ? translate('pause', 'Pause') : translate('play', 'Play')}
          aria-label={isPlaying ? translate('pause', 'Pause') : translate('play', 'Play')}
        >
          {isPlaying ? '⏸' : '▶'}
        </button>
        <button
          onClick={() => setLoopPlayback((v) => !v)}
          aria-pressed={loopPlayback}
          className={`w-7 h-7 flex items-center justify-center rounded-sm text-[13px] ${
            loopPlayback ? 'bg-designerAccent/20 text-textColor' : 'text-textColor/60 hover:text-textColor hover:bg-studioBorder/30'
          }`}
          title={translate('loop_playback', 'Loop playback')}
          aria-label={translate('loop_playback', 'Loop playback')}
        >
          🔁
        </button>
        <PlayheadTimecode store={store} />
        <span className="text-[11px] text-textColor/40">
          / {formatTime(vo.durationMs)}
        </span>
        {vo.frozen === true && (
          <span className="text-[11px] text-textColor/60">
            {translate('designer_frozen_read_only', 'This format is frozen. Unfreeze it to edit.')}
          </span>
        )}
        <TimelineTransportControls store={store} outputIndex={currentOutput} />
        <button
          type="button"
          onClick={() => store.getState().setTimelineCollapsed(!timelineCollapsed)}
          aria-expanded={!timelineCollapsed}
          aria-label={timelineCollapsed ? translate('expand_timeline', 'Expand timeline') : translate('collapse_timeline', 'Collapse timeline')}
          title={timelineCollapsed ? translate('expand_timeline', 'Expand timeline') : translate('collapse_timeline', 'Collapse timeline')}
          className="w-8 h-8 flex items-center justify-center rounded-sm text-textColor hover:bg-studioBorder/30"
        >
          {timelineCollapsed ? '⌃' : '⌄'}
        </button>
        <button
          type="button"
          onClick={handleToggleDensity}
          aria-pressed={timelineDensity === 'compact'}
          aria-label={translate('compact_tracks', 'Compact tracks')}
          title={translate('compact_tracks', 'Compact tracks')}
          className={`px-2 h-8 rounded-sm text-[10px] ${timelineDensity === 'compact' ? 'bg-designerAccent/20 text-textColor' : 'text-textColor/60 hover:text-textColor hover:bg-studioBorder/30'}`}
        >
          {translate('compact', 'Compact')}
        </button>
        <button
          type="button"
          onClick={handleToggleAllTracks}
          aria-label={allTracksCollapsed
            ? translate('expand_all_tracks', 'Expand all tracks')
            : translate('collapse_all_tracks', 'Collapse all tracks')}
          title={allTracksCollapsed
            ? translate('expand_all_tracks', 'Expand all tracks')
            : translate('collapse_all_tracks', 'Collapse all tracks')}
          className="px-2 h-8 rounded-sm text-[10px] text-textColor/60 hover:text-textColor hover:bg-studioBorder/30"
        >
          {allTracksCollapsed ? translate('expand_all', 'Expand all') : translate('collapse_all', 'Collapse all')}
        </button>
        <div className="flex-1" />
        <button
          type="button"
          onClick={() => {
            store.getState().setTimelineCollapsed(false);
            handleZoomToFit();
          }}
          className="hidden mobile:flex w-8 h-8 items-center justify-center rounded-sm text-textColor/70 hover:bg-studioBorder/30 hover:text-textColor"
          title={translate('zoom_to_fit', 'Zoom to fit')}
          aria-label={translate('zoom_to_fit', 'Zoom to fit')}
        >
          ⛶
        </button>
        <div className="contents mobile:hidden">
        <button
          onClick={() => store.getState().setTimelineSnap(!timelineSnap)}
          aria-pressed={timelineSnap}
          className={`w-6 h-6 flex items-center justify-center rounded-sm text-[12px] ${
            timelineSnap ? 'bg-designerAccent/20 text-textColor' : 'text-textColor/60 hover:text-textColor hover:bg-studioBorder/30'
          }`}
          title={translate('toggle_snapping', 'Snapping')}
          aria-label={translate('toggle_snapping', 'Snapping')}
        >
          🧲
        </button>
        <button
          onClick={handleZoomToFit}
          className="w-6 h-6 flex items-center justify-center rounded-sm text-textColor/60 hover:text-textColor text-[12px]"
          title={translate('zoom_to_fit', 'Zoom to fit')}
          aria-label={translate('zoom_to_fit', 'Zoom to fit')}
        >
          ⛶
        </button>
        <FullscreenButton className="w-6 h-6 flex items-center justify-center rounded-sm text-textColor/60 hover:text-textColor focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent shrink-0" />
        <button
          onClick={handleZoomOut}
          className="w-6 h-6 flex items-center justify-center rounded-sm text-textColor/60 hover:text-textColor text-[13px]"
          title={translate('zoom_out', 'Zoom out')}
          aria-label={translate('zoom_out', 'Zoom out')}
        >
          &#x2212;
        </button>
        <button
          onClick={handleZoomIn}
          className="w-6 h-6 flex items-center justify-center rounded-sm text-textColor/60 hover:text-textColor text-[13px]"
          title={translate('zoom_in', 'Zoom in')}
          aria-label={translate('zoom_in', 'Zoom in')}
        >
          +
        </button>
        {/* Keyframe lane under the tracks — one row per animated property of
            the selected clip. Editor-only view state, never persisted. */}
        <button
          onClick={() => setKeyframeLaneOpen((v) => !v)}
          aria-pressed={keyframeLaneOpen}
          className={`w-6 h-6 flex items-center justify-center rounded-sm text-[11px] ${
            keyframeLaneOpen
              ? 'bg-designerAccent/20 text-textColor'
              : 'text-textColor/60 hover:text-textColor hover:bg-studioBorder/30'
          }`}
          title={translate('toggle_keyframe_lane', 'Keyframe lane')}
          aria-label={translate('toggle_keyframe_lane', 'Keyframe lane')}
        >
          ◇
        </button>
        <button
          onClick={(e) => {
            const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
            setAddTrackMenu({ x: rect.left + rect.width / 2, y: rect.bottom });
          }}
          className="px-2 py-0.5 rounded-sm text-[10px] border border-studioBorder text-textColor/60 hover:text-textColor"
          title={translate('add_track', 'Add track')}
          aria-haspopup="menu"
          aria-expanded={!!addTrackMenu}
        >
          {translate('plus_track', '+ Track')}
        </button>
        <button
          onClick={handleGenerateVoiceover}
          disabled={!ttsAvailable}
          className="px-2 py-0.5 rounded-sm text-[10px] border border-studioBorder text-textColor/60 hover:text-textColor disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:text-textColor/60"
          title={
            ttsAvailable
              ? translate('generate_ai_voiceover', 'Generate AI voiceover')
              : translate('configure_a_text_to_speech_provider_in_settings_media', 'Configure a text-to-speech provider in Settings → Media')
          }
        >
          {translate('voiceover', 'Voiceover')}
        </button>
        {/* Mic recording is browser-capability-gated only — no provider needed,
            unlike the TTS button above. */}
        <button
          onClick={handleRecordVoiceover}
          disabled={!mediaRecorderSupported}
          className="px-2 py-0.5 rounded-sm text-[10px] border border-studioBorder text-textColor/60 hover:text-textColor disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:text-textColor/60"
          title={
            mediaRecorderSupported
              ? translate('record_voiceover_title', 'Record a voiceover with your microphone')
              : translate('recording_not_supported', 'Recording is not supported in this browser')
          }
        >
          {translate('record_voiceover', '● Record')}
        </button>
        <button
          onClick={(e) => {
            const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
            setCaptionsMenu({ x: rect.left + rect.width / 2, y: rect.bottom });
          }}
          className="px-2 py-0.5 rounded-sm text-[10px] border border-studioBorder text-textColor/60 hover:text-textColor"
          title={translate('caption_options', 'Auto-generate, import or export captions')}
          aria-haspopup="menu"
          aria-expanded={!!captionsMenu}
        >
          {translate('captions', 'Captions')}
        </button>
        <button
          onClick={handleGenerateVideo}
          disabled={!textToVideoAvailable && !imageToVideoAvailable}
          className="px-2 py-0.5 rounded-sm text-[10px] border border-studioBorder text-textColor/60 hover:text-textColor disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:text-textColor/60"
          title={
            textToVideoAvailable || imageToVideoAvailable
              ? translate('generate_ai_video_from_a_prompt_or_selected_image', 'Generate AI video from a prompt (or selected image)')
              : tool('text-to-video')?.reason ||
                tool('image-to-video')?.reason ||
                translate('configure_a_video_provider_in_settings_media', 'Configure a video provider in Settings → Media')
          }
        >
          {translate('ai_video_label', 'AI Video')}
        </button>
        <button
          onClick={handleGenerateMusic}
          disabled={!textToMusicAvailable}
          className="px-2 py-0.5 rounded-sm text-[10px] border border-studioBorder text-textColor/60 hover:text-textColor disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:text-textColor/60"
          title={
            textToMusicAvailable
              ? translate('generate_ai_music', 'Generate AI music')
              : tool('text-to-music')?.reason ||
                translate('configure_a_music_provider_in_settings_media', 'Configure a music provider in Settings → Media')
          }
        >
          {translate('music', 'Music')}
        </button>
        <button
          onClick={handleGenerateAvatar}
          disabled={!videoAvatarAvailable}
          className="px-2 py-0.5 rounded-sm text-[10px] border border-studioBorder text-textColor/60 hover:text-textColor disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:text-textColor/60"
          title={
            videoAvatarAvailable
              ? translate('generate_avatar_video_hint', 'Generate avatar video')
              : tool('video-avatar')?.reason ||
                translate('configure_an_avatar_provider_in_settings_media', 'Configure an avatar provider in Settings → Media')
          }
        >
          {translate('avatar', 'Avatar')}
        </button>
        <button
          onClick={handleGenerateSlideshow}
          disabled={!imageSlideAvailable}
          className="px-2 py-0.5 rounded-sm text-[10px] border border-studioBorder text-textColor/60 hover:text-textColor disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:text-textColor/60"
          title={
            imageSlideAvailable
              ? translate('generate_slideshow_from_prompt_images', 'Generate slideshow from prompt + images')
              : tool('image-slide')?.reason ||
                translate('configure_a_slideshow_provider_in_settings_media', 'Configure a slideshow provider in Settings → Media')
          }
        >
          {translate('slideshow', 'Slideshow')}
        </button>
        </div>
      </div>

      <div
        ref={scrollRef}
        role="region"
        aria-label={translate('timeline_tracks', 'Timeline tracks')}
        className={`flex-none overflow-auto ${timelineCollapsed ? 'hidden' : ''}`}
        style={{ height: timelineCollapsed ? 0 : timelineHeight }}
        aria-hidden={timelineCollapsed}
      >
        <div style={{ position: 'relative', width: labelWidth + totalPixels + 40, minWidth: '100%' }}>
          {/* Ruler */}
          <div
            ref={rulerRef}
            role="slider"
            aria-label={translate('seek_timeline', 'Seek timeline')}
            aria-orientation="horizontal"
            aria-valuenow={Math.round(store.getState().playheadMs)}
            aria-valuemin={0}
            aria-valuemax={Math.round(vo.durationMs)}
            aria-valuetext={formatTime(store.getState().playheadMs)}
            tabIndex={0}
            className="sticky top-0 z-10 bg-newBgColorInner border-b border-studioBorder/40 select-none touch-none"
            style={{ height: RULER_HEIGHT, marginLeft: labelWidth }}
            onPointerDown={handleRulerPointerDown}
            onKeyDown={handleRulerKeyDown}
            onKeyUp={handleSliderKeyUp}
            onContextMenu={handleRulerContextMenu}
          >
            <div className="relative h-full pointer-events-none">
              {rulerMarks.map((m) => (
                <div
                  key={m.ms}
                  className="absolute top-0"
                  style={{ left: m.ms * pixelsPerMs }}
                >
                  <div className={`w-px ${m.major ? 'h-full bg-textColor/30' : 'h-3 bg-textColor/15'}`} />
                  {m.label && (
                    <div className="text-[9px] text-textColor/40 mt-0.5 -translate-x-1/2 select-none">
                      {m.label}
                    </div>
                  )}
                </div>
              ))}
              {/* Markers — document state, rendered as diamonds on the ruler. */}
              {(vo.markers || []).map((m) => (
                <div
                  key={m.id}
                  className="absolute top-0 h-full"
                  style={{ left: m.tMs * pixelsPerMs }}
                  title={m.name || formatTime(m.tMs)}
                >
                  <div className="w-2 h-2 rotate-45 bg-cyan-400 -translate-x-1/2 mt-0.5" />
                  {m.name && (
                    <div className="text-[8px] text-cyan-300 -translate-x-1/2 mt-0.5 whitespace-nowrap select-none">
                      {m.name}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>

          {/* Tracks */}
          {vo.tracks.map((track) => (
            <TrackRow
              key={track.id}
              track={track}
              label={trackLabels[track.id] ?? trackTypeLabel(track.type)}
              collapsed={collapsedTrackIdSet.has(track.id)}
              compact={timelineDensity === 'compact'}
              trackHeight={layout.trackHeight}
              trackGap={layout.trackGap}
              clipTop={layout.clipTop}
              labelWidth={labelWidth}
              onToggleCollapsed={handleToggleTrackCollapsed}
              pairs={sortedAdjacentPairs[track.id] || []}
              durationMs={vo.durationMs}
              totalPixels={totalPixels}
              pixelsPerMs={pixelsPerMs}
              dragOver={dragOverTrackId === track.id}
              isSelected={isSelected}
              isPrimary={isPrimary}
              transitionLabel={transitionLabel}
              translate={translate}
              dragMovedRef={dragMovedRef}
              onSelectClip={handleSelectClip}
              onClipKeyDown={handleClipKeyDown}
              onSliderKeyUp={handleSliderKeyUp}
              onClipPointerDown={handleClipPointerDown}
              onClipContextMenu={handleClipContextMenu}
              onEdgeKeyDown={handleEdgeKeyDown}
              onToggleLock={handleToggleTrackLock}
              onToggleHidden={handleToggleTrackHidden}
              setTrackSettings={setTrackSettings}
              setTransitionPopover={setTransitionPopover}
            />
          ))}

          {/* Virtual "new track" drop target — visible while a dragged clip
              hovers just below the last track row; the drop creates the track. */}
          {dragOverNewTrack && dragging && (
            <div
              className="flex items-stretch"
              style={{ height: layout.trackHeight + layout.trackGap }}
              aria-hidden={true}
            >
              <div
                className="flex items-center justify-end px-2 text-[10px] font-medium uppercase tracking-wider shrink-0 border-r border-studioBorder/30 text-designerAccent"
                style={{ width: labelWidth }}
              >
                {translate('new_track_drop_indicator', '+ {{type}}', { type: trackTypeLabel(dragging.trackType) })}
              </div>
              <div
                className="relative flex-1 self-center rounded-xs border border-dashed border-designerAccent/60 bg-designerAccent/10"
                style={{ width: totalPixels + 40, height: layout.trackHeight }}
              />
            </div>
          )}

          {/* Keyframe lane — inside the same scroll container and on the same
              pixelsPerMs as the tracks, so alignment needs no syncing. */}
          {keyframeLaneOpen && (
            <KeyframeLane
              store={store}
              pixelsPerMs={pixelsPerMs}
              labelWidth={labelWidth}
              contentWidth={totalPixels + 40}
            />
          )}

          {/* Marquee selection rect (scroll-content coordinates) */}
          {marquee && (
            <div
              className="absolute z-30 pointer-events-none border border-designerAccent bg-designerAccent/15 rounded-xs"
              style={{
                left: marquee.left,
                top: marquee.top,
                width: marquee.right - marquee.left,
                height: marquee.bottom - marquee.top,
              }}
            />
          )}

          {/* Playhead */}
          <PlayheadIndicator store={store} pixelsPerMs={pixelsPerMs} labelWidth={labelWidth} />
        </div>
      </div>

      {!timelineCollapsed && selectedTimingTrack && selectedTimingClip && selectedClip && (
        <div className="hidden mobile:block border-t border-studioBorder px-3 py-2">
          <ClipTimingControls
            clip={selectedTimingClip}
            trackType={selectedTimingTrack.type}
            outputDurationMs={vo.durationMs}
            onChange={(update) => store.getState().updateClipSilent(
              currentOutput,
              selectedClip.trackId,
              selectedClip.clipId,
              update
            )}
            onCommit={() => {
              if (!vo.frozen) store.getState().pushHistory();
            }}
            disabled={!!selectedTimingTrack.locked || !!vo.frozen}
          />
        </div>
      )}

      {/* Duration indicator */}
      <div className="flex items-center justify-end px-3 py-1 text-[10px] text-textColor/40">
        {translate('n_tracks_count', '{{count}} track', { count: vo.tracks.length })}{' \u00B7 '}
        {translate('n_clips_count', '{{count}} clip', {
          count: vo.tracks.reduce((sum, t) => sum + t.clips.length, 0),
        })}{' \u00B7 '}
        {formatTime(vo.durationMs)}
      </div>

      {/* Track settings popover */}
      {trackSettings && (
        <>
          <button
            type="button"
            aria-label={translate('close', 'Close')}
            className="fixed inset-0 z-50"
            onClick={() => setTrackSettings(null)}
          />
          <div
            className="fixed z-60 bg-newBgColor border border-studioBorder rounded-lg p-2 shadow-xl min-w-[160px]"
            style={{
              left: trackSettings.x,
              top: (trackSettings.y ?? 0) + 8,
              transform: 'translateX(-50%)',
            }}
          >
            {(() => {
              const track = vo.tracks.find((t) => t.id === trackSettings.trackId);
              if (!track) return null;
              return (
                <div className="space-y-2">
                  <div className="text-[11px] font-medium text-textColor/60 mb-1 truncate max-w-[180px]">
                    {trackLabels[track.id] ?? trackTypeLabel(track.type)}
                  </div>
                  {track.type === 'audio' && (
                    <>
                      <div className="flex items-center justify-between">
                        <span className="text-[10px] text-textColor/70">{translate('gain', 'Gain')}</span>
                        <span className="text-[10px] text-textColor/40">{Math.round((track.gain ?? 1) * 100)}%</span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={200}
                        value={Math.round((track.gain ?? 1) * 100)}
                        onChange={(e) => store.getState().setTrackGain(currentOutput, track.id, Number(e.target.value) / 100, false)}
                        onPointerUp={() => { if (!vo.frozen) store.getState().pushHistory(); }}
                        onKeyUp={() => { if (!vo.frozen) store.getState().pushHistory(); }}
                        onBlur={() => { if (!vo.frozen) store.getState().pushHistory(); }}
                        disabled={!!vo.frozen}
                        className="w-full accent-designerAccent"
                      />
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={!!track.autoDuck}
                          disabled={!!vo.frozen}
                          onChange={(e) => store.getState().setTrackAutoDuck(currentOutput, track.id, e.target.checked)}
                          className="accent-designerAccent w-3 h-3"
                        />
                        <span className="text-[10px] text-textColor/70">{translate('auto_duck_under_voice', 'Auto-duck under voice')}</span>
                      </label>
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={!!track.muted}
                          disabled={!!vo.frozen}
                          onChange={(e) => store.getState().setTrackMuted(currentOutput, track.id, e.target.checked)}
                          className="accent-designerAccent w-3 h-3"
                        />
                        <span className="text-[10px] text-textColor/70">{translate('mute_track', 'Mute track')}</span>
                      </label>
                    </>
                  )}
                  <div className="pt-1.5 border-t border-studioBorder flex flex-col gap-0.5">
                    <button
                      onClick={() => void handleRenameTrack(track.id)}
                      className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-textColor"
                    >
                      {translate('rename_track', 'Rename track')}
                    </button>
                    <button
                      onClick={() => handleDeleteTrack(track.id)}
                      className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-dangerText"
                    >
                      {translate('delete_track', 'Delete track')}
                    </button>
                  </div>
                </div>
              );
            })()}
          </div>
        </>
      )}

      {/* + Track menu */}
      {addTrackMenu && (
        <>
          <button
            type="button"
            aria-label={translate('close', 'Close')}
            className="fixed inset-0 z-50"
            onClick={() => setAddTrackMenu(null)}
          />
          <div
            role="menu"
            className="fixed z-60 bg-newBgColor border border-studioBorder rounded-lg p-1.5 shadow-xl min-w-[140px]"
            style={{
              left: addTrackMenu.x,
              top: addTrackMenu.y + 4,
              transform: 'translateX(-50%)',
            }}
          >
            {(['video', 'image', 'text', 'audio', 'caption', 'sticker'] as const).map((type) => (
              <button
                key={type}
                role="menuitem"
                onClick={() => handleAddTrack(type)}
                className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-textColor flex items-center gap-2"
              >
                <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: TRACK_COLORS[type] }} />
                {trackTypeLabel(type)}
              </button>
            ))}
          </div>
        </>
      )}

      {/* Captions menu: auto-generate / import / export */}
      {captionsMenu && (
        <>
          <button
            type="button"
            aria-label={translate('close', 'Close')}
            className="fixed inset-0 z-50"
            onClick={() => setCaptionsMenu(null)}
          />
          <div
            role="menu"
            className="fixed z-60 bg-newBgColor border border-studioBorder rounded-lg p-1.5 shadow-xl min-w-[190px]"
            style={{
              left: captionsMenu.x,
              top: captionsMenu.y + 4,
              transform: 'translateX(-50%)',
            }}
          >
            <button
              role="menuitem"
              onClick={handleGenerateCaptions}
              disabled={!sttAvailable}
              title={
                sttAvailable
                  ? translate('auto_generate_captions_from_audio', 'Auto-generate captions from audio')
                  : translate('configure_a_speech_to_text_provider_in_settings_media', 'Configure a speech-to-text provider (e.g. Deepgram) in Settings → Media')
              }
              className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-textColor disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {translate('auto_generate_captions', 'Auto-generate')}
            </button>
            <button
              role="menuitem"
              onClick={handleImportCaptions}
              className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-textColor"
            >
              {translate('import_captions', 'Import Captions…')}
            </button>
            <button
              role="menuitem"
              onClick={handleExportCaptions}
              disabled={!hasCaptionClips}
              title={translate('export_captions_srt_hint', 'Download the caption tracks as an .srt file')}
              className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-textColor disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {translate('export_captions_srt', 'Export Captions (.srt)')}
            </button>
          </div>
        </>
      )}

      {/* Ruler marker menu: add / rename / delete */}
      {rulerMenu && (
        <>
          <button
            type="button"
            aria-label={translate('close', 'Close')}
            className="fixed inset-0 z-50"
            onClick={() => setRulerMenu(null)}
          />
          <div
            role="menu"
            className="fixed z-60 bg-newBgColor border border-studioBorder rounded-lg p-1.5 shadow-xl min-w-[170px]"
            style={{
              left: rulerMenu.x,
              top: rulerMenu.y + 4,
              transform: 'translateX(-50%)',
            }}
          >
            <button
              role="menuitem"
              onClick={handleRulerMenuAddMarker}
              className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-textColor"
            >
              {translate('add_marker_at_time', 'Add marker at {{time}}', { time: formatTime(rulerMenu.ms) })}
            </button>
            {rulerMenu.markerId && (
              <>
                <button
                  role="menuitem"
                  onClick={() => void handleRulerMenuRenameMarker()}
                  className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-textColor"
                >
                  {translate('rename_marker', 'Rename marker')}
                </button>
                <button
                  role="menuitem"
                  onClick={handleRulerMenuDeleteMarker}
                  className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-dangerText"
                >
                  {translate('delete_marker', 'Delete marker')}
                </button>
              </>
            )}
          </div>
        </>
      )}

      {/* Transition popover */}
      {transitionPopover && (
        <>
          <button
            type="button"
            aria-label={translate('close', 'Close')}
            className="fixed inset-0 z-50"
            onClick={() => setTransitionPopover(null)}
          />
          <div
            role="dialog"
            aria-label={translate('transition', 'Transition')}
            className="fixed z-60 bg-newBgColor border border-studioBorder rounded-lg p-2 shadow-xl min-w-[180px] overflow-y-auto"
            style={{
              left: transitionPopover.x,
              top: transitionPopoverTop,
              transform: 'translateX(-50%)',
              maxHeight: `calc(100vh - ${transitionPopoverTop}px - 8px)`,
            }}
          >
            <div className="text-[11px] font-medium text-textColor/60 mb-1.5 px-1">{translate('transition', 'Transition')}</div>
            {(['cut', 'fade', 'dissolve', 'wipe', 'zoom', 'blur', 'slide'] as const).map((type) => (
              <button
                key={type}
                onClick={() => handleSetTransition(transitionPopover.trackId, transitionPopover.fromClipId, transitionPopover.toClipId, type)}
                className={`w-full text-left px-2 py-1 rounded text-[12px] ${
                  transitionPopover.trackId ? 'hover:bg-studioBorder/30 text-textColor' : 'text-textColor'
                }`}
              >
                {transitionLabel(type)}
              </button>
            ))}
            {(() => {
              const track = vo.tracks.find((t) => t.id === transitionPopover.trackId);
              const from = track?.clips.find((c) => c.id === transitionPopover.fromClipId);
              const to = track?.clips.find((c) => c.id === transitionPopover.toClipId);
              const type = from?.transitionOut?.type || to?.transitionIn?.type || 'cut';
              if (type === 'cut') return null;
              const durationMs =
                from?.transitionOut?.durationMs ??
                to?.transitionIn?.durationMs ??
                TRANSITION_DEFAULT_MS;
              return (
                <div className="mt-1.5 pt-1.5 border-t border-studioBorder px-1">
                  <Stepper
                    label={translate('transition_duration_ms', 'Duration (ms)')}
                    min={TRANSITION_MIN_MS}
                    max={TRANSITION_MAX_MS}
                    step={100}
                    value={durationMs}
                    onChange={(n) =>
                      handleSetTransitionDuration(
                        transitionPopover.trackId,
                        transitionPopover.fromClipId,
                        transitionPopover.toClipId,
                        n,
                      )
                    }
                  />
                </div>
              );
            })()}
            {(() => {
              const track = vo.tracks.find((t) => t.id === transitionPopover.trackId);
              const from = track?.clips.find((c) => c.id === transitionPopover.fromClipId);
              const to = track?.clips.find((c) => c.id === transitionPopover.toClipId);
              const currentType = from?.transitionOut?.type || to?.transitionIn?.type || 'cut';
              // Direction only means something to the geometry transitions.
              if (currentType !== 'slide' && currentType !== 'wipe') return null;
              return (
                <div className="mt-1.5 pt-1.5 border-t border-studioBorder">
                  <div className="text-[10px] text-textColor/40 mb-1 px-1">{translate('transition_direction', 'Direction')}</div>
                  <div className="grid grid-cols-2 gap-1">
                    {(['left', 'right', 'up', 'down'] as const).map((dir) => (
                      <button
                        key={dir}
                        onClick={() => handleSetTransition(transitionPopover.trackId, transitionPopover.fromClipId, transitionPopover.toClipId, currentType, dir)}
                        className="px-1.5 py-0.5 rounded-sm text-[10px] border border-studioBorder text-textColor/60 hover:text-textColor hover:border-newTextColor/40 capitalize"
                      >
                        {directionLabel(dir)}
                      </button>
                    ))}
                  </div>
                </div>
              );
            })()}
          </div>
        </>
      )}

      {/* Clip context menu */}
      {clipMenu && (
        <>
          <button
            type="button"
            aria-label={translate('close', 'Close')}
            className="fixed inset-0 z-50"
            onClick={() => {
              setClipMenu(null);
              setClipTransformMode(null);
            }}
          />
          <div
            ref={clipMenuRef}
            className="fixed z-60 bg-newBgColor border border-studioBorder rounded-lg p-2 shadow-xl min-w-[160px] overflow-y-auto"
            style={{
              left: clipMenuPlacement?.left ?? clipMenu.x,
              top: clipMenuPlacement?.top ?? clipMenu.y + 8,
              maxWidth: clipMenuPlacement?.maxWidth,
              maxHeight: clipMenuPlacement?.maxHeight,
            }}
          >
            {(() => {
              const track = vo.tracks.find((t) => t.id === clipMenu.trackId);
              const clip = track?.clips.find((c) => c.id === clipMenu.clipId);
              const clipSrc = clip?.src;
              const arrangementRefs = clipArrangementRefsForTarget(
                store.getState().selectedClips,
                { trackId: clipMenu.trackId, clipId: clipMenu.clipId }
              );
              const arrangementFailure = clipArrangementSelectionFailure(vo, arrangementRefs);
              if (!clip) return null;
              if (clipSrc && clipTransformMode === 'upscale') {
                return (
                  <div className="flex flex-col gap-1">
                    <div className="text-[11px] font-medium text-textColor/60 mb-1 px-1">{translate('upscale_video', 'Upscale video')}</div>
                    <button
                      onClick={() => runClipTransform('/media/upscale-video', { videoUrl: clipSrc })}
                      className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-textColor"
                    >
                      {translate('upscale_video', 'Upscale video')}
                    </button>
                    <button
                      onClick={() => setClipTransformMode(null)}
                      className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-textColor"
                    >
                      {translate('back', 'Back')}
                    </button>
                  </div>
                );
              }
              if (clipSrc && clipTransformMode === 'remove-bg') {
                return (
                  <div className="flex flex-col gap-1">
                    <div className="text-[11px] font-medium text-textColor/60 mb-1 px-1">{translate('remove_background', 'Remove background')}</div>
                    <button
                      onClick={() => runClipTransform('/media/remove-video-background', { videoUrl: clipSrc, model: VIDEO_BG_REMOVAL_MODELS.white })}
                      title={translate('bg_removal_white_hint', 'Best for clips shot on a white/light background')}
                      className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-textColor"
                    >
                      {translate('bg_removal_white_background', 'White background')}
                    </button>
                    <button
                      onClick={() => runClipTransform('/media/remove-video-background', { videoUrl: clipSrc, model: VIDEO_BG_REMOVAL_MODELS.green })}
                      title={translate('bg_removal_green_hint', 'Best for clips shot on a green screen')}
                      className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-textColor"
                    >
                      {translate('bg_removal_green_screen', 'Green screen')}
                    </button>
                    <button
                      onClick={() => runClipTransform('/media/remove-video-background', { videoUrl: clipSrc })}
                      title={translate('bg_removal_auto_hint', 'Use the organization default model')}
                      className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-textColor"
                    >
                      {translate('bg_removal_auto', 'Auto (org default)')}
                    </button>
                    <button
                      onClick={() => setClipTransformMode(null)}
                      className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-textColor"
                    >
                      {translate('back', 'Back')}
                    </button>
                  </div>
                );
              }
              if (clipSrc && clipTransformMode === 'video-to-video') {
                return (
                  <div className="flex flex-col gap-1.5">
                    <div className="text-[11px] font-medium text-textColor/60 px-1">{translate('transform_with_prompt', 'Transform with prompt')}</div>
                    <input
                      type="text"
                      value={clipTransformPrompt}
                      onChange={(e) => setClipTransformPrompt(e.target.value)}
                      placeholder={translate('describe_the_transformation', 'Describe the transformation...')}
                      className="w-full bg-newBgColor border border-studioBorder rounded-sm px-2 py-1 text-[11px] text-textColor placeholder:text-textColor/40 outline-hidden"
                    />
                    <button
                      onClick={() => runClipTransform('/media/video-to-video', { videoUrl: clipSrc, prompt: clipTransformPrompt.trim() })}
                      disabled={!clipTransformPrompt.trim()}
                      className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-textColor disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      {translate('transform', 'Transform')}
                    </button>
                    <button
                      onClick={() => setClipTransformMode(null)}
                      className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-textColor"
                    >
                      {translate('back', 'Back')}
                    </button>
                  </div>
                );
              }
              return (
                <div className="flex flex-col gap-1">
                  <button
                    onClick={handleDuplicateClip}
                    className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-textColor"
                  >
                    {translate('duplicate_clip', 'Duplicate')}
                  </button>
                  {CLIP_ARRANGEMENT_MENU_COMMANDS.map((command) => (
                    <button
                      key={command.direction}
                      onClick={() => {
                        runClipArrangement(
                          store,
                          clipMenu.outputIndex,
                          arrangementRefs,
                          command.direction,
                          toaster,
                          translate
                        );
                        setClipMenu(null);
                      }}
                      disabled={!!arrangementFailure}
                      title={arrangementFailure
                        ? clipArrangementFailureText(arrangementFailure, translate)
                        : undefined}
                      className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-textColor disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      {translate(command.key, command.label)}
                    </button>
                  ))}
                  <button
                    onClick={handleCopyClips}
                    className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-textColor"
                  >
                    {translate('copy_clips', 'Copy')}
                  </button>
                  {track?.type === 'audio' ? (
                    <>
                      <button
                        onClick={handleCopyClipKeyframes}
                        disabled={!clip.keyframes?.length}
                        className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-textColor disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        {translate('copy_keyframes', 'Copy keyframes')}
                      </button>
                      <button
                        onClick={handlePasteClipKeyframes}
                        disabled={!hasKeyframeClipboard || !!vo.frozen}
                        title={translate('paste_keyframes_hint', 'Merge the copied keyframes onto this clip')}
                        className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-textColor disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        {translate('paste_keyframes', 'Paste keyframes')}
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        onClick={handleCopyAnimation}
                        disabled={!track || !hasSupportedAnimation(track, clip)}
                        className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-textColor disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        {translate('designer_copy_animation', 'Copy Animation')}
                      </button>
                      <button
                        onClick={handlePasteAnimation}
                        disabled={!hasAnimationClipboard || !!vo.frozen}
                        title={translate('designer_paste_animation_hint', 'Apply the copied animation to the selected clips')}
                        className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-textColor disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        {translate('designer_paste_animation', 'Paste Animation')}
                      </button>
                    </>
                  )}
                  <button
                    onClick={handleSplitClipAtPlayhead}
                    disabled={!canSplitClipAt(vo, clipMenu.trackId, clipMenu.clipId, store.getState().playheadMs)}
                    title={translate('split_clip_hint', 'Split the clip at the playhead (S)')}
                    className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-textColor disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {translate('designer_video_split_clip', 'Split clip at playhead')}
                  </button>
                  <button
                    onClick={handleFreezeFrameClip}
                    disabled={!canSplitClipAt(vo, clipMenu.trackId, clipMenu.clipId, store.getState().playheadMs)}
                    title={translate('freeze_frame_hint', 'Hold the frame under the playhead (Ctrl+F)')}
                    className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-textColor disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {translate('designer_video_freeze_frame', 'Freeze frame at playhead')}
                  </button>
                  <button
                    onClick={handleDeleteClips}
                    className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-dangerText"
                  >
                    {translate('delete', 'Delete')}
                  </button>
                  <button
                    onClick={handleRippleDeleteClip}
                    title={translate('ripple_delete_hint', 'Delete and close the gap on this track (Shift+Delete)')}
                    className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-dangerText"
                  >
                    {translate('ripple_delete', 'Ripple delete')}
                  </button>
                  {clipSrc && (
                    <>
                      <div className="border-t border-studioBorder my-1" />
                      <button
                        onClick={() => setClipTransformMode('upscale')}
                        disabled={!videoUpscaleAvailable}
                        className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-textColor disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        {translate('upscale', 'Upscale')}
                      </button>
                      <button
                        onClick={() => setClipTransformMode('remove-bg')}
                        disabled={!videoBackgroundAvailable}
                        className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-textColor disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        {translate('remove_background', 'Remove background')}
                      </button>
                      <button
                        onClick={() => setClipTransformMode('video-to-video')}
                        disabled={!videoToVideoAvailable}
                        className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-textColor disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        {translate('transform_with_prompt', 'Transform with prompt')}
                      </button>
                      {store.getState().playheadMs > clip.startMs && store.getState().playheadMs < clip.endMs && clip.speed !== 0 && (
                        <button
                          onClick={handleRegenerateSegment}
                          disabled={!videoToVideoAvailable}
                          title={translate('regenerate_segment_hint', 'Split at the bounds and transform only that segment')}
                          className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-textColor disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          {translate('regenerate_segment_with_ai', 'Regenerate segment with AI…')}
                        </button>
                      )}
                    </>
                  )}
                  <div className="border-t border-studioBorder my-1" />
                  <button
                    onClick={() => setClipMenu(null)}
                    className="w-full text-left px-2 py-1 rounded-sm text-[12px] hover:bg-studioBorder/30 text-textColor"
                  >
                    {translate('cancel', 'Cancel')}
                  </button>
                </div>
              );
            })()}
          </div>
        </>
      )}
    </div>
  );
};

export default VideoTimeline;
