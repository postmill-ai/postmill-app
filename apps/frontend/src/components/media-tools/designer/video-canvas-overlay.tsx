'use client';

import React, { FC, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  Group,
  Image as KonvaImage,
  Text as KonvaText,
  Rect as KonvaRect,
  Ellipse as KonvaEllipse,
  Line as KonvaLine,
} from 'react-konva';
import type Konva from 'konva';
import type { VideoClip, VideoOutput } from './designer.store';
import { composeClipsAtPlayhead, sourceTimeForPlayhead } from './video-preview';
import { canvasColor } from '@postmill-ai/nestjs-libraries/media/designer-doc/canvas-color';
import { canvasCompositeFor } from '@postmill-ai/nestjs-libraries/media/designer-doc/pixel-ops';
import { clipGeometryUpdate, type ClipBox } from './clip-geometry';
import { getBuffer } from './raster-layers';
import {
  clipIsVideo,
  markVideoSrcErrored,
  videoSrcErrored,
  resetVideoSrcErrors,
} from './video-src';
import {
  acquireVideoElement,
  pruneVideoElements,
  releaseVideoElements,
  sharedVideoElement,
} from './video-element-registry';
import { captionWordStates } from '@postmill-ai/nestjs-libraries/media/designer-doc/caption-styles';
import { applyTextReveal } from '@postmill-ai/nestjs-libraries/media/designer-doc/text-reveal';
import { textForOrientation } from '@postmill-ai/nestjs-libraries/media/designer-doc/text-orientation';
import {
  pointsForShape,
  flattenPoints,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/shape-geometry';
import { fullBoxHitProps, gradientFillProps } from './elements';
import { computeMediaDraw } from '@postmill-ai/nestjs-libraries/media/designer-doc/media-geometry';
import { groupRefsForClip, toggleClipRefs } from './video-selection';
import { extrusionOffsets } from '@postmill-ai/nestjs-libraries/media/designer-doc/text-extrusion';
import { buildStyleGradient } from '@postmill-ai/nestjs-libraries/media/designer-doc/layer-style-render';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import {
  discardBackgroundRemovalMask,
  maskFrameAspectChanged,
  remapBackgroundRemovalMask,
} from './background-removal-mask';
import { runGestureCommit } from './gesture-lifecycle';
import { seedBufferFromCanvas } from './raster-layers';
import {
  appendMotionPathPoint,
  deleteMotionPathPoint,
  insertMotionPathPoint,
  moveMotionPathPoint,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/motion-path';

interface VideoCanvasOverlayProps {
  store: ReturnType<typeof import('./designer.store').createDesignerStore>;
  width: number;
  height: number;
  /**
   * Clips only take pointer events under the Move tool. Every other tool needs
   * the press for itself — the same rule `CanvasElements` follows for elements.
   */
  interactive?: boolean;
  /** Double-click on a text clip asks the host to open the inline editor. */
  onEditText?: (clipId: string) => void;
  onRefineCutout?: (clipId: string) => void;
  /**
   * The clip currently open in the inline editor. Its Konva node is hidden
   * while the DOM overlay is up, or the two paint the same string doubled.
   */
  editingTextId?: string | null;
  /** Active Transformer anchor, read when a resize commits. */
  getTransformAnchor?: () => string | null | undefined;
  onClipContextMenu?: (clipId: string, clientX: number, clientY: number) => void;
  fetchFn?: ReturnType<typeof useFetch>;
}

const imageElements = new Map<string, HTMLImageElement>();
const filterCanvasCache = new Map<string, HTMLCanvasElement>();
const captionCanvasCache = new Map<string, HTMLCanvasElement>();
let canvasIdCounter = 0;
const getNextCanvasId = () => String(++canvasIdCounter);

/**
 * Konva is retained-mode: a React re-render with identical props does NOT
 * repaint the layer, and drawing a <video> paints whatever frame the element
 * currently holds. So the overlay must be told explicitly when a video
 * element has a NEW frame worth painting — first data arrival (first paint at
 * t=0, where no seek is ever issued) and the end of every programmatic seek
 * (drawing pre-seek would paint the stale frame).
 */
const frameReadyListeners = new Set<() => void>();
const notifyFrameReady = () => {
  frameReadyListeners.forEach((cb) => cb());
};

// Minimal external store used to notify React after an imperative canvas has
// been drawn into. Using useSyncExternalStore avoids calling setState directly
// inside an effect, which the React Compiler rules disallow.
type CanvasStore = {
  subscribe: (cb: () => void) => () => void;
  emit: () => void;
  getVersion: () => number;
};
const canvasStores = new Map<string, CanvasStore>();
const getCanvasStore = (canvasId: string): CanvasStore => {
  let store = canvasStores.get(canvasId);
  if (!store) {
    const listeners = new Set<() => void>();
    let version = 0;
    store = {
      subscribe: (cb) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      emit: () => {
        version += 1;
        listeners.forEach((cb) => cb());
      },
      getVersion: () => version,
    };
    canvasStores.set(canvasId, store);
  }
  return store;
};
const deleteCanvasStore = (canvasId: string) => canvasStores.delete(canvasId);

const getOrCreateVideo = (consumer: object, clip: VideoClip): HTMLVideoElement | null =>
  acquireVideoElement(consumer, clip, {
    sourceAuthority: true,
    onFrame: notifyFrameReady,
    onError: (currentClip) => {
      if (currentClip.src) markVideoSrcErrored(currentClip.id, currentClip.src);
      notifyFrameReady();
    },
  });

const getOrCreateImage = (src?: string): HTMLImageElement | null => {
  if (!src) return null;
  const cached = imageElements.get(src);
  if (cached) return cached;
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.onload = notifyFrameReady;
  img.onerror = notifyFrameReady;
  img.src = src;
  imageElements.set(src, img);
  return img;
};

const evictOverlayVideos = (consumer: object, liveClipIds: Set<string>) => {
  pruneVideoElements(consumer, liveClipIds);
};

const clearOverlayMedia = (consumer: object) => {
  releaseVideoElements(consumer);
  imageElements.clear();
  resetVideoSrcErrors();
};

const seekVideo = (consumer: object, clip: VideoClip, playheadMs: number, isPlaying: boolean) => {
  const el = getOrCreateVideo(consumer, clip);
  if (!el || (isPlaying && !el.paused)) return;
  const sourceTime = sourceTimeForPlayhead(clip, playheadMs);
  if (sourceTime === null) return;
  let t = sourceTime / 1000;
  // Seeking to exactly the source duration can land past the last decodable
  // frame; hold one frame back so a clip's final frame stays visible at its
  // end instead of the artboard going blank.
  if (Number.isFinite(el.duration) && el.duration > 0 && t >= el.duration) {
    t = Math.max(0, el.duration - 1 / 30);
  }
  if (Number.isFinite(t) && Math.abs(el.currentTime - t) > 0.05) {
    el.currentTime = t;
  }
};

function mapFiltersToCss(filters?: string[]): string | undefined {
  if (!filters?.length) return undefined;
  const parts: string[] = [];
  for (const f of filters) {
    if (f === 'grayscale') parts.push('grayscale(100%)');
    else if (f === 'sepia') parts.push('sepia(100%)');
    else if (f.startsWith('blur:')) parts.push(`blur(${f.slice(5)}px)`);
    else if (f.startsWith('brightness:')) parts.push(`brightness(${f.slice(11)})`);
    else if (f.startsWith('contrast:')) parts.push(`contrast(${f.slice(9)})`);
    else if (f.startsWith('saturate:')) parts.push(`saturate(${f.slice(9)})`);
  }
  return parts.length ? parts.join(' ') : undefined;
}

function getStickerFrameUrl(clip: VideoClip, relativeMs: number): string | undefined {
  const frames = clip.frames;
  if (!frames?.length) return clip.src;
  let loopMs = 0;
  for (const f of frames) loopMs += f.durationMs;
  if (loopMs <= 0) return frames[0].url;
  const t = relativeMs % loopMs;
  let acc = 0;
  for (const f of frames) {
    acc += f.durationMs;
    if (t < acc) return f.url;
  }
  return frames[frames.length - 1].url;
}

interface FilteredClipImageProps {
  clip: VideoClip;
  width: number;
  height: number;
  tick: number;
  playheadMs: number;
  /** Transition blur ramp (designer-doc/transitions) — merged into the CSS filter chain. */
  blurPx?: number;
}

export const hasPaintableFrame = (source: unknown): boolean => {
  if (!source || typeof source !== 'object') return false;
  const media = source as { naturalWidth?: number; videoWidth?: number; width?: number };
  if (media.videoWidth !== undefined) return media.videoWidth > 0;
  if (media.naturalWidth !== undefined) return media.naturalWidth > 0;
  return (media.width ?? 0) > 0;
};

const FilteredClipImage: FC<FilteredClipImageProps> = ({ clip, width, height, tick, playheadMs, blurPx }) => {
  const [canvasId] = useState(() => getNextCanvasId());
  const canvas = filterCanvasCache.get(canvasId) ?? null;
  const store = useMemo(() => getCanvasStore(canvasId), [canvasId]);
  const imageVersion = useSyncExternalStore(
    store.subscribe,
    store.getVersion
  );

  // A painted clip draws from its live paint buffer while the stroke is in
  // progress: `src` only catches up on commit, so drawing from it would lag a
  // whole stroke behind the cursor (same rule as raster ELEMENTS).
  const liveBuffer = getBuffer(clip.id);
  // The clip's explicit media-type hint (set when the landing code knew the
  // type) wins over the URL extension sniff — AI-generated videos are stored
  // at extensionless URLs, which the sniff mis-reads as images.
  const isVideoClip = clipIsVideo(clip) && !clip.frames;
  const isSticker = !!clip.frames;
  const relativeMs = Math.max(0, playheadMs - clip.startMs);
  const stickerFrameUrl = isSticker ? getStickerFrameUrl(clip, relativeMs) : undefined;
  // An errored clip draws the placeholder below, not the dead element — skip
  // the element lookup so nothing tries to paint from it.
  const clipErrored = isVideoClip && videoSrcErrored(clip);
  const loadedSource = liveBuffer
    ? (liveBuffer as unknown as HTMLImageElement)
    : isVideoClip
      ? (clipErrored ? null : sharedVideoElement(clip.id) ?? null)
      : getOrCreateImage(stickerFrameUrl ?? clip.src);
  const source = hasPaintableFrame(loadedSource) ? loadedSource : null;
  const loadedMaskSource = !isVideoClip && clip.maskEnabled !== false
    ? getBuffer(`${clip.id}:mask`) ?? getOrCreateImage(clip.maskSrc)
    : null;
  const maskSource = hasPaintableFrame(loadedMaskSource) ? loadedMaskSource : null;
  const filterString = useMemo(
    () => {
      const base = mapFiltersToCss(clip.filters);
      // Transition blur rides the same CSS filter pipeline as clip filters —
      // the frame renderer merges it into ctx.filter exactly the same way.
      if (blurPx && blurPx > 0.1) {
        return (base ? base + ' ' : '') + `blur(${blurPx.toFixed(1)}px)`;
      }
      return base;
    },
    [clip.filters, blurPx]
  );

  const media = source as unknown as {
    naturalWidth?: number;
    naturalHeight?: number;
    videoWidth?: number;
    videoHeight?: number;
    width?: number;
    height?: number;
  } | null;
  const sourceWidth = media?.naturalWidth || media?.videoWidth || media?.width || clip.naturalWidth || width;
  const sourceHeight = media?.naturalHeight || media?.videoHeight || media?.height || clip.naturalHeight || height;
  const geometry = useMemo(
    () => computeMediaDraw({
      sourceWidth,
      sourceHeight,
      targetWidth: width,
      targetHeight: height,
      crop: clip.crop,
      fitMode: clip.fitMode || 'cover',
      focalPoint: clip.focalPoint,
    }),
    [sourceWidth, sourceHeight, width, height, clip.crop, clip.fitMode, clip.focalPoint]
  );

  useEffect(() => {
    if (!source || (!filterString && !maskSource)) return;
    let c = filterCanvasCache.get(canvasId);
    if (!c) {
      c = document.createElement('canvas');
      filterCanvasCache.set(canvasId, c);
    }
    c.width = Math.max(1, Math.round(width));
    c.height = Math.max(1, Math.round(height));

    const ctx = c.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, c.width, c.height);
    ctx.filter = filterString || 'none';
    const { source: src, destination: dest } = geometry;
    ctx.drawImage(source, src.x, src.y, src.width, src.height, dest.x, dest.y, dest.width, dest.height);
    if (maskSource) {
      ctx.globalCompositeOperation = 'destination-in';
      ctx.drawImage(maskSource, 0, 0, c.width, c.height);
      ctx.globalCompositeOperation = 'source-over';
    }
    ctx.filter = 'none';
    store.emit();
  }, [source, maskSource, filterString, width, height, tick, canvasId, store, geometry, clip.maskSrc]);

  useEffect(() => {
    return () => {
      filterCanvasCache.delete(canvasId);
      deleteCanvasStore(canvasId);
    };
  }, [canvasId]);

  if (clipErrored) {
    // A clip whose video element errored would paint black forever —
    // indistinguishable from a black video frame. Draw an explicit dead-clip
    // placeholder so a broken URL is visible on the artboard.
    return (
      <>
        <KonvaRect
          width={width}
          height={height}
          cornerRadius={8}
          fill="#1f1f23"
          listening={false}
        />
        <KonvaText
          width={width}
          height={height}
          text="Video failed to load"
          align="center"
          verticalAlign="middle"
          fontSize={13}
          fill="#9ca3af"
          listening={false}
        />
      </>
    );
  }

  if (!source) return null;
  // The clip's blend mode composites its OWN draw against what is already on
  // the layer — the same `globalCompositeOperation` the frame renderer sets in
  // drawClip (canvasCompositeFor is the shared mapping; a drift spec pins the
  // server copy to it). Transition opacity stays on the wrapping Group, so the
  // blend never changes how transitions compose.
  const blendGco = canvasCompositeFor(clip.blendMode) as never;
  if (!filterString && !maskSource) {
    return (
      <KonvaImage
        image={source}
        x={geometry.destination.x}
        y={geometry.destination.y}
        width={geometry.destination.width}
        height={geometry.destination.height}
        crop={geometry.source}
        globalCompositeOperation={blendGco}
        listening={false}
      />
    );
  }

  return (
    <KonvaImage
      image={canvas || undefined}
      width={width}
      height={height}
      listening={false}
      globalCompositeOperation={blendGco}
      key={imageVersion}
    />
  );
};

// Module-scoped so it is a stable component type — declaring it inside the parent
// created a brand-new type every render, remounting it and re-rasterizing the
// caption text on every tick.
const CaptionClip: FC<{ clip: VideoClip; width: number; height: number; playheadMs: number }> = ({
  clip,
  width,
  height,
  playheadMs,
}) => {
  // Canvas is held in a module-level cache because Konva reads it imperatively
  // and the 2D context is mutated during rendering; keeping it out of hook state
  // avoids React Compiler immutability-rule violations.
  const [canvasId] = useState(() => getNextCanvasId());
  const canvas = captionCanvasCache.get(canvasId) ?? null;
  const store = useMemo(() => getCanvasStore(canvasId), [canvasId]);
  const imageVersion = useSyncExternalStore(
    store.subscribe,
    store.getVersion
  );
  // A speed-0 Freeze Frame holds its first source frame for its whole length,
  // so timed text shows the cut's state throughout the hold instead of
  // advancing; a split continuation adds the elapsed caption time either way.
  const relativeMs =
    (clip.speed === 0 ? 0 : Math.max(0, playheadMs - clip.startMs)) +
    (clip.wordsOffsetMs || 0);
  const words = useMemo(() => clip.words || [], [clip.words]);
  const activeIndex = words.findIndex((w) => relativeMs >= w.startMs && relativeMs <= w.endMs);

  // A stable key drives re-renders when the caption content changes; imageVersion
  // additionally re-renders Konva after the canvas has been drawn into.
  const renderKey = useMemo(
    () => `${clip.id}-${width}-${height}-${activeIndex}-${imageVersion}`,
    [clip.id, width, height, activeIndex, imageVersion]
  );

  useEffect(() => {
    let c = captionCanvasCache.get(canvasId);
    if (!c) {
      c = document.createElement('canvas');
      captionCanvasCache.set(canvasId, c);
    }
    c.width = Math.max(1, Math.round(width));
    c.height = Math.max(1, Math.round(height));

    const ctx = c.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, width, height);
    ctx.miterLimit = 2;
    const fontSize = clip.fontSize || 28;
    const fontWeight = clip.fontWeight || 700;
    const fontFamily = clip.fontFamily || 'Arial';
    const fontStyle = clip.fontStyle === 'italic' ? 'italic ' : '';
    ctx.font = `${fontStyle}${fontWeight} ${fontSize}px ${fontFamily}`;
    ctx.textBaseline = 'top';
    const lineHeight = fontSize * 1.35;
    const spaceWidth = ctx.measureText(' ').width;
    // Per-word styling comes from the shared module, which the frame renderer
    // is handed as source — so a karaoke caption in the preview is the one that
    // gets rendered.
    const baseFill = clip.fill || '#ffffff';
    const states = captionWordStates(words, relativeMs, clip.captionStyle, baseFill);
    const fillGradient = clip.fillGradient?.stops?.length
      ? buildStyleGradient(ctx, clip.fillGradient, width, height)
      : null;
    let x = 0;
    let y = 0;
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      const state = states[i];
      const scaled = fontSize * state.scale;
      ctx.font = `${fontStyle}${state.weight || fontWeight} ${scaled}px ${fontFamily}`;
      const wordWidth = ctx.measureText(w.word).width;
      if (x + wordWidth > width && x > 0) {
        x = 0;
        y += lineHeight;
      }
      if (state.background) {
        ctx.fillStyle = state.background;
        ctx.fillRect(x - 2, y - 2, wordWidth + 4, scaled + 4);
      }
      ctx.fillStyle = fillGradient && state.color === baseFill ? fillGradient : state.color;
      if (clip.textStroke && clip.textStroke.width > 0) {
        ctx.strokeStyle = canvasColor(clip.textStroke.color);
        ctx.lineWidth = clip.textStroke.width * state.scale;
        ctx.strokeText(w.word, x, y + (fontSize - scaled));
      }
      // Grown from the baseline, not the top, or the line jumps as the
      // highlight moves along it.
      ctx.fillText(w.word, x, y + (fontSize - scaled));
      x += wordWidth + spaceWidth;
    }
    store.emit();
  }, [clip, words, width, height, activeIndex, relativeMs, canvasId, store]);

  useEffect(() => {
    return () => {
      captionCanvasCache.delete(canvasId);
      deleteCanvasStore(canvasId);
    };
  }, [canvasId]);

  return (
    <KonvaImage
      image={canvas || undefined}
      width={width}
      height={height}
      listening={false}
      globalCompositeOperation={canvasCompositeFor(clip.blendMode) as never}
      key={renderKey}
    />
  );
};

