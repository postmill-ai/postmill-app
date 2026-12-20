'use client';

import React, {
  FC,
  ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { Image as KonvaImage, Rect, Line, Star, Text as KonvaText, TextPath, Group, Shape } from 'react-konva';
import Konva from 'konva';
import { isNativeBlend } from '@postmill-ai/nestjs-libraries/media/designer-doc/pixel-ops';
import { canvasColor } from '@postmill-ai/nestjs-libraries/media/designer-doc/canvas-color';
import type { DesignerElement, DesignerGradient, TextRun } from './designer.store';
import { computeMediaDraw } from '@postmill-ai/nestjs-libraries/media/designer-doc/media-geometry';
import {
  fitDesignerRichText,
  fitDesignerText,
  fittedFontSize,
  measureForElement,
} from './measure-text';
import { measureLineWidth, applyTextTransform, justifyLineWords } from '@postmill-ai/nestjs-libraries/media/designer-doc/fit-text';
import {
  pointsForShape,
  flattenPoints,
  starPoints,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/shape-geometry';
import { pathContours, tracePathContours } from '@postmill-ai/nestjs-libraries/media/designer-doc/path-geometry';
import { warpedOutlines } from '@postmill-ai/nestjs-libraries/media/designer-doc/warp';
import { arcPathData } from '@postmill-ai/nestjs-libraries/media/designer-doc/curved-text';
import { projectTextOrientation } from '@postmill-ai/nestjs-libraries/media/designer-doc/text-orientation';
import {
  arrowHeadPoints,
  strokeEndpoints,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/stroke-style';
import { getBuffer } from './raster-layers';
import { applyElementPatch } from '@postmill-ai/nestjs-libraries/media/designer-doc/apply-linked';
import {
  buildLayerTree,
  effectivelyLockedIds,
  type LayerNode,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/layer-tree';
import {
  expandSymbols,
  type SymbolDefinition,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/symbols';
import {
  LayerGroup,
  AdjustmentScope,
  MaskedLayer,
  StyledLayer,
  BackdropFilterShape,
  CustomBlendLayer,
  blendPropFor,
  hasLayerStyles,
} from './layer-render';
import { patternFillProps } from './patterns';
import {
  applyFilterTokens,
  blurFilterRadius,
  hasFilterEffect,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/filter-pixels';
import { wrapIconSvgDataUrl } from '@postmill-ai/nestjs-libraries/media/designer-doc/svg-src';

type SelectHandler = (id: string, evt?: Konva.KonvaEventObject<any>) => void;

export const layerListensForHits = (element: DesignerElement): boolean =>
  element.type !== 'raster' || !!element.src || !!getBuffer(element.id);

export const fullBoxHitProps = (width: number, height: number) => ({
  hitFunc: (context: Konva.Context, shape: Konva.Shape) => {
    context.beginPath();
    context.rect(0, 0, width, height);
    context.closePath();
    context.setAttr('fillStyle', shape.colorKey);
    context.fill();
  },
});

export const projectElementPreview = (
  elements: DesignerElement[],
  patches?: Record<string, Partial<DesignerElement>> | null
): DesignerElement[] =>
  patches
    ? elements.map((element) =>
        patches[element.id] ? applyElementPatch(element, patches[element.id]) : element
      )
    : elements;

interface ElementsProps {
  elements: DesignerElement[];
  /** Editor-only patches, merged here and never passed by export/thumbnail callers. */
  previewPatches?: Record<string, Partial<DesignerElement>> | null;
  /** Symbol definitions from the document, for expanding instances. */
  symbols?: SymbolDefinition[];
  onSelect: SelectHandler;
  onContextMenu?: (elementId: string, clientX: number, clientY: number) => void;
  /**
   * Elements are only draggable under the Move tool. Every other tool needs the
   * pointer for its own interaction, so leaving nodes draggable would steal the
   * press before the tool's handler ever saw it.
   */
  interactive?: boolean;
  /**
   * The artboard background, folded in as the bottom-most layer.
   *
   * An UNCLIPPED adjustment layer transforms everything below it, and in this
   * document model the canvas background IS below everything — so it has to sit
   * inside the fold or the canvas stops matching the server export, which reads
   * the background back with the rest of the page.
   */
  backdrop?: ReactNode;
  /**
   * Bumped when asynchronously-loaded backdrop content (the bg image) becomes
   * ready. An AdjustmentScope CACHES its children; without this the cache is
   * captured before the image arrives and the canvas stays blank forever —
   * the "black canvas on a freshly loaded doc" bug.
   */
  backdropKey?: string | number;
  /**
   * The text element currently open in the inline editor. Its Konva node is
   * hidden while the DOM overlay is up, or both paint the same string at
   * slightly different metrics and the text reads doubled.
   */
  editingTextId?: string | null;
  /**
   * Bumped by the canvas when a drag/transform gesture COMMITS. The cached
   * wrappers (StyledLayer, AdjustmentScope, MaskedLayer, LayerGroup) key their
   * Konva caches on everything EXCEPT geometry — re-rasterising on every drag
   * frame is the cost the keys exist to avoid — but Konva never repaints a
   * cached node when a descendant moves, so without a commit-time bump the
   * bitmap froze at the pre-drag position while the hit region and the
   * Transformer frame tracked the pointer. Folding this into the cache keys
   * refreshes each wrapper exactly once per gesture, through its own effect
   * (which is also what re-applies StyledLayer's explicit padded cache rect).
   */
  geometryNonce?: number;
  /**
   * The designer store's gesture depth. An image skips re-caching its filter
   * pixels while a resize is in flight; this is the canvas-level signal that
   * the gesture is over even when Konva never delivers the per-node
   * `transformend` (its Transformer detaches the nodes before emitting it).
   */
  gestureDepth?: number;
}

const imageCache = new Map<string, HTMLImageElement>();
const cacheListeners = new Set<() => void>();

// The Designer injects its authenticated fetch so the image loader can fall
// back to the same-origin proxy for cross-origin hosts that don't send CORS
// headers (otherwise `crossOrigin="anonymous"` fails and the canvas is blank).
type ImageFetch = (url: string, options?: RequestInit) => Promise<Response>;
let injectedFetch: ImageFetch | null = null;
export const setImageFetch = (fn: ImageFetch | null) => {
  injectedFetch = fn;
};

// Pull an image through the authenticated designer proxy and return a
// same-origin object URL (untainted — usable for both display and export).
const loadViaProxy = async (src: string): Promise<string | null> => {
  if (!injectedFetch) return null;
  try {
    const res = await injectedFetch(
      `/media/designer/proxy?url=${encodeURIComponent(src)}`
    );
    if (!res.ok) return null;
    const blob = await res.blob();
    if (!blob.type.startsWith('image/')) return null;
    return URL.createObjectURL(blob);
  } catch {
    return null;
  }
};

const notifyCacheListeners = () => {
  cacheListeners.forEach((listener) => listener());
};

// Bound the module-level cache and revoke any blob: object URLs (from the proxy
// fallback) on eviction so a long SPA session doesn't leak decoded bitmaps or
// object URLs. Insertion order = eviction order (oldest first).
const MAX_IMAGE_CACHE = 240;
const evictImageCache = () => {
  while (imageCache.size > MAX_IMAGE_CACHE) {
    const oldestKey = imageCache.keys().next().value as string | undefined;
    if (oldestKey === undefined) break;
    const img = imageCache.get(oldestKey);
    imageCache.delete(oldestKey);
    if (img && img.src.startsWith('blob:')) URL.revokeObjectURL(img.src);
  }
};

// Full teardown — call on Designer unmount to release every cached bitmap /
// object URL.
export const clearImageCache = () => {
  imageCache.forEach((img) => {
    if (img.src.startsWith('blob:')) URL.revokeObjectURL(img.src);
  });
  imageCache.clear();
  notifyCacheListeners();
};

const loadImage = (src: string): Promise<HTMLImageElement> => {
  const cached = imageCache.get(src);
  if (cached) return Promise.resolve(cached);
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';

    const finish = (loaded: HTMLImageElement) => {
      imageCache.set(src, loaded);
      evictImageCache();
      notifyCacheListeners();
      resolve(loaded);
    };

    img.onload = () => finish(img);

    img.onerror = () => {
      // Retry once through the same-origin authenticated proxy. This is not
      // only for cross-origin hosts without CORS headers: a same-origin URL
      // can 302 to object storage that sends none, which fails the anonymous
      // load in exactly the same way.
      loadViaProxy(src).then((objectUrl) => {
        if (!objectUrl) {
          notifyCacheListeners();
          reject(new Error('Failed to load image'));
          return;
        }
        const proxied = new Image();
        proxied.onload = () => finish(proxied);
        proxied.onerror = () => {
          notifyCacheListeners();
          reject(new Error('Failed to load image'));
        };
        proxied.src = objectUrl; // same-origin blob — no crossOrigin / no taint
      });
    };

    img.src = src;
  });
};

const subscribeToCache = (listener: () => void) => {
  cacheListeners.add(listener);
  return () => cacheListeners.delete(listener);
};

const getCachedImage = (src: string | undefined) => {
  return src ? imageCache.get(src) || null : null;
};

// Natural pixel size of a loaded image (for crop math). Null if not yet cached.
export const getImageNaturalSize = (src?: string): { width: number; height: number } | null => {
  const img = src ? imageCache.get(src) : null;
  return img ? { width: img.naturalWidth, height: img.naturalHeight } : null;
};

/** Load an image just to learn its pixels — null when it cannot be loaded. */
export const probeImageNaturalSize = (
  src: string
): Promise<{ width: number; height: number } | null> =>
  loadImage(src)
    .then((img) => ({ width: img.naturalWidth, height: img.naturalHeight }))
    .catch(() => null);

export const useLoadedImage = (src: string | undefined) => {
  const image = useSyncExternalStore(
    subscribeToCache,
    () => getCachedImage(src),
    () => getCachedImage(src)
  );

  useEffect(() => {
    if (!src) return;
    if (imageCache.has(src)) return;
    let cancelled = false;
    loadImage(src).catch(() => {
      if (!cancelled) notifyCacheListeners();
    });
    return () => {
      cancelled = true;
    };
  }, [src]);

  return image;
};

const isBitmapLayer = (el: DesignerElement): boolean =>
  (el.type === 'image' || el.type === 'raster') && !!el.src;

const mediaPaintKey = (el: DesignerElement): string =>
  JSON.stringify([
    el.fitMode || 'fill',
    el.focalPoint?.x ?? 0.5,
    el.focalPoint?.y ?? 0.5,
    el.crop ? [el.crop.x, el.crop.y, el.crop.width, el.crop.height] : null,
  ]);

/**
 * A per-layer cache-key fragment: identity for every layer, plus src and load
 * state for bitmap layers. `isReady` is injectable so specs can drive the
 * pending→ready transition without seeding the module cache.
 */
const bitmapLayersKey = (
  els: DesignerElement[],
  isReady: (src: string) => boolean
): string =>
  els
    .map((el) =>
      isBitmapLayer(el)
        ? `${el.id}:${el.src}:${isReady(el.src!) ? 'ready' : 'pending'}`
        : el.id
    )
    .join(',');

/**
 * The cache key for one AdjustmentScope's folded contents.
 *
 * An AdjustmentScope Konva-caches its accumulated layers once, keyed by this
 * value — and it used to be keyed on `backdropKey` alone, which only tracks
 * the BACKGROUND image. On a design with no bg image the key never changed,
 * so a scope whose in-scope image loaded AFTER mount kept the empty buffer it
 * was captured with: the image (and anything else folded in later) never
 * composited, and the stale 0×0 cache also dead-ended hit-testing in the
 * region. This is the `backdropKey` bug class one level up — the third
 * instance after the artboard backdrop and StyledLayer.
 *
 * The key therefore covers: the backdrop (as before), the ids of every folded
 * layer (an insert/delete/reorder under the adjustment rebuilds the cache),
 * and each bitmap layer's src + readiness (load and Replace both rebuild).
 * It also covers every folded layer's GEOMETRY: Konva never repaints a cached
 * node for a moved descendant, so without it the scope's bitmap sat at the
 * pre-drag position for the whole gesture. This is still not "re-rasterise on
 * every frame" in the problematic sense — only scopes whose folded layers
 * actually moved turn their key over, which mid-gesture is the scope holding
 * the dragged element, and the store writes that drive it are rAF-throttled.
 * `geometryGen` is the gesture-commit nonce, which keeps the commit-time
 * rebuild guaranteed even if a future path moves a layer without touching
 * its geometry fields.
 */
export const adjustmentScopeCacheKey = (
  backdropKey: string | number | undefined,
  els: DesignerElement[],
  isReady: (src: string) => boolean = (src) => imageCache.has(src),
  geometryGen?: string | number
): string =>
  `${backdropKey ?? ''}::${bitmapLayersKey(els, isReady)}` +
  `::${els.map(leafGeometryKey).join(',')}${geometryGen != null ? `::g${geometryGen}` : ''}`;

// Convert a DesignerGradient into Konva gradient props for a w×h box.
export const gradientFillProps = (
  g: DesignerGradient | undefined,
  width: number,
  height: number,
  /**
   * Where the node's local origin sits relative to the box's top-left. Zero for
   * every shape whose origin IS the top-left; the ellipse draws from its centre,
   * so its ramp has to be built there or it lands half a box away.
   */
  origin: { x: number; y: number } = { x: 0, y: 0 }
): Record<string, unknown> => {
  if (!g || !g.stops?.length) return {};
  // Stops may carry alpha as 8-digit hex; Konva accepts rgba() everywhere.
  const colorStops = g.stops.flatMap((s) => [s.offset, canvasColor(s.color) as string]);
  const cx = origin.x + width / 2;
  const cy = origin.y + height / 2;
  if (g.type === 'radial') {
    // Matches `buildStyleGradient`: the inner circle may sit off centre.
    const fx = origin.x + (g.focalX ?? 0.5) * width;
    const fy = origin.y + (g.focalY ?? 0.5) * height;
    return {
      fillRadialGradientStartPoint: { x: fx, y: fy },
      fillRadialGradientEndPoint: { x: cx, y: cy },
      fillRadialGradientStartRadius: 0,
      fillRadialGradientEndRadius: Math.max(width, height) / 2,
      fillRadialGradientColorStops: colorStops,
    };
  }
  const angle = ((g.angle ?? 0) * Math.PI) / 180;
  const dx = (Math.cos(angle) * width) / 2;
  const dy = (Math.sin(angle) * height) / 2;
  return {
    fillLinearGradientStartPoint: { x: cx - dx, y: cy - dy },
    fillLinearGradientEndPoint: { x: cx + dx, y: cy + dy },
    fillLinearGradientColorStops: colorStops,
  };
};

// ---- Rich text measurement -------------------------------------------------
let _measureCanvas: HTMLCanvasElement | null = null;
let _measureCtx: CanvasRenderingContext2D | null = null;

const getMeasureCtx = (): CanvasRenderingContext2D | null => {
  if (typeof document === 'undefined') return null;
  if (!_measureCtx) {
    _measureCanvas = document.createElement('canvas');
    _measureCtx = _measureCanvas.getContext('2d');
  }
  return _measureCtx;
};

/**
 * Konva has no numeric weight of its own — it pastes `fontStyle` straight into
 * the canvas font shorthand, so a NUMBER belongs there. Collapsing to
 * bold/normal threw away every weight between: a 200 hairline painted at 400 on
 * the canvas while the server exported it at 200.
 */
const konvaWeight = (weight: number | undefined, italic: boolean): string =>
  `${italic ? 'italic ' : ''}${weight ?? 400}`;

const buildRunFont = (run: TextRun, el: DesignerElement): string => {
  const style = (run.fontStyle ?? el.fontStyle) === 'italic' ? 'italic ' : '';
  const weight = run.fontWeight ?? el.fontWeight ?? 400;
  const size = run.fontSize ?? el.fontSize ?? 16;
  const family = run.fontFamily ?? el.fontFamily ?? 'Arial';
  return `${style}${weight} ${size}px ${family}`.trim();
};

/**
 * Rich runs are measured with the element's tracking, the way the server does
 * it. Without this the canvas wrapped a tracked paragraph at different words
 * than the export, and `letterSpacing` silently applied to flat text only.
 */
const measureRunWidth = (text: string, run: TextRun, el: DesignerElement): number => {
  const ctx = getMeasureCtx();
  const spacing = el.letterSpacing || 0;
  if (!ctx) return text.length * ((run.fontSize ?? el.fontSize ?? 16) * 0.6 + spacing);
  ctx.font = buildRunFont(run, el);
  return measureLineWidth(text, 0, spacing, (t) => ctx.measureText(t).width);
};

interface RichSegment {
  text: string;
  x: number;
  y: number;
  run: TextRun;
  element: DesignerElement;
  /** A paragraph break (or the end of the text) follows this segment. */
  endsParagraph?: boolean;
}

const layoutRichRuns = (runs: TextRun[], el: DesignerElement): RichSegment[] => {
  const maxWidth = el.width;
  const baseSize = runs[0]?.fontSize ?? el.fontSize ?? 16;
  const baseLineHeight = (el.lineHeight ?? 1.2) * baseSize;
  const segments: RichSegment[] = [];

  let x = 0;
  let y = 0;
  let lineMaxHeight = baseLineHeight;

  const advanceLine = () => {
    x = 0;
    y += lineMaxHeight;
    lineMaxHeight = baseLineHeight;
  };

  for (const run of runs) {
    if (!run.text) continue;
    const runLineHeight = (el.lineHeight ?? 1.2) * (run.fontSize ?? el.fontSize ?? 16);
    lineMaxHeight = Math.max(lineMaxHeight, runLineHeight);

    const paragraphs = run.text.split('\n');

    for (let pi = 0; pi < paragraphs.length; pi++) {
      const words = paragraphs[pi].split(' ');

      for (let wi = 0; wi < words.length; wi++) {
        const raw = words[wi];
        if (raw === '') {
          const spw = measureRunWidth(' ', run, el);
          if (x + spw > maxWidth && x > 0) advanceLine();
          x += spw;
          continue;
        }
        const displayWord = wi < words.length - 1 ? raw + ' ' : raw;
        const wordWidth = measureRunWidth(displayWord, run, el);

        if (x > 0 && x + wordWidth > maxWidth) advanceLine();

        segments.push({
          text: displayWord,
          x,
          y,
          run: { ...run },
          element: el,
        });
        x += wordWidth;
      }

      if (pi < paragraphs.length - 1) {
        // Justify needs to know which lines END a paragraph — those stay
        // left-aligned, the way CSS `text-align: justify` behaves.
        const last = segments[segments.length - 1];
        if (last) last.endsParagraph = true;
        advanceLine();
      }
    }
  }

  const last = segments[segments.length - 1];
  if (last) last.endsParagraph = true;

  return segments;
};

// Apply alignment offset to laid-out segments
const applyAlignment = (segments: RichSegment[], el: DesignerElement): RichSegment[] => {
  const align = el.align || 'left';
  if (align === 'left') return segments;

  // Group segments by line (y-position) and compute per-line offset
  const lineMap = new Map<number, { segments: RichSegment[]; totalWidth: number }>();
  for (const seg of segments) {
    let entry = lineMap.get(seg.y);
    if (!entry) {
      entry = { segments: [], totalWidth: 0 };
      lineMap.set(seg.y, entry);
    }
    entry.segments.push(seg);
  }

  const result: RichSegment[] = [];
  for (const [, entry] of lineMap) {
    const lastSeg = entry.segments[entry.segments.length - 1];
    const lineEnd = lastSeg.x + measureRunWidth(lastSeg.text, lastSeg.run, el);

    if (align === 'justify') {
      // Extra width goes into the gaps BETWEEN words; a paragraph's last line
      // keeps its natural spacing.
      const extra = el.width - lineEnd;
      const gaps = entry.segments.length - 1;
      if (extra > 0 && gaps > 0 && !lastSeg.endsParagraph) {
        const perGap = extra / gaps;
        entry.segments.forEach((seg, i) => {
          result.push({ ...seg, x: seg.x + perGap * i });
        });
        continue;
      }
      for (const seg of entry.segments) result.push(seg);
      continue;
    }

    const offset = align === 'center' ? (el.width - lineEnd) / 2 : el.width - lineEnd;

    for (const seg of entry.segments) {
      result.push({ ...seg, x: seg.x + offset });
    }
  }
  return result;
};

interface ImageNodeProps {
  element: DesignerElement;
  onSelect: SelectHandler;
  onContextMenu?: (elementId: string, clientX: number, clientY: number) => void;
  interactive: boolean;
  /** True when the layer is locked itself or inherits a locked parent group. */
  locked?: boolean;
  gestureDepth?: number;
}

/**
 * Clip path for a shape mask, in the masked element's local box space.
 *
 * The server renderer (`design-render.service.ts` traceMask) is the contract
 * this has to match, because the mask a user sees on the canvas must be the
 * mask in the export. The star used to be hand-rolled here as a CIRCULAR star
 * from `min(w, h) / 2` while the server traces the SHARED `starPoints`
 * generator — ellipse-inscribed, stretched with the box — so a non-square
 * image masked by a star clipped to a different shape on screen than in the
 * PDF. The star (and every other branch) now traces exactly what the server
 * traces.
 */
export const shapeMaskClipFunc = (
  mask: { shape?: string; cornerRadius?: number },
  width: number,
  height: number
) => {
  const shape = mask.shape || 'ellipse';
  return (ctx: any) => {
    const w = width;
    const h = height;
    if (shape === 'ellipse') {
      ctx.ellipse(w / 2, h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
    } else if (shape === 'rounded-rect') {
      const r = mask.cornerRadius || 8;
      ctx.beginPath();
      ctx.moveTo(r, 0);
      ctx.arcTo(w, 0, w, h, r);
      ctx.arcTo(w, h, 0, h, r);
      ctx.arcTo(0, h, 0, 0, r);
      ctx.arcTo(0, 0, w, 0, r);
      ctx.closePath();
    } else if (shape === 'triangle') {
      ctx.beginPath();
      ctx.moveTo(w / 2, 0);
      ctx.lineTo(w, h);
      ctx.lineTo(0, h);
      ctx.closePath();
    } else if (shape === 'star') {
      const pts = starPoints(w, h);
      ctx.beginPath();
      pts.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
      ctx.closePath();
    } else if (shape === 'hexagon') {
      const cx = w / 2;
      const cy = h / 2;
      const r = Math.min(w, h) / 2;
      ctx.beginPath();
      for (let i = 0; i < 6; i++) {
        const angle = (Math.PI / 3) * i - Math.PI / 6;
        const px = cx + Math.cos(angle) * r;
        const py = cy + Math.sin(angle) * r;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
    } else if (shape === 'heart') {
      const cw = w;
      const ch = h;
      ctx.beginPath();
      ctx.moveTo(cw / 2, ch * 0.75);
      ctx.bezierCurveTo(cw * 0.1, ch * 0.4, cw * 0.1, ch * 0.05, cw / 2, ch * 0.25);
      ctx.bezierCurveTo(cw * 0.9, ch * 0.05, cw * 0.9, ch * 0.4, cw / 2, ch * 0.75);
      ctx.closePath();
    }
  };
};

const ImageNode: FC<ImageNodeProps> = ({ element, onSelect, onContextMenu, interactive, locked, gestureDepth }) => {
  const loaded = useLoadedImage(element.src);
  // A raster layer draws from its live paint buffer while it is being edited —
  // the uploaded `src` only catches up when the stroke commits, so rendering
  // from `src` alone would lag a whole stroke behind the cursor.
  const liveBuffer = element.type === 'raster' ? getBuffer(element.id) : undefined;
  const image = (liveBuffer as unknown as HTMLImageElement | undefined) || loaded;
  const imageRef = useRef<Konva.Image>(null);
  const flipX = element.flipX ? -1 : 1;
  const flipY = element.flipY ? -1 : 1;
  const debounceRef = useRef<NodeJS.Timeout | null>(null);
  const [filterKey, setFilterKey] = useState(0);
  const [transformInFlight, setTransformInFlight] = useState(false);
  // Konva's Transformer.destroy() detaches its nodes before firing the final
  // per-node `transformend`, so a resize interrupted by Escape, a tool switch,
  // or undo never reaches this node's handler below. The canvas still ends the
  // store gesture (see #1423's runGestureCommit), and that is the authoritative
  // signal that no transform is in flight. Clear the latch on that transition,
  // and keep the guard honest even if React coalesces the start and end into a
  // single render where the prop never appears to change.
  const [lastGestureDepth, setLastGestureDepth] = useState(gestureDepth);
  if (gestureDepth !== lastGestureDepth) {
    setLastGestureDepth(gestureDepth);
    if (gestureDepth === 0) setTransformInFlight(false);
  }
  const isTransforming = transformInFlight && gestureDepth !== 0;
  // While the bitmap resolves, the box used to paint nothing — a pulsing
  // placeholder reads as loading instead of a hole in the layout.
  const [shimmer, setShimmer] = useState(false);
  useEffect(() => {
    if (image || !element.src) return;
    const timer = setInterval(() => setShimmer((on) => !on), 700);
    return () => clearInterval(timer);
  }, [image, element.src]);

  const geometry = computeMediaDraw({
    sourceWidth: image?.naturalWidth || element.naturalWidth || element.width,
    sourceHeight: image?.naturalHeight || element.naturalHeight || element.height,
    targetWidth: element.width,
    targetHeight: element.height,
    crop: element.crop,
    fitMode: element.fitMode,
    focalPoint: element.focalPoint,
  });
  const drawBox = geometry.destination;
  const crop = geometry.source;
  const mediaKey = mediaPaintKey(element);

  useEffect(() => {
    const node = imageRef.current;
    if (!node) return;

    if (hasFilterEffect(element.filters)) {
      // The SAME pixel code the server runs, as a Konva filter — the trick
      // `AdjustmentScope` already uses. Konva's own filters were the wrong
      // units: `Brighten` is neutral at 0 where CSS `brightness` is neutral at
      // 1, so a 0.5 darken brightened the image and 1.5 blew it to white.
      const tokens = element.filters as string[];
      const radius = blurFilterRadius(tokens);
      const filters: Array<(imageData: ImageData) => void> = [];
      if (radius > 0) {
        filters.push(Konva.Filters.Blur);
        node.blurRadius(radius);
      }
      filters.push((imageData: ImageData) => applyFilterTokens(imageData.data, tokens));
      node.filters(filters as never);
    } else {
      node.filters([]);
      node.clearCache();
    }

    // Cancel any pending re-cache when a resize starts; the gesture-end pass
    // below schedules the one that matters.
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    if (isTransforming) return;
    debounceRef.current = setTimeout(() => {
      setFilterKey((k) => k + 1);
    }, 150);
    // `image` is a dep so a bitmap that loads AFTER the debounce (proxy / cold
    // cache) re-triggers the cache pass — otherwise the node was cached empty and
    // stays permanently blank.
  }, [element.filters, element.width, element.height, isTransforming, image]);

  useEffect(() => {
    const node = imageRef.current;
    if (!node) return;

    if (element.filters?.length) {
      node.cache();
      node.getLayer()?.batchDraw();
    }
  }, [filterKey, image, mediaKey, element.filters?.length]);

  const textMask = element.mask?.type === 'text' ? element.mask : undefined;
  const shapeMask = element.mask?.type === 'shape' ? element.mask : undefined;

  const textMaskCanvas = React.useMemo(() => {
    if (!textMask?.text) return null;
    const canvas = document.createElement('canvas');
    canvas.width = element.width;
    canvas.height = element.height;
    const mctx = canvas.getContext('2d');
    if (!mctx) return null;
    const fontFamily = textMask.fontFamily || 'sans-serif';
    const fontWeight = textMask.fontWeight ?? 700;
    const fontSize = Math.max(8, Math.round(element.height * 0.85));
    mctx.font = `${fontWeight} ${fontSize}px ${fontFamily}`;
    mctx.textAlign = 'center';
    mctx.textBaseline = 'middle';
    mctx.fillStyle = '#ffffff';
    mctx.fillText(textMask.text, element.width / 2, element.height / 2);
    return canvas;
  }, [textMask, element.width, element.height]);

  const clipFunc = shapeMask
    ? shapeMaskClipFunc(shapeMask, element.width, element.height)
    : undefined;

  return (
    <Group
      id={element.id}
      x={element.x}
      y={element.y}
      width={element.width}
      height={element.height}
      rotation={element.rotation}
      opacity={element.opacity}
      draggable={!locked && !element.locked && interactive && layerListensForHits(element)}
      listening={layerListensForHits(element)}
      clipFunc={clipFunc}
      onClick={(e) => onSelect(element.id, e)}
      onTap={(e) => onSelect(element.id, e)}
      onContextMenu={(e) => {
        e.evt.preventDefault();
        e.evt.stopPropagation();
        onSelect(element.id, e);
        onContextMenu?.(element.id, e.evt.clientX, e.evt.clientY);
      }}
      onTransformStart={() => setTransformInFlight(true)}
      onTransformEnd={() => {
        setTransformInFlight(false);
        // Re-cache filters immediately after a transform finishes.
        setFilterKey((k) => k + 1);
      }}
    >
      {!image && element.src && (
        <Rect
          x={0}
          y={0}
          width={element.width}
          height={element.height}
          fill="#808080"
          opacity={shimmer ? 0.22 : 0.1}
          cornerRadius={element.borderRadius || 0}
          listening={false}
        />
      )}
      <KonvaImage
        ref={imageRef}
        image={image || undefined}
        x={(element.flipX ? element.width : 0) + (element.flipX ? -drawBox.x : drawBox.x)}
        y={(element.flipY ? element.height : 0) + (element.flipY ? -drawBox.y : drawBox.y)}
        scaleX={flipX}
        scaleY={flipY}
        width={drawBox.width}
        height={drawBox.height}
        crop={crop}
        cornerRadius={element.mask ? 0 : (element.borderRadius || 0)}
      />
      {textMaskCanvas && (
        <Shape
          x={0}
          y={0}
          width={element.width}
          height={element.height}
          listening={false}
          sceneFunc={(ctx) => {
            ctx.save();
            ctx.globalCompositeOperation = 'destination-in';
            ctx.drawImage(textMaskCanvas, 0, 0);
            ctx.restore();
          }}
        />
      )}
      {!element.mask && element.stroke && (
        <Rect
          x={0}
          y={0}
          width={element.width}
          height={element.height}
          stroke={canvasColor(element.stroke)}
          strokeWidth={element.strokeWidth || 1}
          cornerRadius={element.borderRadius || 0}
          listening={false}
        />
      )}
    </Group>
  );
};

interface IconNodeProps {
  element: DesignerElement;
  onSelect: SelectHandler;
  onContextMenu?: (elementId: string, clientX: number, clientY: number) => void;
  interactive: boolean;
  /** True when the layer is locked itself or inherits a locked parent group. */
  locked?: boolean;
}

const IconNode: FC<IconNodeProps> = ({ element, onSelect, onContextMenu, interactive, locked }) => {
  const imageRef = useRef<Konva.Image>(null);
  const [imageObj, setImageObj] = useState<HTMLImageElement | null>(null);

  useEffect(() => {
    if (!element.src) return;
    // Not every collection draws on Iconify's 24 grid; an icon carries its own
    // viewBox when it differs, or it renders cropped inside its box.
    const dataUrl = wrapIconSvgDataUrl(
      element.src,
      element.width,
      element.height,
      element.fill,
      element.viewBox
    );
    const img = new Image();
    img.onload = () => setImageObj(img);
    img.src = dataUrl;
  }, [element.src, element.viewBox, element.fill, element.width, element.height]);

  return (
    <Group
      id={element.id}
      x={element.x}
      y={element.y}
      width={element.width}
      height={element.height}
      rotation={element.rotation}
      opacity={element.opacity}
      draggable={!locked && !element.locked && interactive}
      onClick={(e) => onSelect(element.id, e)}
      onTap={(e) => onSelect(element.id, e)}
      onContextMenu={(e) => {
        e.evt.preventDefault();
        e.evt.stopPropagation();
        onSelect(element.id, e);
        onContextMenu?.(element.id, e.evt.clientX, e.evt.clientY);
      }}
    >
      <KonvaImage
        ref={imageRef}
        image={imageObj || undefined}
        width={element.width}
        height={element.height}
        cornerRadius={element.borderRadius || 0}
      />
      {element.stroke && (
        <Rect
          x={0}
          y={0}
          width={element.width}
          height={element.height}
          stroke={canvasColor(element.stroke)}
          strokeWidth={element.strokeWidth || 1}
          cornerRadius={element.borderRadius || 0}
          listening={false}
        />
      )}
    </Group>
  );
};

/**
 * The stroke options Konva expresses natively. Anything absent stays absent
 * rather than being defaulted, so a layer without stroke options renders
 * exactly as it did before they existed.
 */
export const konvaStrokeProps = (
  style: DesignerElement['strokeStyle']
): Record<string, unknown> => {
  if (!style) return {};
  const props: Record<string, unknown> = {};
  if (style.dash?.length) props.dash = style.dash;
  if (style.dashOffset) props.dashOffset = style.dashOffset;
  if (style.lineCap) props.lineCap = style.lineCap;
  if (style.lineJoin) props.lineJoin = style.lineJoin;
  if (style.miterLimit) props.miterLimit = style.miterLimit;
  return props;
};

/**
 * Arrowheads, which neither Konva nor canvas has. Traced from the shared
 * geometry so the head is the same shape here, in the PDF and in a rendered
 * frame.
 */
const ArrowHeads: FC<{ element: DesignerElement; points: { x: number; y: number }[] }> = ({
  element,
  points,
}) => {
  const style = element.strokeStyle;
  if (!style?.arrowStart && !style?.arrowEnd) return null;
  const ends = strokeEndpoints(points);
  if (!ends) return null;
  const width = element.strokeWidth || 1;
  const heads = [
    arrowHeadPoints(style.arrowStart || 'none', ends.start, ends.startAngle, width),
    arrowHeadPoints(style.arrowEnd || 'none', ends.end, ends.endAngle, width),
  ].filter((p) => p.length);
  if (!heads.length) return null;

  return (
    <>
      {heads.map((pts, i) => (
        <Line
          key={i}
          x={element.x}
          y={element.y}
          rotation={element.rotation}
          points={pts.flatMap((p) => [p.x, p.y])}
          closed
          fill={canvasColor(element.stroke || element.fill || '#000000')}
          listening={false}
        />
      ))}
    </>
  );
};

/**
 * Wraps a leaf in its painted layer mask, if it has one.
 *
 * A component rather than a branch inside `renderLeaf` because loading the mask
 * bitmap needs a hook, and `renderLeaf` is a plain function called in a loop.
 */
const MaskedLeaf: FC<{
  element: DesignerElement;
  geometryNonce?: number;
  children: ReactNode;
}> = ({ element, geometryNonce, children }) => {
  const mask = useLoadedImage(
    element.maskEnabled === false ? undefined : element.maskSrc
  );
  const live = getBuffer(`${element.id}:mask`);
  const stencil = (live as HTMLCanvasElement | undefined) || mask;
  if (!stencil || element.maskEnabled === false) return <>{children}</>;
  return (
    <MaskedLayer
      element={element}
      mask={stencil}
      cacheKey={maskedLeafCacheKey(element, geometryNonce)}
    >
      {children}
    </MaskedLayer>
  );
};

/**
 * A fill's appearance as a cache-key fragment: solid `fill`, shape/text
 * `fillGradient`, and fill-layer `fillStyle` all change the pixels a cached
 * leaf paints. Any fill-only edit (including an editor-only gradient preview)
 * must turn this over, while an unchanged layer keeps the same value.
 */
export const fillAppearanceCacheKey = (
  el: Pick<DesignerElement, 'fill' | 'fillGradient' | 'fillStyle'>
): string =>
  JSON.stringify([el.fill ?? null, el.fillGradient ?? null, el.fillStyle ?? null]);

/**
 * One layer's geometry, media crop, and fill appearance as a cache-key fragment.
 * Fill-only edits and previews must re-rasterise every wrapper that caches the leaf.
 *
 * Folded into a layer's OWN wrapper keys (and into the key of any cached
 * scope that folds the layer in), so a wrapper re-rasterises when the layer
 * it buffers moves or paints another source window — and only then. During
 * a drag the ephemeral store writes re-render per rAF frame, so the dragged
 * element's own cached wrappers track the frame live while every other
 * layer's key (and buffer) stays put. Mirrors `geometrySignature` in
 * use-geometry-nonce.ts.
 */
const leafGeometryKey = (el: DesignerElement): string =>
  `${el.x},${el.y},${el.width},${el.height},${el.rotation ?? 0}` +
  `,${el.flipX ? 1 : 0},${el.flipY ? 1 : 0}` +
  (isBitmapLayer(el) ? `:${mediaPaintKey(el)}` : '') +
  `:fill-${fillAppearanceCacheKey(el)}`;

/**
 * The MaskedLayer cache key for a leaf. It folds the same leaf key as every
 * other wrapper, so a fill-only edit invalidates a masked layer as well.
 */
export const maskedLeafCacheKey = (
  element: DesignerElement,
  geometryGen?: string | number
): string =>
  `${element.maskSrc ?? ''}:${leafGeometryKey(element)}:${geometryGen ?? 0}`;

/**
 * The LayerGroup cache key for a group's visible leaves. Fill changes on any
 * grouped leaf turn the group's cached composite over; unchanged groups keep
 * their buffer.
 */
export const groupScopeCacheKey = (
  childCount: number,
  leaves: DesignerElement[],
  geometryGen?: string | number
): string =>
  `${childCount}:${leaves.map(leafGeometryKey).join(',')}:${geometryGen ?? 0}`;

/**
 * The StyledLayer cache key for a leaf.
 *
 * StyledLayer Konva-caches its buffer in an effect keyed partly on this value,
 * and an image's bitmap arrives ASYNCHRONOUSLY after mount — so a styled image
 * keyed on its id alone was buffered blank on first render and never rebuilt,
 * the same bug class `backdropKey` documents for the artboard background (and
 * the filter-cache fix at ImageNode). Folding the load state into the key
 * forces a re-cache the moment the bitmap lands.
 *
 * The layer's own geometry IS part of the key: the styled buffer is cached in
 * scene space, so a buffer keyed without it kept painting at the pre-drag
 * position for the whole gesture and only snapped on drop. Because only the
 * dragged element's geometry changes mid-gesture, only ITS wrapper
 * re-rasterises per (rAF-throttled) frame — the cost the keys exist to avoid
 * was re-rasterising EVERY styled layer on every frame, which this does not
 * do. `geometryGen` is the gesture-commit nonce (see `geometryNonce` on
 * `CanvasElements`), which still turns the key over once on commit.
 */
export const styledLeafCacheKey = (
  element: DesignerElement,
  image: HTMLImageElement | null,
  geometryGen?: string | number,
  maskReady = true
): string => {
  const mask = element.maskEnabled === false || !element.maskSrc
    ? 'unmasked'
    : element.maskFileId || element.maskSrc;
  const media = element.type === 'image' || element.type === 'raster'
    ? `:${JSON.stringify([
        element.src || '', element.crop || null, element.fitMode || null,
        element.focalPoint || null, element.filters || [],
      ])}`
    : '';
  return `${element.id}:${image ? 'ready' : 'pending'}:${leafGeometryKey(element)}:${mask}` +
    `:mask-${maskReady ? 'ready' : 'pending'}${media}` +
    `${geometryGen != null ? `:${geometryGen}` : ''}`;
};

/**
 * Wraps a leaf in its layer effects, if it has any.
 *
 * Unstyled layers go through untouched, so the common case pays nothing for
 * this and renders byte-for-byte as it did before effects existed.
 */
const StyledLeaf: FC<{
  element: DesignerElement;
  geometryNonce?: number;
  children: ReactNode;
}> = ({ element, geometryNonce, children }) => {
  // Subscribes to the image cache; null until the bitmap is ready. Non-image
  // layers pass no src, so their key is stable and nothing re-caches for them.
  const image = useLoadedImage(
    element.type === 'image' || element.type === 'raster' ? element.src : undefined
  );
  const maskImage = useLoadedImage(
    element.maskEnabled === false ? undefined : element.maskSrc
  );
  const liveMask = getBuffer(`${element.id}:mask`);
  const maskReady = element.maskEnabled === false || !element.maskSrc || !!liveMask || !!maskImage;
  // Frosted glass draws BEFORE the layer, from the pixels already beneath it.
  const backdrop = element.backdropFilter ? (
    <BackdropFilterShape key={`${element.id}-backdrop`} element={element} />
  ) : null;
  const styled = hasLayerStyles(element) ? (
    <StyledLayer
      element={element}
      cacheKey={styledLeafCacheKey(element, image, geometryNonce, maskReady)}
    >
      {children}
    </StyledLayer>
  ) : (
    children
  );

  // The eleven non-native blend modes need the backdrop, which only the
  // capture/blend sandwich can give them — see `CustomBlendLayer`.
  const composited = isNativeBlend(element.blendMode) ? (
    styled
  ) : (
    <CustomBlendLayer element={element}>{styled}</CustomBlendLayer>
  );

  return (
    <>
      {backdrop}
      {composited}
    </>
  );
};

/**
 * The instance's own hit node.
 *
 * `expandSymbols` replaces an instance with its namespaced children, so no
 * Konva node carries the instance id — and the Transformer, which binds with
 * `stage.findOne('#' + id)`, found nothing to attach to: a symbol instance
 * (every AI-composed CTA lockup) could be selected but neither resized nor
 * drag-moved. This transparent rect sits at the instance's box, keyed by its
 * id, rendered just before the instance's first expanded child so it stacks
 * exactly where the instance itself would. Its transform writes back through
 * the ordinary element patch path, and `expandSymbolInstance` scales the
 * plate, the label box and the font proportionally from the new size.
 */
const SymbolHitRect: FC<{
  instance: DesignerElement;
  onSelect: SelectHandler;
  onContextMenu?: (elementId: string, clientX: number, clientY: number) => void;
  interactive: boolean;
  locked?: boolean;
}> = ({ instance, onSelect, onContextMenu, interactive, locked }) => (
  <Rect
    id={instance.id}
    x={instance.x}
    y={instance.y}
    width={instance.width}
    height={instance.height}
    rotation={instance.rotation}
    // Invisible paint but a real hit surface: Konva's hit graph keys on the
    // shape, not the fill's alpha.
    fill="rgba(0,0,0,0)"
    draggable={!locked && !instance.locked && interactive}
    onClick={(e) => onSelect(instance.id, e)}
    onTap={(e) => onSelect(instance.id, e)}
    onContextMenu={(e) => {
      e.evt.preventDefault();
      e.evt.stopPropagation();
      onSelect(instance.id, e);
      onContextMenu?.(instance.id, e.evt.clientX, e.evt.clientY);
    }}
  />
);

/**
 * Every visible leaf under a tree node, recursively. Used to derive an
 * AdjustmentScope's cache key from the layers folded into it — hidden members
 * are excluded so a visibility toggle also rebuilds the scope's cache (a
 * cached scope would otherwise keep showing the hidden layer).
 */
const collectVisibleLeaves = (nodes: LayerNode[]): DesignerElement[] =>
  nodes.flatMap((n) => {
    if (n.element.hidden) return [];
    return n.children.length ? collectVisibleLeaves(n.children) : [n.element];
  });

export const CanvasElements: FC<ElementsProps> = ({
  elements,
  previewPatches,
  symbols,
  onSelect,
  onContextMenu,
  interactive = true,
  backdrop,
  backdropKey,
  editingTextId,
  geometryNonce,
  gestureDepth,
}) => {
  const projected = useMemo(
    () => projectElementPreview(elements, previewPatches),
    [elements, previewPatches]
  );
  // Symbol instances expand to ordinary elements before the tree is built, so
  // nothing below here needs to know symbols exist — the same contract the
  // server renderer follows.
  const expanded = useMemo(() => expandSymbols(projected, symbols), [projected, symbols]);
  const tree = useMemo(() => buildLayerTree(expanded), [expanded]);
  // Lock is inherited: a layer inside a locked group cannot be dragged or
  // transformed even though its own `locked` flag is false. Resolve the whole
  // set once per render, then every node (and its Transformer binding) reads it.
  const lockedIds = useMemo(() => effectivelyLockedIds(expanded), [expanded]);
  const instanceLockedIds = useMemo(() => effectivelyLockedIds(projected), [projected]);

  // Re-render when ANY bitmap in the tree finishes loading (or fails). Each
  // AdjustmentScope derives its cache key from the load state of the images
  // folded into it during render (see adjustmentScopeCacheKey), so this one
  // subscription is what makes a pending→ready transition reach the scope —
  // the scope's own effect only re-runs when the key changes.
  useSyncExternalStore(
    subscribeToCache,
    () => bitmapLayersKey(expanded, (src) => imageCache.has(src)),
    () => bitmapLayersKey(expanded, (src) => imageCache.has(src))
  );

  // Where each instance's hit rect goes: just before the first VISIBLE expanded
  // child carrying its namespace, keyed by that child's id. A hidden instance
  // expands to all-hidden children and gets no rect — same as any hidden layer.
  const symbolHitAnchors = useMemo(() => {
    const anchors = new Map<string, DesignerElement>();
    const claimed = new Set<string>();
    for (const el of expanded) {
      if (el.hidden) continue;
      const sep = el.id.indexOf('::');
      if (sep === -1) continue;
      const instanceId = el.id.slice(0, sep);
      if (claimed.has(instanceId)) continue;
      claimed.add(instanceId);
      const instance = elements.find(
        (c) => c.id === instanceId && c.type === 'symbol'
      );
      if (instance) anchors.set(el.id, instance);
    }
    return anchors;
  }, [expanded, elements]);

  const renderLeaf = (sourceEl: DesignerElement): ReactNode => {
        const el = projectTextOrientation(sourceEl);
        const locked = lockedIds.has(el.id);
        // A styled layer draws inside StyledLayer, which owns the blend and the
        // opacity so they apply to the finished stack rather than to the bare
        // layer — the server's `ignoreBlend`, for the same reason.
        const styled = hasLayerStyles(el);
        const commonProps = {
          id: el.id,
          x: el.x,
          y: el.y,
          width: el.width,
          height: el.height,
          rotation: el.rotation,
          // The id only ever names a text element, so gating here (rather than
          // per text branch) is what hides the node under the edit overlay for
          // flat, rich, staggered and on-path text alike.
          visible: el.id !== editingTextId,
          // Flip mirrors about the element's centre, for EVERY layer type. The
          // Flip control is offered for any selection but was only ever honoured
          // inside ImageNode, so flipping text or a shape did nothing on the
          // canvas and mirrored it in the export. Konva applies scale after the
          // rotation, about the node origin, so the offset re-centres it.
          scaleX: el.flipX ? -1 : 1,
          scaleY: el.flipY ? -1 : 1,
          offsetX: el.flipX ? el.width : 0,
          offsetY: el.flipY ? el.height : 0,
          opacity: styled ? 1 : el.opacity,
          // Native blends composite for free. The other eleven resolve to
          // undefined here and are composited by `CustomBlendLayer`, which
          // wraps this leaf and blends it against the captured backdrop.
          globalCompositeOperation: (styled
            ? undefined
            : blendPropFor(el.blendMode)) as never,
          // Dash, cap and join map straight onto Konva; arrowheads do not, and
          // are drawn as their own Shape below.
          ...konvaStrokeProps(el.strokeStyle),
          draggable: !locked && interactive,
          onClick: (e: Konva.KonvaEventObject<MouseEvent>) => onSelect(el.id, e),
          onTap: (e: Konva.KonvaEventObject<TouchEvent>) => onSelect(el.id, e),
          onContextMenu: (e: Konva.KonvaEventObject<MouseEvent>) => {
            e.evt.preventDefault();
            e.evt.stopPropagation();
            onSelect(el.id, e);
            onContextMenu?.(el.id, e.evt.clientX, e.evt.clientY);
          },
        };

        switch (el.type) {
          case 'text': {
            const shadow = el.textShadow;
            const outline = el.textStroke;
            const fontStyle = konvaWeight(el.fontWeight, el.fontStyle === 'italic');
            const curve = el.curve ?? 0;
            // Konva's fill resolve prefers a plain `fill` colour over the
            // gradient props when both are set, so the colour has to be gated
            // off — the same rule the shape branches follow.
            const hasGrad = !!el.fillGradient?.stops?.length;
            // Shared with the server, which walks the same arc a glyph at a
            // time. Deriving it here independently is how a positive Arc Angle
            // ended up putting the baseline a full radius below the element.
            const textPathData = el.textPath
              ? el.textPath
              : arcPathData(el.width, curve, el.height, el.verticalAlign);

            // Rich text: flatten runs into one string for curved text,
            // or render each run segment individually for straight text.
            if (el.richText?.length) {
              if (textPathData) {
                const flatText = el.richText.map((r) => r.text).join('');
                return (
                  <TextPath
                    key={el.id}
                    {...commonProps}
                    {...fullBoxHitProps(el.width, el.height)}
                    data={textPathData}
                    text={flatText}
                    {...gradientFillProps(el.fillGradient, el.width, el.height)}
                    // The server offsets the run along the path for centre/right;
                    // without this the canvas always started at the path origin.
                    align={el.align || 'left'}
                    letterSpacing={el.letterSpacing || 0}
                    fontFamily={el.fontFamily || 'Arial'}
                    fontSize={el.fontSize || 16}
                    fontStyle={fontStyle}
                    fill={hasGrad ? undefined : canvasColor(el.fill || '#000000')}
                    shadowColor={canvasColor(shadow?.color)}
                    shadowBlur={shadow?.blur}
                    shadowOffsetX={shadow?.offsetX}
                    shadowOffsetY={shadow?.offsetY}
                    shadowEnabled={!!shadow}
                    stroke={canvasColor(outline?.color)}
                    strokeWidth={outline?.width}
                    fillAfterStrokeEnabled={!!outline}
                  />
                );
              }

              const runFontStyle = (run: TextRun) =>
                konvaWeight(
                  run.fontWeight ?? el.fontWeight,
                  (run.fontStyle ?? el.fontStyle) === 'italic'
                );

              const autoFit = fitDesignerRichText(el);
              const autoFitTop = autoFit
                ? el.verticalAlign === 'middle'
                  ? Math.max(0, (el.height - autoFit.height) / 2)
                  : el.verticalAlign === 'bottom'
                  ? Math.max(0, el.height - autoFit.height)
                  : 0
                : 0;
              const segments = autoFit
                ? autoFit.segments.map((seg) => ({
                    ...seg,
                    y: seg.y + autoFitTop,
                    element: el,
                  }))
                : applyAlignment(layoutRichRuns(el.richText, el), el);

              return (
                <Group key={el.id} {...commonProps}>
                  <Rect x={0} y={0} width={el.width} height={el.height} fill="rgba(0,0,0,0)" />
                  {segments.map((seg, i) => (
                    <KonvaText
                      key={`${seg.x}-${seg.y}-${seg.text}-${seg.run.fontFamily}-${seg.run.fontSize}-${seg.run.fontStyle}-${seg.run.fontWeight}-${seg.run.fill}-${seg.run.underline ? 'u' : 'n'}-${seg.run.lineThrough ? 's' : 'n'}`}
                      x={seg.x}
                      y={seg.y}
                      text={seg.text}
                      fontFamily={seg.run.fontFamily || el.fontFamily || 'Arial'}
                      fontSize={seg.run.fontSize || el.fontSize || 16}
                      fontStyle={runFontStyle(seg.run)}
                      letterSpacing={el.letterSpacing || 0}
                      {...(seg.run.fill
                        ? {}
                        : gradientFillProps(el.fillGradient, el.width, el.height))}
                      fill={
                        canvasColor(seg.run.fill) ||
                        (hasGrad ? undefined : canvasColor(el.fill || '#000000'))
                      }
                      textDecoration={
                        [
                          seg.run.underline ? 'underline' : '',
                          seg.run.lineThrough ? 'line-through' : '',
                        ]
                          .filter(Boolean)
                          .join(' ') || undefined
                      }
                      shadowColor={canvasColor(shadow?.color)}
                      shadowBlur={shadow?.blur}
                      shadowOffsetX={shadow?.offsetX}
                      shadowOffsetY={shadow?.offsetY}
                      shadowEnabled={!!shadow}
                      stroke={canvasColor(outline?.color)}
                      strokeWidth={outline?.width}
                      fillAfterStrokeEnabled={!!outline}
                    />
                  ))}
                </Group>
              );
            }

            if (textPathData) {
              return (
                <TextPath
                  key={el.id}
                  {...commonProps}
                  {...fullBoxHitProps(el.width, el.height)}
                  data={textPathData}
                  {...gradientFillProps(el.fillGradient, el.width, el.height)}
                  text={el.text || ''}
                  align={el.align || 'left'}
                  letterSpacing={el.letterSpacing || 0}
                  fontFamily={el.fontFamily || 'Arial'}
                  fontSize={el.fontSize || 16}
                  fontStyle={fontStyle}
                  fill={hasGrad ? undefined : canvasColor(el.fill || '#000000')}
                  shadowColor={canvasColor(shadow?.color)}
                  shadowBlur={shadow?.blur}
                  shadowOffsetX={shadow?.offsetX}
                  shadowOffsetY={shadow?.offsetY}
                  shadowEnabled={!!shadow}
                  stroke={canvasColor(outline?.color)}
                  strokeWidth={outline?.width}
                  fillAfterStrokeEnabled={!!outline}
                />
              );
            }

            // Horizontal scale: Konva scales the node, and `width` is in the
            // node's own coordinates, so the wrap box has to be divided back
            // out or condensed text would also re-wrap at a narrower measure.
            const scaleX = el.textScaleX || 1;

            // Paragraph spacing, a first-line indent and JUSTIFY have no Konva
            // `Text` equivalent, so those lay the block out line by line from
            // the SHARED fitter — the same lines, gaps and indents the server
            // paints. Everything else keeps the single wrapping node.
            const fitted = fitDesignerText(el);
            const staggered =
              fitted &&
              (el.align === 'justify' ||
                fitted.lineGaps.some((g) => g > 0) ||
                fitted.lineIndents.some((i) => i > 0));
            if (staggered && fitted) {
              const boxWidth = el.width / scaleX;
              const contentHeight =
                fitted.lines.length * fitted.lineHeight +
                fitted.lineGaps.reduce((sum, gap) => sum + gap, 0);
              const top =
                el.verticalAlign === 'middle'
                  ? Math.max(0, (el.height - contentHeight) / 2)
                  : el.verticalAlign === 'bottom'
                  ? Math.max(0, el.height - contentHeight)
                  : 0;
              let cursor = top;
              const rows = fitted.lines.map((line, i) => {
                cursor += fitted.lineGaps[i] || 0;
                const row = { line, y: cursor, indent: fitted.lineIndents[i] || 0 };
                cursor += fitted.lineHeight;
                return row;
              });
              // Justify paints word by word from the shared offsets; a
              // paragraph's last line (and a line with no slack) stays a
              // single left-aligned node.
              const justifyMeasure =
                el.align === 'justify' ? measureForElement(el) : undefined;
              const sharedTextProps = {
                fontFamily: el.fontFamily || 'Arial',
                fontSize: fitted.fontSize,
                fontStyle,
                letterSpacing: el.letterSpacing || 0,
                shadowColor: canvasColor(shadow?.color),
                shadowBlur: shadow?.blur,
                shadowOffsetX: shadow?.offsetX,
                shadowOffsetY: shadow?.offsetY,
                shadowEnabled: !!shadow,
                stroke: canvasColor(outline?.color),
                strokeWidth: outline?.width,
                strokeScaleEnabled: false,
                fillAfterStrokeEnabled: !!outline,
              };
              return (
                <Group key={el.id} {...commonProps} scaleX={scaleX}>
                  <Rect x={0} y={0} width={boxWidth} height={el.height} fill="rgba(0,0,0,0)" />
                  {rows.map((row, i) => {
                    const words = justifyMeasure
                      ? // A paragraph's last line keeps natural spacing, like
                        // CSS `text-align: justify`.
                        i < rows.length - 1 && !fitted.paragraphStarts[i + 1]
                        ? justifyLineWords(
                            row.line,
                            boxWidth - row.indent,
                            fitted.fontSize,
                            el.letterSpacing || 0,
                            justifyMeasure
                          )
                        : null
                      : null;
                    if (words) {
                      return (
                        <Group key={`${i}-${row.line}`} x={row.indent} y={row.y}>
                          {words.map((word, wi) => (
                            <KonvaText
                              key={`${wi}-${word.text}`}
                              x={word.x}
                              y={0}
                              text={word.text}
                              {...sharedTextProps}
                              fill={hasGrad ? undefined : canvasColor(el.fill || '#000000')}
                              // The ramp spans the whole BOX, not the word, so
                              // it is rebuilt in the box's space via the origin.
                              {...gradientFillProps(el.fillGradient, boxWidth, el.height, {
                                x: -(row.indent + word.x),
                                y: -row.y,
                              })}
                            />
                          ))}
                        </Group>
                      );
                    }
                    return (
                      <KonvaText
                        key={`${i}-${row.line}`}
                        x={row.indent}
                        y={row.y}
                        width={boxWidth - row.indent}
                        text={row.line}
                        {...sharedTextProps}
                        fill={hasGrad ? undefined : canvasColor(el.fill || '#000000')}
                        {...gradientFillProps(el.fillGradient, boxWidth, el.height)}
                        align={el.align === 'justify' ? 'left' : el.align || 'left'}
                      />
                    );
                  })}
                </Group>
              );
            }

            return (
              <KonvaText
                key={el.id}
                {...commonProps}
                {...fullBoxHitProps(el.width / scaleX, el.height)}
                scaleX={scaleX}
                width={el.width / scaleX}
                // Text was the only type that ignored `fillGradient`, though
                // shape and path have honoured it all along. Built in the
                // node's own (unscaled) space, so the ramp condenses with the
                // glyphs — the same rule the server's squeeze buffer follows.
                {...gradientFillProps(el.fillGradient, el.width / scaleX, el.height)}
                // Transformed before the node sees it, because case changes the
                // width of every word and Konva wraps on what it is given.
                text={applyTextTransform(el.text || '', el.textTransform)}
                fontFamily={el.fontFamily || 'Arial'}
                // Resolve fitting through the same helper the exporter uses.
                // Legacy and opted-in text shrink as required; explicit-off
                // text keeps its authored size.
                fontSize={fittedFontSize(el)}
                fontStyle={fontStyle}
                fill={hasGrad ? undefined : canvasColor(el.fill || '#000000')}
                // Justify is laid out line by line above; a measurable element
                // never reaches this node with it set.
                align={el.align === 'justify' ? 'left' : el.align || 'left'}
                verticalAlign={el.verticalAlign || 'top'}
                wrap="word"
                lineHeight={el.lineHeight || 1.2}
                letterSpacing={el.letterSpacing || 0}
                shadowColor={canvasColor(shadow?.color)}
                shadowBlur={shadow?.blur}
                shadowOffsetX={shadow?.offsetX}
                shadowOffsetY={shadow?.offsetY}
                shadowEnabled={!!shadow}
                stroke={canvasColor(outline?.color)}
                strokeWidth={outline?.width}
                // A scaled node scales its stroke too; the server's outline is
                // in page units, so pin it or the two disagree.
                strokeScaleEnabled={false}
                fillAfterStrokeEnabled={!!outline}
              />
            );
          }

          case 'image':
            return <ImageNode key={el.id} element={el} onSelect={onSelect} onContextMenu={onContextMenu} interactive={interactive} locked={locked} gestureDepth={gestureDepth} />;

          case 'shape': {
            const grad = gradientFillProps(el.fillGradient, el.width, el.height);
            const hasGrad = !!el.fillGradient;

            // A warped shape has no primitive left to draw — every shape kind
            // resamples to one polyline. The unwarped path below is untouched,
            // so nothing that isn't warped moves a pixel.
            const warpedPaths = warpedOutlines(el);
            if (warpedPaths) {
              return (
                <React.Fragment key={el.id}>
                  {warpedPaths.map((points, index) => (
                    <Line
                      key={`${el.id}-warp-${index}`}
                      {...commonProps}
                      points={flattenPoints(points)}
                      closed={el.shape !== 'line'}
                      fill={hasGrad ? undefined : canvasColor(el.fill || '#2B5CD3')}
                      fillRule={el.fillRule}
                      {...grad}
                      stroke={canvasColor(el.stroke)}
                      strokeWidth={el.strokeWidth}
                    />
                  ))}
                </React.Fragment>
              );
            }

            switch (el.shape) {
              case 'ellipse':
                return (
                  <Shape
                    key={el.id}
                    {...commonProps}
                    // Traced in the same top-left box space every other shape
                    // (and the mask clipFunc, and the server renderer) uses.
                    // Konva's Ellipse is CENTRE-origin, and the negative-offset
                    // shim that pushed it into the box made its hit region sit
                    // one radius off the painted shape — clicks missed by
                    // exactly (+radiusX, +radiusY). Tracing the path ourselves
                    // makes the hit graph trace the very same path, so hit and
                    // paint agree by construction. The rotation pivot stays at
                    // el.x/el.y, unchanged.
                    sceneFunc={(ctx, shape) => {
                      ctx.beginPath();
                      ctx.ellipse(
                        el.width / 2,
                        el.height / 2,
                        el.width / 2,
                        el.height / 2,
                        0,
                        0,
                        Math.PI * 2
                      );
                      ctx.closePath();
                      ctx.fillStrokeShape(shape);
                    }}
                    fill={hasGrad ? undefined : canvasColor(el.fill || '#2B5CD3')}
                    // Box-space gradient, same as the Rect branch.
                    {...gradientFillProps(el.fillGradient, el.width, el.height)}
                    stroke={canvasColor(el.stroke)}
                    strokeWidth={el.strokeWidth}
                  />
                );
              case 'line':
                return (
                  <React.Fragment key={el.id}>
                    <Line
                      {...commonProps}
                      x={el.x}
                      y={el.y}
                      points={[0, 0, el.width, el.height]}
                      stroke={canvasColor(el.stroke || '#000000')}
                      strokeWidth={el.strokeWidth || 2}
                      fill={canvasColor(el.fill)}
                    />
                    <ArrowHeads
                      element={el}
                      points={[
                        { x: 0, y: 0 },
                        { x: el.width, y: el.height },
                      ]}
                    />
                  </React.Fragment>
                );
              case 'star':
              case 'triangle':
              case 'polygon': {
                // Drawn as an explicit point list rather than Konva's Star /
                // RegularPolygon, which take a single scalar radius and would
                // ignore el.height — a star in a wide box has to stretch with
                // it. The generator is shared with the server renderer.
                const pts = pointsForShape(
                  el.shape,
                  el.width,
                  el.height,
                  el.sides,
                  el.innerRatio
                );
                return (
                  <Line
                    key={el.id}
                    {...commonProps}
                    points={flattenPoints(pts || [])}
                    closed={true}
                    fill={hasGrad ? undefined : canvasColor(el.fill || '#2B5CD3')}
                    {...grad}
                    stroke={canvasColor(el.stroke)}
                    strokeWidth={el.strokeWidth}
                  />
                );
              }
              default:
                return (
                  <Rect
                    key={el.id}
                    {...commonProps}
                    fill={hasGrad ? undefined : canvasColor(el.fill || '#2B5CD3')}
                    {...grad}
                    stroke={canvasColor(el.stroke)}
                    strokeWidth={el.strokeWidth}
                    cornerRadius={el.borderRadius || 0}
                  />
                );
            }
          }

          case 'path': {
            const grad = gradientFillProps(el.fillGradient, el.width, el.height);
            const hasGrad = !!el.fillGradient;
            // Warping flattens the beziers to the polyline the deformation was
            // evaluated on; an unwarped path still traces its real curve.
            const warpedPaths = warpedOutlines(el);
            return (
              <React.Fragment key={el.id}>
                <Shape
                  {...commonProps}
                  // Traced through the shared helper the server uses, so the
                  // exported curve matches the one on screen.
                  sceneFunc={(ctx, shape) => {
                    if (warpedPaths) {
                      ctx.beginPath();
                      for (const points of warpedPaths) {
                        points.forEach((p, i) =>
                          i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)
                        );
                        if (el.closed) ctx.closePath();
                      }
                    } else {
                      tracePathContours(ctx as never, pathContours(el), !!el.closed);
                    }
                    // Only a closed path is fillable; filling an open one would
                    // paint its implicit closing chord.
                    if (el.closed) ctx.fillStrokeShape(shape);
                    else ctx.strokeShape(shape);
                  }}
                  fill={hasGrad ? undefined : canvasColor(el.fill)}
                  fillRule={el.fillRule}
                  {...grad}
                  // No fallback colour: the server draws nothing when `stroke`
                  // is unset, so inventing black here would make the canvas
                  // disagree with the export. Creation always sets one.
                  stroke={canvasColor(el.stroke)}
                  strokeWidth={el.strokeWidth ?? 2}
                  hitStrokeWidth={Math.max(12, (el.strokeWidth ?? 2) + 8)}
                />
                {/* The server draws arrowheads on paths too — without this the
                    editor and the export disagree. */}
                <ArrowHeads element={el} points={el.nodes || []} />
              </React.Fragment>
            );
          }

          case 'fill': {
            const style = el.fillStyle;
            if (!style) return null;
            const grad =
              style.type === 'gradient' && style.gradient
                ? gradientFillProps(style.gradient, el.width, el.height)
                : {};
            return (
              <Rect
                key={el.id}
                {...commonProps}
                fill={
                  style.type === 'solid'
                    ? canvasColor(style.color || '#000000')
                    : style.type === 'pattern'
                      ? undefined
                      : undefined
                }
                {...grad}
                {...(style.type === 'pattern' && style.pattern
                  ? patternFillProps(style.pattern)
                  : {})}
              />
            );
          }

          // A raster layer is just a bitmap; it renders through the image node
          // so crop/filters/opacity all keep working on painted content.
          case 'raster':
          case 'icon':
            return el.type === 'raster' ? (
              <ImageNode key={el.id} element={el} onSelect={onSelect} onContextMenu={onContextMenu} interactive={interactive} locked={locked} gestureDepth={gestureDepth} />
            ) : (
              <IconNode key={el.id} element={el} onSelect={onSelect} onContextMenu={onContextMenu} interactive={interactive} locked={locked} />
            );

          default:
            return null;
        }
  };

  /**
   * Render one scope of the layer tree.
   *
   * An adjustment layer transforms everything ALREADY accumulated in its scope,
   * so the accumulated nodes get folded into an `AdjustmentScope` when one is
   * reached — matching Photoshop, and matching what the server does by reading
   * back the canvas at the same point. A clipped adjustment folds in only the
   * single layer directly beneath it.
   *
   * The fold tracks each accumulated item's LEAF elements alongside its view
   * (`els`), because the scope's cache key is derived from the folded layers —
   * see `adjustmentScopeCacheKey`.
   */
  const renderNodes = (nodes: LayerNode[], seed: ReactNode[] = []): ReactNode[] => {
    const folded = nodes.reduce<{ view: ReactNode; els: DesignerElement[] }[]>(
      (acc, node) => {
        const el = node.element;
        if (el.hidden) return acc;

        if (el.type === 'group') {
          const leaves = collectVisibleLeaves(node.children);
          return [
            ...acc,
            {
              view: (
                <LayerGroup
                  key={el.id}
                  element={el}
                  locked={lockedIds.has(el.id)}
                  // A cached group freezes its composite too: the key tracks
                  // the geometry of every visible leaf inside it, so a dragged
                  // member's group re-rasterises with it — and only that group.
                  cacheKey={groupScopeCacheKey(node.children.length, leaves, geometryNonce)}
                >
                  {renderNodes(node.children)}
                </LayerGroup>
              ),
              els: leaves,
            },
          ];
        }

        if (el.type === 'adjustment') {
          if (!el.adjustment || !acc.length) return acc;
          // Clipped: only the layer directly beneath. Otherwise: everything
          // accumulated in this scope so far.
          const scoped = el.clipped ? acc.slice(-1) : acc;
          const kept = el.clipped ? acc.slice(0, -1) : [];
          const scopeEls = scoped.flatMap((s) => s.els);
          return [
            ...kept,
            {
              view: (
                <AdjustmentScope
                  key={`adj-${el.id}`}
                  adjustment={el.adjustment}
                  cacheKey={adjustmentScopeCacheKey(backdropKey, scopeEls, undefined, geometryNonce)}
                >
                  {scoped.map((s) => s.view)}
                </AdjustmentScope>
              ),
              // An adjustment further up folds THIS scope in turn, so its
              // layers keep contributing to the outer scope's key.
              els: scopeEls,
            },
          ];
        }

        const hitInstance = symbolHitAnchors.get(el.id);
        return [
          ...acc,
          {
            view: (
              <React.Fragment key={el.id}>
                {hitInstance && (
                  <SymbolHitRect
                    key={`symbol-hit-${hitInstance.id}`}
                    instance={hitInstance}
                    onSelect={onSelect}
                    onContextMenu={onContextMenu}
                    interactive={interactive}
                    locked={instanceLockedIds.has(hitInstance.id)}
                  />
                )}
                <StyledLeaf element={el} geometryNonce={geometryNonce}>
                  <MaskedLeaf element={el} geometryNonce={geometryNonce}>
                    {renderLeaf(el)}
                  </MaskedLeaf>
                </StyledLeaf>
              </React.Fragment>
            ),
            els: [el],
          },
        ];
      },
      // The backdrop seeds the fold; its own readiness arrives via backdropKey.
      seed.map((view) => ({ view, els: [] as DesignerElement[] }))
    );
    return folded.map((f) => f.view);
  };

  return <>{renderNodes(tree, backdrop ? [backdrop] : [])}</>;
};