export const VideoCanvasOverlay: FC<VideoCanvasOverlayProps> = ({
  store,
  width,
  height,
  interactive = false,
  onEditText,
  onRefineCutout,
  editingTextId,
  getTransformAnchor,
  onClipContextMenu,
  fetchFn,
}) => {
  const doc = store((s) => s.doc);
  const currentOutput = store((s) => s.currentOutput);
  const selectedClip = store((s) => s.selectedClip);
  const selectedClips = store((s) => s.selectedClips);
  const activeTool = store((s) => s.activeTool);
  const motionPathRecording = store((s) => s.motionPathRecording);
  const [tick, setTick] = useState(0);
  const mediaConsumer = useRef({});

  // The playhead moves per rAF tick during playback. Subscribing React to it
  // re-rendered the whole overlay AND re-ran every playhead-keyed effect on
  // each tick — including the continuous-redraw effect below, which tore down
  // and re-created its rAF loop every frame. Instead the playhead is mirrored
  // into a ref (no re-render), and the two repaint paths read it imperatively:
  // the rAF loop while dynamic content animates, and a tick pushed from the
  // store subscription when no loop is running (scrubbing, or playback of
  // static-only content like a fading text clip).
  const playheadRef = useRef(store.getState().playheadMs);
  const rafActiveRef = useRef(false);

  const vo = doc.outputs[currentOutput] as VideoOutput | undefined;
  const isVideo = doc.mode === 'video' && !!vo;

  // Any rendered clip node — the Konva layer is resolved off it lazily, at
  // repaint time. Needed because a video frame change is invisible to
  // react-konva — identical props mean no redraw — so the layer must be
  // repainted by hand.
  const nodeRef = useRef<Konva.Node | null>(null);
  const captureNode = useCallback((node: Konva.Node | null) => {
    if (node) nodeRef.current = node;
  }, []);

  const redrawLayer = useCallback(() => {
    nodeRef.current?.getLayer()?.batchDraw();
    // Filtered clips paint through an offscreen canvas derived from the video
    // element; the tick re-runs that draw so the new frame lands there too.
    setTick((t) => t + 1);
  }, []);

  // Images announce their first paintable frame through getOrCreateImage; a
  // hidden <video> does the same on loadeddata/seeked (wired in getOrCreateVideo).
  // Never paint a video before its seek completes.
  useEffect(() => {
    frameReadyListeners.add(redrawLayer);
    return () => {
      frameReadyListeners.delete(redrawLayer);
    };
  }, [redrawLayer]);

  // Mirror the playhead into the ref without re-rendering. When no rAF loop is
  // running (paused scrub, or playback whose clips have nothing per-frame to
  // animate beyond props), a playhead move is the ONLY repaint trigger — push
  // a tick for it. While the loop runs it already re-renders every frame and
  // reads the ref, so a subscription-driven tick would just double the render.
  useEffect(() => {
    return store.subscribe((state, prev) => {
      if (state.playheadMs === prev.playheadMs) return;
      playheadRef.current = state.playheadMs;
      if (!rafActiveRef.current) setTick((t) => t + 1);
    });
  }, [store]);

  // Recomposed when the doc (tracks) or the repaint tick moves — the playhead
  // itself is read imperatively so a per-frame playhead update never re-keys
  // this memo on its own.
  const clipsAtPlayhead = useMemo(() => {
    if (!isVideo || !vo) return [];
    return composeClipsAtPlayhead(vo, playheadRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isVideo, vo, tick]);

  // Preload image sources for image clips.
  useEffect(() => {
    for (const { clip, trackType } of clipsAtPlayhead) {
      if ((trackType === 'image' || trackType === 'sticker') && clip.src) {
        getOrCreateImage(clip.src);
      }
    }
  }, [clipsAtPlayhead]);

  // A continuous redraw is only needed while PLAYING dynamic content (a
  // video/sticker or a CSS-filtered clip) under the playhead; text/image/
  // caption/empty regions repaint from the playhead subscription above, so the
  // 60fps loop stays off then. Gating on playback state (mirrored into the
  // store by VideoTimeline) is the load-bearing half of the long-session fix:
  // paused, the loop used to keep running batchDraw + setTick every frame
  // forever — a React re-render, a composeClipsAtPlayhead recompute, and
  // re-fired seeks at 60fps for the whole session.
  const [isPlaying, setIsPlaying] = useState(store.getState().isPlaying);
  useEffect(
    () =>
      store.subscribe((state, prev) => {
        if (state.isPlaying !== prev.isPlaying) setIsPlaying(state.isPlaying);
      }),
    [store]
  );

  // A hidden tab gets no rAF callbacks anyway; tracking visibility lets the
  // loop tear down instead of queuing, and repaint once when the tab returns.
  const [pageVisible, setPageVisible] = useState(
    typeof document === 'undefined' ? true : !document.hidden
  );
  useEffect(() => {
    const onVisibility = () => setPageVisible(!document.hidden);
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const needsRaf = useMemo(
    () =>
      isVideo &&
      isPlaying &&
      pageVisible &&
      clipsAtPlayhead.some(
        ({ clip, trackType, props }) =>
          trackType === 'video' ||
          trackType === 'sticker' ||
          (clip.filters?.length ?? 0) > 0 ||
          // A blur transition animates the CSS filter per frame.
          (props.blurPx ?? 0) > 0
      ),
    [isVideo, isPlaying, pageVisible, clipsAtPlayhead]
  );

  // Keep redrawing so the video frame updates while playing. The batchDraw is
  // the load-bearing half: setTick alone re-renders React with IDENTICAL Konva
  // props, which react-konva rightly treats as a no-op — without the explicit
  // repaint the artboard keeps whatever it last drew (blank until some
  // unrelated interaction, like selecting the clip, forced a draw).
  //
  // When the loop is OFF (paused, hidden tab, or static content), repaint ONCE
  // on the transition so the canvas still reflects the current state — the
  // held video frame on pause, the pose at the playhead when the tab returns.
  //
  // Deps deliberately EXCLUDE the playhead: it moves per frame during
  // playback, and having it here tore the loop down and re-created it on
  // every tick. The loop reads the playhead imperatively via playheadRef.
  useEffect(() => {
    if (!needsRaf) {
      redrawLayer();
      return;
    }
    rafActiveRef.current = true;
    let raf: number;
    const loop = () => {
      nodeRef.current?.getLayer()?.batchDraw();
      setTick((t) => t + 1);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => {
      rafActiveRef.current = false;
      cancelAnimationFrame(raf);
    };
  }, [needsRaf, redrawLayer]);

  // The playback engine drives the shared element. Seek it directly only for
  // scrubbing or for the initial frame before playback starts.
  useEffect(() => {
    if (!isVideo) return;
    for (const { clip, trackType } of clipsAtPlayhead) {
      if ((trackType === 'video' || trackType === 'sticker') && clip.src) {
        seekVideo(mediaConsumer.current, clip, playheadRef.current, isPlaying);
      }
    }
  }, [isVideo, isPlaying, clipsAtPlayhead]);

  useEffect(() => {
    if (!vo) return;
    const liveIds = new Set<string>();
    for (const track of vo.tracks) {
      for (const clip of track.clips) liveIds.add(clip.id);
    }
    evictOverlayVideos(mediaConsumer.current, liveIds);
  }, [vo]);

  useEffect(() => {
    const consumer = mediaConsumer.current;
    return () => clearOverlayMedia(consumer);
  }, []);

  const selectClip = (
    trackId: string,
    clipId: string,
    evt?: Konva.KonvaEventObject<MouseEvent | TouchEvent>,
    preserveSelection = false
  ) => {
    const state = store.getState();
    const output = state.doc.outputs[currentOutput] as VideoOutput | undefined;
    if (!output) return;
    const selected = state.selectedClips.some(
      (ref) => ref.trackId === trackId && ref.clipId === clipId
    );
    if (preserveSelection && selected) return;
    const members = groupRefsForClip(output, trackId, clipId);
    const native = evt?.evt as MouseEvent | undefined;
    if (native && (native.shiftKey || native.metaKey || native.ctrlKey)) {
      const adding = !members.every((member) =>
        state.selectedClips.some(
          (ref) => ref.trackId === member.trackId && ref.clipId === member.clipId
        )
      );
      state.setSelectedClips(
        toggleClipRefs(state.selectedClips, members),
        adding ? { trackId, clipId } : undefined
      );
      return;
    }
    state.setSelectedClips(members, { trackId, clipId });
  };

  const gestureCommitPending = useRef(false);
  const gestureClipRef = useRef<{ clipId: string; token: number } | null>(null);
  const recordingMovedRef = useRef(false);
  const recordingLastPointRef = useRef({ x: 0, y: 0 });
  const pointMovedRef = useRef(false);
  const gestureSequenceRef = useRef(0);
  const commitTokenRef = useRef<number | null>(null);
  // Nodes bound to the Transformer when the gesture began. Konva's
  // Transformer.destroy() detaches them before it emits per-node transformend,
  // so by the time the selection clears neither the live transformer nor the
  // event target can tell us what was being resized. Capturing them here lets
  // the interrupted transform still commit the geometry the user sees.
  const transformNodesRef = useRef<Konva.Node[]>([]);
  const endClipGesture = useCallback(() => {
    if (!gestureClipRef.current) return;
    gestureClipRef.current = null;
    commitTokenRef.current = null;
    transformNodesRef.current = [];
    store.getState().endGesture();
  }, [store]);
  const beginClipGesture = (clipId: string) => {
    if (!gestureClipRef.current || commitTokenRef.current !== null) {
      gestureClipRef.current = { clipId, token: ++gestureSequenceRef.current };
      commitTokenRef.current = null;
      transformNodesRef.current = [];
    }
    store.getState().beginGesture();
  };
  useEffect(() => {
    const activeId = gestureClipRef.current?.clipId;
    if (activeId && !clipsAtPlayhead.some(({ clip }) => clip.id === activeId)) {
      endClipGesture();
    }
  }, [clipsAtPlayhead, endClipGesture]);
  useEffect(() => () => {
    if (gestureClipRef.current) {
      gestureClipRef.current = null;
      commitTokenRef.current = null;
      transformNodesRef.current = [];
      store.getState().endGesture();
    }
  }, [store]);

  const startRecordingDrag = (clip: VideoClip, trackId: string, node: Konva.Node) => {
    recordingMovedRef.current = false;
    // Time the recording from the drag, not from the Record button click.
    store.setState((state) => state.motionPathRecording
      ? { motionPathRecording: { ...state.motionPathRecording, startedAtMs: Date.now() } }
      : {});
    recordingLastPointRef.current = { x: node.x(), y: node.y() };
    store.getState().updateClipSilent(currentOutput, trackId, clip.id, {
      motionPath: {
        points: [{ x: node.x(), y: node.y(), tMs: 0 }],
        ...(clip.motionPath?.ease ? { ease: clip.motionPath.ease } : {}),
        ...(clip.motionPath?.followRotation ? { followRotation: true } : {}),
      },
    });
  };

  const recordDragMovement = (clipId: string, node: Konva.Node) => {
    const state = store.getState();
    const recording = state.motionPathRecording;
    if (!recording || recording.clipId !== clipId) return;
    const output = state.doc.outputs[currentOutput] as VideoOutput | undefined;
    const clip = output?.tracks.find((track) => track.id === recording.trackId)?.clips
      .find((item) => item.id === clipId);
    if (!clip?.motionPath) return;
    const point = { x: node.x(), y: node.y() };
    const last = recordingLastPointRef.current;
    const distance = Math.hypot(point.x - last.x, point.y - last.y);
    const duration = Math.max(0, clip.endMs - clip.startMs);
    const elapsed = Math.min(duration, Math.max(0, Date.now() - recording.startedAtMs));
    if (distance < 4 && elapsed < duration) return;
    if (distance > 2) recordingMovedRef.current = true;
    const motionPath = appendMotionPathPoint(clip.motionPath, {
      ...point,
      tMs: elapsed,
    }, duration);
    if (motionPath !== clip.motionPath) {
      state.updateClipSilent(currentOutput, recording.trackId, clipId, { motionPath });
      recordingLastPointRef.current = point;
    }
  };

  const finishRecordingDrag = (clipId: string) => {
    const state = store.getState();
    const recording = state.motionPathRecording;
    if (!recording || recording.clipId !== clipId) return;
    const output = state.doc.outputs[currentOutput] as VideoOutput | undefined;
    const clip = output?.tracks.find((track) => track.id === recording.trackId)?.clips
      .find((item) => item.id === clipId);
    if (recordingMovedRef.current && (clip?.motionPath?.points.length ?? 0) >= 2) {
      state.pushHistory('record_motion_path');
      state.finishMotionPathRecording();
    } else {
      state.cancelMotionPathRecording();
    }
    endClipGesture();
    gestureClipRef.current = null;
  };

  const commitPathEdit = (
    trackId: string,
    clip: VideoClip,
    motionPath: VideoClip['motionPath'],
    label: string
  ) => {
    if (motionPath === clip.motionPath) return;
    if (store.getState().updateClipSilent(currentOutput, trackId, clip.id, { motionPath })) {
      store.getState().pushHistory(label);
    }
  };

  const commitGesture = async (target: Konva.Node, captured: Konva.Node[] = []) => {
    // Konva broadcasts transformend/dragend for every attached node. Commit the
    // gesture once; a second event would restore the stale pre-gesture sizes.
    if (gestureCommitPending.current) return;
    gestureCommitPending.current = true;
    requestAnimationFrame(() => {
      gestureCommitPending.current = false;
    });
    const clipId = target.id();
    const gesture = gestureClipRef.current;
    if (!gesture || gesture.clipId !== clipId) return;
    if (store.getState().motionPathRecording?.clipId === clipId) {
      finishRecordingDrag(clipId);
      return;
    }
    const token = gesture.token;
    commitTokenRef.current = token;
    transformNodesRef.current = [];
    return runGestureCommit(store, async () => {
      if (gestureClipRef.current?.token !== token) return;
      const transformer = target.getLayer()?.findOne('Transformer') as
        | Konva.Transformer
        | undefined;
      const attached = transformer?.nodes() || [];
      const nodes = captured.length
        ? captured
        : attached.some((node) => node === target) || !attached.length
          ? attached.length ? attached : [target]
          : [...attached, target];
      const state = store.getState();
      const output = state.doc.outputs[currentOutput] as VideoOutput | undefined;
      if (!output) return;
      const anchor = getTransformAnchor?.();
      const history = state.history;
      const updates: {
        clip: VideoClip;
        trackId: string;
        trackType: string;
        before: ClipBox;
        after: ClipBox;
        update: ReturnType<typeof clipGeometryUpdate>;
      }[] = [];

      for (const node of nodes) {
        const composed = clipsAtPlayhead.find(({ clip }) => clip.id === node.id());
        if (!composed || output.tracks.find((track) => track.id === composed.trackId)?.locked) {
          continue;
        }
        const { clip, trackId, trackType, props } = composed;
        const before: ClipBox = {
          x: props.x,
          y: props.y,
          width: props.width,
          height: props.height,
          rotation: props.rotation,
        };
        const after: ClipBox = {
          x: node.x(),
          y: node.y(),
          width: Math.max(1, before.width * node.scaleX()),
          height: Math.max(1, before.height * node.scaleY()),
          rotation: node.rotation(),
        };
        node.scaleX(1);
        node.scaleY(1);
        const update = clipGeometryUpdate(clip, before, after, playheadRef.current, {
          trackType,
          anchor,
          fontSize: props.fontSize,
        });
        if (update && state.updateClipSilent(currentOutput, trackId, clip.id, update)) {
          updates.push({ clip, trackId, trackType, before, after, update });
        }
      }
      if (!updates.length) return;

      const remapped: { trackId: string; clipId: string; src: string; fileId?: string; canvas: HTMLCanvasElement }[] = [];
      if (fetchFn) {
        for (const { clip, trackId, trackType, before, after } of updates) {
          if (
            trackType !== 'image' || !clip.maskSrc || clip.maskEnabled === false ||
            !clip.naturalWidth || !clip.naturalHeight ||
            clip.fitMode === 'fill' || !maskFrameAspectChanged(before, after)
          ) continue;
          try {
            const uploaded = await remapBackgroundRemovalMask({
              fetch: fetchFn,
              maskSrc: clip.maskSrc,
              source: { naturalWidth: clip.naturalWidth, naturalHeight: clip.naturalHeight },
              previousFrame: { ...before, crop: clip.crop, fitMode: clip.fitMode, focalPoint: clip.focalPoint },
              nextFrame: { ...after, crop: clip.crop, fitMode: clip.fitMode, focalPoint: clip.focalPoint },
              id: clip.id,
            });
            remapped.push({ trackId, clipId: clip.id, src: uploaded.src, fileId: uploaded.fileId, canvas: uploaded.canvas });
          } catch {
            // Keep the existing mask if its pixels cannot be read or saved.
          }
        }
      }

      const latest = store.getState();
      const stale = gestureClipRef.current?.token !== token || latest.history !== history || remapped.some(({ trackId, clipId }) => {
        const current = (latest.doc.outputs[currentOutput] as VideoOutput).tracks
          .find((track) => track.id === trackId)?.clips.find((clip) => clip.id === clipId);
        return !current?.maskSrc;
      });
      if (stale) {
        if (fetchFn) await Promise.all(remapped.map((mask) => discardBackgroundRemovalMask(fetchFn, mask)));
        return;
      }
      remapped.forEach(({ trackId, clipId, src, fileId, canvas }) => {
        seedBufferFromCanvas(`${clipId}:mask`, canvas);
        store.getState().updateClipSilent(currentOutput, trackId, clipId, {
          maskSrc: src,
          maskFileId: fileId,
          maskEnabled: true,
        });
      });
      store.getState().pushHistory('edit_clip_geometry');
    }, undefined, () => gestureClipRef.current?.token === token).finally(() => {
      if (commitTokenRef.current === token) commitTokenRef.current = null;
      if (gestureClipRef.current?.token === token) gestureClipRef.current = null;
    });
  };

  // The shared Transformer lives in canvas.tsx and unmounts as soon as the
  // clip leaves the selection or another tool hides the handles. Konva's
  // destroy() detaches its nodes before it emits per-node transformend, so the
  // clip handler never sees the final event. Commit the held transform here —
  // a drag keeps its own dragend — or the gesture stays open and the in-flight
  // geometry is lost.
  const commitHeldTransform = useEffectEvent(() => {
    const activeId = gestureClipRef.current?.clipId;
    const held = transformNodesRef.current;
    if (!activeId || !held.length) return;
    const stillSelected = selectedClips.some((ref) => ref.clipId === activeId);
    if (stillSelected && activeTool === 'move') return;
    void commitGesture(held[0], held);
  });
  useEffect(() => {
    commitHeldTransform();
  }, [selectedClips, activeTool]);

  if (!isVideo) return null;

  const playheadMs = playheadRef.current;
  const activeRecording = motionPathRecording?.outputIndex === currentOutput
    ? motionPathRecording
    : null;
  const pathTarget = activeRecording ?? (
    selectedClip?.outputIndex === currentOutput ? selectedClip : null
  );
  const pathTrack = pathTarget
    ? vo.tracks.find((track) => track.id === pathTarget.trackId)
    : undefined;
  const pathClip = pathTrack?.clips.find((clip) => clip.id === pathTarget.clipId);
  const pathPoints = pathClip?.motionPath?.points ?? [];
  const pathEditable = interactive && !vo.frozen && !pathTrack?.locked;

  return (
    <>
      {clipsAtPlayhead.map(({ clip, trackId, trackType, props }) => {
        const trackLocked = !!vo.tracks.find((track) => track.id === trackId)?.locked;
        // Blend composites the clip's own draw (see FilteredClipImage); text
        // and shape clips carry it on their shape node directly.
        const blendGco = canvasCompositeFor(clip.blendMode) as never;
        const nodeProps = {
          id: clip.id,
          name: 'video-clip',
          listening: interactive,
          draggable: interactive && !trackLocked,
          onClick: (e: Konva.KonvaEventObject<MouseEvent>) => selectClip(trackId, clip.id, e),
          onTap: (e: Konva.KonvaEventObject<TouchEvent>) => selectClip(trackId, clip.id, e),
          onDragStart: (event: Konva.KonvaEventObject<DragEvent>) => {
            selectClip(trackId, clip.id, undefined, true);
            beginClipGesture(clip.id);
            if (store.getState().motionPathRecording?.clipId === clip.id) {
              startRecordingDrag(clip, trackId, event.target);
            }
          },
          onDragMove: (event: Konva.KonvaEventObject<DragEvent>) => {
            if (store.getState().motionPathRecording?.clipId === clip.id) {
              recordDragMovement(clip.id, event.target);
            }
          },
          onContextMenu: (e: Konva.KonvaEventObject<MouseEvent>) => {
            e.evt.preventDefault();
            selectClip(trackId, clip.id, undefined, true);
            onClipContextMenu?.(clip.id, e.evt.clientX, e.evt.clientY);
          },
          onDragEnd: (e: Konva.KonvaEventObject<DragEvent>) => commitGesture(e.target),
          onTransformStart: (e: Konva.KonvaEventObject<Event>) => {
            beginClipGesture(clip.id);
            if (!transformNodesRef.current.includes(e.target)) transformNodesRef.current.push(e.target);
          },
          onTransformEnd: (e: Konva.KonvaEventObject<Event>) => commitGesture(e.target),
          // Text and caption clips both open the inline text editor on
          // double-click; a caption commit re-derives clip.words (canvas.tsx).
          ...((trackType === 'text' || trackType === 'caption') && onEditText
            ? {
                onDblClick: () => onEditText(clip.id),
                onDblTap: () => onEditText(clip.id),
              }
            : {}),
          ...(trackType === 'image' && clip.maskSrc && onRefineCutout
            ? {
                onDblClick: () => onRefineCutout(clip.id),
                onDblTap: () => onRefineCutout(clip.id),
              }
            : {}),
        };

        if (trackType === 'caption') {
          return (
            <Group
              key={clip.id}
              ref={captureNode}
              {...nodeProps}
              // Hidden while the inline text editor is open over this clip —
              // same contract as a text clip, or the words double-render under
              // the overlay.
              visible={clip.id !== editingTextId}
              x={props.x}
              y={props.y}
              width={props.width}
              height={props.height}
              rotation={props.rotation}
              opacity={props.opacity}
            >
              <KonvaRect width={props.width} height={props.height} fill="rgba(0,0,0,0)" />
              <CaptionClip
                clip={clip}
                width={props.width}
                height={props.height}
                playheadMs={playheadMs}
              />
            </Group>
          );
        }

        if (trackType === 'shape') {
          const hasGradient = !!clip.fillGradient?.stops?.length;
          const common = {
            fill: hasGradient ? undefined : canvasColor(clip.fill || '#2B5CD3'),
            stroke: canvasColor(clip.stroke),
            strokeWidth: clip.strokeWidth ?? (clip.stroke ? 1 : 0),
            globalCompositeOperation: blendGco,
          };
          const points = pointsForShape(
            clip.shape,
            props.width,
            props.height,
            clip.sides,
            clip.innerRatio
          );
          return (
            <Group
              key={clip.id}
              ref={captureNode}
              {...nodeProps}
              x={props.x}
              y={props.y}
              width={props.width}
              height={props.height}
              rotation={props.rotation}
              opacity={props.opacity}
            >
              {points ? (
                <KonvaLine
                  points={flattenPoints(points)}
                  closed
                  {...common}
                  {...gradientFillProps(clip.fillGradient, props.width, props.height)}
                />
              ) : clip.shape === 'ellipse' ? (
                <KonvaEllipse
                  x={props.width / 2}
                  y={props.height / 2}
                  radiusX={props.width / 2}
                  radiusY={props.height / 2}
                  {...common}
                  {...gradientFillProps(clip.fillGradient, props.width, props.height, {
                    x: props.width / 2,
                    y: props.height / 2,
                  })}
                />
              ) : clip.shape === 'line' ? (
                <KonvaLine
                  points={[0, props.height / 2, props.width, props.height / 2]}
                  stroke={canvasColor(clip.stroke || clip.fill || '#2B5CD3')}
                  strokeWidth={clip.strokeWidth || 2}
                  globalCompositeOperation={blendGco}
                />
              ) : (
                <KonvaRect
                  width={props.width}
                  height={props.height}
                  cornerRadius={clip.borderRadius || 0}
                  {...common}
                  {...gradientFillProps(clip.fillGradient, props.width, props.height)}
                />
              )}
            </Group>
          );
        }

        if (trackType === 'text') {
          const text = textForOrientation(
            applyTextReveal(
              clip.text || '',
              clip.textReveal,
              // A Freeze Frame hold (speed 0) keeps the reveal state it held.
              clip.speed === 0 ? 0 : Math.max(0, playheadMs - clip.startMs),
              clip.endMs - clip.startMs
            ),
            clip.textOrientation
          );
          const fontStyle = `${clip.fontStyle === 'italic' ? 'italic ' : ''}${clip.fontWeight ?? 400}`;
          const hasGradient = !!clip.fillGradient?.stops?.length;
          const textPaintProps = {
            ...gradientFillProps(clip.fillGradient, props.width, props.height),
            fill: hasGradient ? undefined : canvasColor(clip.fill || '#000000'),
            stroke: canvasColor(clip.textStroke?.color),
            strokeWidth: clip.textStroke?.width,
            fillAfterStrokeEnabled: !!clip.textStroke?.width,
          };
          if (clip.textExtrusion?.depth) {
            const extrusion = clip.textExtrusion;
            const offsets = extrusionOffsets(extrusion, 1);
            return (
              <Group
                key={clip.id}
                ref={captureNode}
                {...nodeProps}
                visible={clip.id !== editingTextId}
                x={props.x}
                y={props.y}
                rotation={props.rotation}
                opacity={props.opacity}
                globalCompositeOperation={blendGco}
              >
                {offsets.map((offset, index) => (
                  <KonvaText
                    key={`${clip.id}-extrusion-${index}`}
                    {...fullBoxHitProps(props.width, props.height)}
                    listening={false}
                    x={offset.x}
                    y={offset.y}
                    width={props.width}
                    height={props.height}
                    text={text}
                    fontFamily={clip.fontFamily || 'Arial'}
                    fontSize={props.fontSize}
                    lineHeight={1}
                    align={clip.align || 'left'}
                    fontStyle={fontStyle}
                    fill={canvasColor(extrusion.color || '#000000')}
                    opacity={extrusion.opacity ?? 0.85}
                  />
                ))}
                <KonvaText
                  {...fullBoxHitProps(props.width, props.height)}
                  x={0}
                  y={0}
                  width={props.width}
                  height={props.height}
                  text={text}
                  fontFamily={clip.fontFamily || 'Arial'}
                  fontSize={props.fontSize}
                  lineHeight={1}
                  align={clip.align || 'left'}
                  fontStyle={fontStyle}
                  {...textPaintProps}
                />
              </Group>
            );
          }
          return (
            <KonvaText
              key={clip.id}
              ref={captureNode}
              {...nodeProps}
              {...fullBoxHitProps(props.width, props.height)}
              visible={clip.id !== editingTextId}
              x={props.x}
              y={props.y}
              width={props.width}
              height={props.height}
              text={text}
              fontFamily={clip.fontFamily || 'Arial'}
              fontSize={props.fontSize}
              lineHeight={1}
              align={clip.align || 'left'}
              fontStyle={fontStyle}
              {...textPaintProps}
              rotation={props.rotation}
              opacity={props.opacity}
              globalCompositeOperation={blendGco}
            />
          );
        }

        return (
          <Group
            key={clip.id}
            ref={captureNode}
            {...nodeProps}
            x={props.x}
            y={props.y}
            width={props.width}
            height={props.height}
            rotation={props.rotation}
            opacity={props.opacity}
          >
            <KonvaRect
              x={0}
              y={0}
              width={props.width}
              height={props.height}
              fill="#000000"
              opacity={0}
            />
            <FilteredClipImage
              clip={clip}
              width={props.width}
              height={props.height}
              tick={tick}
              playheadMs={playheadMs}
              blurPx={props.blurPx}
            />
          </Group>
        );
      })}
      {pathClip && pathTarget && pathTrack && pathPoints.length > 0 && (
        <>
          {pathPoints.length > 1 && (
            <KonvaLine
              name="motion-path-trail"
              points={pathPoints.flatMap((point) => [point.x, point.y])}
              stroke={canvasColor('#2B5CD3')}
              strokeWidth={1.5}
              dash={[6, 6]}
              listening={false}
            />
          )}
          {pathEditable && pathPoints.slice(0, -1).map((point, index) => {
            const next = pathPoints[index + 1];
            const insert = () => {
              if (!pathClip.motionPath) return;
              commitPathEdit(
                pathTrack.id,
                pathClip,
                insertMotionPathPoint(pathClip.motionPath, index),
                'Insert motion path point'
              );
            };
            return (
              <KonvaLine
                key={`segment-${index}`}
                name="motion-path-segment"
                points={[point.x, point.y, next.x, next.y]}
                stroke={canvasColor('#2B5CD3')}
                strokeWidth={1}
                opacity={0}
                hitStrokeWidth={16}
                onClick={(event) => {
                  event.cancelBubble = true;
                  insert();
                }}
                onTap={(event) => {
                  event.cancelBubble = true;
                  insert();
                }}
              />
            );
          })}
          {pathPoints.map((point, index) => (
            <KonvaEllipse
              key={`point-${index}`}
              name="motion-path-point"
              x={point.x}
              y={point.y}
              radiusX={5}
              radiusY={5}
              fill={canvasColor('#ffffff')}
              stroke={canvasColor('#2B5CD3')}
              strokeWidth={2}
              draggable={pathEditable}
              onDragStart={(event) => {
                event.cancelBubble = true;
                pointMovedRef.current = false;
                store.getState().setMotionPathPointIndex(index);
                beginClipGesture(pathClip.id);
              }}
              onClick={(event) => {
                event.cancelBubble = true;
                store.getState().setMotionPathPointIndex(index);
              }}
              onTap={(event) => {
                event.cancelBubble = true;
                store.getState().setMotionPathPointIndex(index);
              }}
              onDragMove={(event) => {
                const state = store.getState();
                const output = state.doc.outputs[currentOutput] as VideoOutput;
                const current = output.tracks.find((track) => track.id === pathTrack.id)?.clips
                  .find((clip) => clip.id === pathClip.id);
                if (!current?.motionPath) return;
                const motionPath = moveMotionPathPoint(current.motionPath, index, {
                  x: event.target.x(),
                  y: event.target.y(),
                });
                if (state.updateClipSilent(currentOutput, pathTrack.id, pathClip.id, { motionPath })) {
                  pointMovedRef.current = true;
                }
              }}
              onDragEnd={() => {
                if (pointMovedRef.current) store.getState().pushHistory('move_motion_path_point');
                pointMovedRef.current = false;
                endClipGesture();
                gestureClipRef.current = null;
              }}
              onContextMenu={(event) => {
                event.evt.preventDefault();
                event.cancelBubble = true;
                store.getState().setMotionPathPointIndex(index);
                if (!pathClip.motionPath) return;
                commitPathEdit(
                  pathTrack.id,
                  pathClip,
                  deleteMotionPathPoint(pathClip.motionPath, index),
                  'Delete motion path point'
                );
                store.getState().setMotionPathPointIndex(null);
              }}
            />
          ))}
        </>
      )}
    </>
  );
};

export default VideoCanvasOverlay;
