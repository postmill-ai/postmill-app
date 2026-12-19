'use client';

import React, { FC, useCallback, useMemo, useRef, useEffect, useState, useSyncExternalStore } from 'react';
import { Stage, Layer, Transformer, Rect, Group, Line as KonvaLine, Image as KonvaImage, Shape, Text as KonvaText } from 'react-konva';
import {
  findEqualSpacing,
  type SpacingGuide,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/align-distribute';
import type Konva from 'konva';
import { CanvasElements, gradientFillProps } from './elements';
import { TextEditingOverlay, useTextEditTargetGuard } from './text-editing';
import {
  resolveSelectableId,
  resolveTextEditTarget,
  doubleClickTextEditId,
  symbolTextCommit,
  refitSymbolToText,
} from './symbol-edit';
import { measureForElement } from './measure-text';
import { adjustSelectedTextFontSize, fontSizeShortcutDelta } from './text-shortcuts';
import type { SymbolDefinition } from '@postmill-ai/nestjs-libraries/media/designer-doc/symbols';
import { SafeZoneOverlay } from './safe-zones';
import { Rulers } from './rulers';
import { ContextMenu } from './context-menu';
import { fitWithin } from './panels/fit-within';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import type { DesignerElement, DesignerOutput, VideoOutput } from './designer.store';
import type { DesignerGradient } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';
import { pageChildren, pageBackground } from './designer.store';
import { composeClipsAtPlayhead } from './video-preview';
import { reconcileCaptionWords } from './captions';
import { VideoCanvasOverlay } from './video-canvas-overlay';
import { sharedStageRef } from './stage-ref';
import { bakeElementTransform, buildResizePatch } from './transform-resize';
import { elementPatchHistoryLabel } from './history-labels';
import { useGeometryNonce } from './use-geometry-nonce';
import { runGestureCommit } from './gesture-lifecycle';
import { getTool, resolveToolShortcut } from './tools';
import { fitCanvasToViewport } from './canvas-layout';
import {
  defaultGradient,
  gradientForDrag,
  gradientMatchesTarget,
  gradientPatch,
  gradientTargetSupported,
  type GradientPoint,
} from './gradient-draft';
import { DOCKED_WORKSPACE_WIDTH } from './workspace-panel';
import { rectFromDrag, rectFromTap, isMeaningfulDraw, buildShapeElement, buildShapeClip } from './tool-draw';
import { addText } from './add-text';
import { CropOverlay } from './crop-overlay';
import {
  centeredCropFraction,
  constrainFractionToRatio,
  cropDisplayBox,
  cropFromBoxFraction,
  normaliseFraction,
  parseCropRatio,
  type BoxFraction,
  type CropResizeHandle,
} from './crop-geometry';
import { ensureFontsUsed } from './fonts';
import { getImageNaturalSize } from './elements';
import { computeCoverCrop } from './reflow';
import {
  imageDropErrorMessage,
  isReplaceableImageMime,
  replaceMediaImageAtDropTarget,
  replaceUploadedImageAtDropTarget,
  resolveImageDropTarget,
  uploadDroppedImage,
  type ImageDropResolution,
} from './image-drop';
import { textureFillProps } from './textures';
import { useContentPackImport } from './use-content-pack-import';
import { isContentPackSource } from '@postmill-ai/frontend/components/media-tools/content-pack-sources';
import { isOutputFrozen } from '@postmill-ai/nestjs-libraries/media/designer-doc/output-freeze';
import { svgToPathElements } from '@postmill-ai/nestjs-libraries/media/designer-doc/svg-import';
import {
  type PenDraft,
  emptyDraft,
  penClick,
  penDragHandle,
  curvatureFinish,
  freeformFinish,
  buildPathElement,
  refitPathElement,
  addAnchorAt,
  deleteAnchorAt,
  convertAnchorAt,
  findNodeAt,
  popDraftAnchor,
  CLOSE_HIT_RADIUS,
} from './pen-tools';
import { tracePathNodes } from '@postmill-ai/nestjs-libraries/media/designer-doc/path-geometry';
import {
  usePaintTools,
  isPaintTool,
  isSelectionTool,
  isMarqueeTool,
} from './use-paint-tools';
import { maskOutline, fullMask, invertMask } from './selection-mask';
import { clipGeometryUpdate, type ClipBox } from './clip-geometry';
import { clipsInMarquee, expandClipRefs } from './video-selection';
import { armCutoutRefinement, findCutoutTarget } from './cutout-refinement';
import {
  discardBackgroundRemovalMask,
  maskFrameAspectChanged,
  remapBackgroundRemovalMask,
} from './background-removal-mask';
import {
  canvasPanViewport,
  canvasWheelAction,
  canvasZoomAtPoint,
  measureCanvasPinch,
  normalizeCanvasWheel,
} from './canvas-pinch';
import { seedBufferFromCanvas } from './raster-layers';
import {
  boundsForSnapBoxes,
  EQUAL_SPACING_DOCUMENT_PX,
  nearestSnap,
  movingNodesForSnap,
} from './canvas-snap';
import {
  effectivelyLockedIds,
  isEffectivelyHidden,
  isEffectivelyLocked,
  selectionLeafIds,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/layer-tree';
import { hasStillImageDrag, isStillImageMedia, readStockMediaDrag } from './stock-media-drag';
import { selectedGroupOutlines } from './group-selection';
import type { InsertDesignerMedia } from './use-designer-media-insertion';
import { recordFileUsage } from '@postmill-ai/frontend/components/files/file-usage';

/**
 * How much of the viewport a fitted artboard fills, leaving the rest as margin.
 * Anything at 1 would butt the canvas against the chrome on every side.
 */
const FIT_PADDING = 0.85;
const COARSE_POINTER_QUERY = '(pointer: coarse)';
type CanvasInputEvent = Konva.KonvaEventObject<MouseEvent | TouchEvent>;

const subscribeToCoarsePointer = (onChange: () => void) => {
  const query = window.matchMedia(COARSE_POINTER_QUERY);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
};
const readCoarsePointer = () => window.matchMedia(COARSE_POINTER_QUERY).matches;

const authoringTransformers = new WeakSet<Konva.Transformer>();

// Transformer has no public bounds hook. Selection tests cover this private
// entry point; the synchronous override never escapes into cache measurement.
const installAuthoringTextPathBounds = (transformer: Konva.Transformer) => {
  if (authoringTransformers.has(transformer)) return;
  authoringTransformers.add(transformer);
  const getNodeRect = transformer._getNodeRect.bind(transformer);
  transformer._getNodeRect = () => {
    const textPaths = transformer.nodes().filter(
      (node): node is Konva.TextPath => node.className === 'TextPath'
    );
    const originals = textPaths.map((node) => ({
      node,
      getSelfRect: node.getSelfRect,
      ownGetSelfRect: Object.prototype.hasOwnProperty.call(node, 'getSelfRect'),
    }));
    textPaths.forEach((node) => {
      node.getSelfRect = () => ({
        x: 0,
        y: 0,
        width: node.width(),
        height: node.height(),
      });
    });
    try {
      return getNodeRect();
    } finally {
      originals.forEach(({ node, getSelfRect, ownGetSelfRect }) => {
        if (ownGetSelfRect) node.getSelfRect = getSelfRect;
        else Reflect.deleteProperty(node, 'getSelfRect');
      });
    }
  };
};

const refreshTransformerNodeTransform = (node: Konva.Node) => {
  const stage = node.getStage();
  if (!stage) return;
  // Konva returns its cached Transform instance here; copyInto must mutate that
  // instance. The zoom/pan selection spec catches an upgrade that returns a copy.
  const cached = node.getAbsoluteTransform();
  stage.getTransform()
    .copy()
    .multiply(node.getAbsoluteTransform(stage))
    .copyInto(cached);
};

interface CanvasProps {
  store: ReturnType<typeof import('./designer.store').createDesignerStore>;
  showSafeZones?: boolean;
  showRulers?: boolean;
  safeZonePreset?: string;
  touchpadMode?: boolean;
  mobileSheetOpen?: boolean;
  /** Tools requiring AI are unreachable when the org has no active AI provider. */
  aiAvailable?: boolean;
  onMobileSheetDismiss?: () => void;
  dockedWorkspaceOpen?: boolean;
  onAddImage?: () => void;
  onInsertMedia?: InsertDesignerMedia;
  sendImageAwareness?: (
    outputIndex: number,
    mouseX: number,
    mouseY: number,
    selectedIds: string[]
  ) => void;
}

/** How far a guide runs past the artboard edge, so it stays grabbable. */
const GUIDE_OVERREACH = 40;
/** Dragged this far off the top/left, a guide is deleted rather than moved. */
const GUIDE_DELETE_SLACK = 24;
/** Upper bound on grid lines per axis, so a tiny grid can't stall the stage. */
const MAX_GRID_LINES = 200;

const FALLBACK_GRADIENT = defaultGradient();

type GradientSession = {
  targetId: string;
  outputIndex: number;
  page: number;
  start: GradientPoint;
  current: GradientPoint;
  dragging: boolean;
};

type SnapFeedback = {
  guides: { points: number[] }[];
  spacingGuide: (SpacingGuide & { cross: number }) | null;
  hud: { x: number; y: number; text: string } | null;
};

export const DesignerCanvas: FC<CanvasProps> = ({
  store,
  showSafeZones,
  showRulers = true,
  safeZonePreset,
  touchpadMode = false,
  mobileSheetOpen = false,
  aiAvailable = true,
  onMobileSheetDismiss,
  dockedWorkspaceOpen = false,
  onAddImage,
  onInsertMedia,
  sendImageAwareness,
}) => {
  const stageRef = useRef<Konva.Stage>(null);
  useEffect(() => {
    const current = stageRef.current;
    sharedStageRef.current = current;
    return () => {
      if (sharedStageRef.current === current) {
        sharedStageRef.current = null;
      }
    };
  }, [stageRef]);
  const transformerRef = useRef<Konva.Transformer>(null);
  const setTransformerRef = useCallback((transformer: Konva.Transformer | null) => {
    transformerRef.current = transformer;
    if (transformer) installAuthoringTextPathBounds(transformer);
  }, []);
  const transformerStageTransformRef = useRef('');
  const containerRef = useRef<HTMLDivElement>(null);
  const coarsePointer = useSyncExternalStore(subscribeToCoarsePointer, readCoarsePointer, () => false);
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [editingTextId, setEditingTextId] = useState<string | null>(null);
  /**
   * Folded into the cached wrappers' keys via CanvasElements. Gesture commits
   * (dragEnd / transformEnd) bump it immediately; any OTHER committed geometry
   * change (Inspector inputs, arrow nudges, align/distribute, undo) is caught
   * by the hook's store subscription on a trailing debounce. Per drag frame
   * nothing bumps — Konva never repaints a cached node for a moved descendant,
   * and re-rasterising per frame is the cost the keys exist to avoid.
   */
  const { geometryNonce, bumpGeometryNow, noteGestureStart, noteGestureEnd } =
    useGeometryNonce(store);
  const [isSpacePressed, setIsSpacePressed] = useState(false);
  const [isPanning, setIsPanning] = useState(false);
  const [guides, setGuides] = useState<{ points: number[] }[]>([]);
  const showGrid = store((s: any) => s.showGrid);
  const gridSize = store((s: any) => s.gridSize);
  const snapToGrid = store((s: any) => s.snapToGrid);
  // Ends the image filter guard even when Konva never delivers the per-node
  // transformend (the Transformer detaches its nodes before emitting it).
  const gestureDepth = store((s: any) => s.gestureDepth);
  const docGuides = ((store((s: any) => s.doc.outputs[s.currentOutput]) as
    | DesignerOutput
    | undefined)?.guides || { x: [], y: [] }) as { x: number[]; y: number[] };

  /** Equal-spacing guide: the two matching gaps, plus where to draw the badge. */
  const [spacingGuide, setSpacingGuide] = useState<
    (SpacingGuide & { cross: number }) | null
  >(null);
  const [hud, setHud] = useState<{ x: number; y: number; text: string } | null>(null);
  const [marquee, setMarquee] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const marqueeStart = useRef<{ x: number; y: number } | null>(null);
  // Non-null only while a shape tool is drawing, which is what distinguishes a
  // draw-drag from the Move tool's object rubber-band (both use `marquee` to
  // render their preview).
  const drawStart = useRef<{ x: number; y: number } | null>(null);
  const [gradientSession, updateGradientSession] = useState<GradientSession | null>(null);
  const gradientSessionRef = useRef<GradientSession | null>(null);
  const setGradientSession = useCallback((next: GradientSession | null) => {
    gradientSessionRef.current = next;
    updateGradientSession(next);
  }, []);
  /** Live outline while the Artboard tool resizes the frame. */
  const [artboardPreview, setArtboardPreview] = useState<{ w: number; h: number } | null>(null);
  const [cropDraft, setCropDraft] = useState<{
    key: string;
    fraction: BoxFraction;
    lastHandle?: CropResizeHandle;
  } | null>(null);
  /** In-progress Pen path, in document space, until it is finished. */
  const [penDraft, setPenDraft] = useState<PenDraft | null>(null);
  /** True between an anchor's mousedown and mouseup, while handles can be pulled. */
  const penDragging = useRef(false);
  /** Raw pointer trail for the Freeform Pen, simplified on release. */
  const freeformTrail = useRef<{ x: number; y: number }[] | null>(null);
  // Mirror of penDraft for the window key handler, which is registered once and
  // must not re-bind on every anchor.
  const penDraftRef = useRef<PenDraft | null>(null);
  /**
   * Rotate View angle. Deliberately component state rather than store state:
   * it is a property of looking at the document, not of the document, and must
   * never reach the renderer.
   */
  const viewRotation = store((s) =>
    s.activeTool === 'rotate-view'
      ? Number(s.toolOptions['rotate-view']?.angle ?? 0)
      : 0
  );
  const [bgImage, setBgImage] = useState<HTMLImageElement | null>(null);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; targetType: 'element' | 'canvas' | 'clip'; elementId?: string; canvasPoint?: { x: number; y: number } } | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [dragReplacement, setDragReplacement] = useState<ImageDropResolution | null>(null);
  const [dragPosition, setDragPosition] = useState({ x: 0, y: 0 });
  const [uploadingFile, setUploadingFile] = useState(false);
  const rafIdRef = useRef<number | null>(null);
  const snapFeedbackRef = useRef<SnapFeedback | null>(null);
  const transformOriginalsRef = useRef(new Map<string, DesignerElement>());
  // The nodes bound to the Transformer when the gesture began. Konva's
  // Transformer.destroy() detaches its nodes (and nulls out the ref) before it
  // fires `transformend` with `target: undefined`, so by the time the handler
  // runs the live transformer no longer knows what was being resized. Capturing
  // them here lets an unmount mid-drag still commit the in-flight geometry.
  const transformNodesRef = useRef<Konva.Node[]>([]);
  const pinchRef = useRef<{
    startDistance: number;
    startScale: number;
    startViewport: { x: number; y: number };
    documentCenter: { x: number; y: number };
  } | null>(null);
  const suppressTouchRef = useRef(false);
  const reduceMotion = typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const toaster = useToaster();
  const fetch = useFetch();
  const t = useT();
  const importContentPack = useContentPackImport();

  const doc = store((s) => s.doc);
  const selectedIds = store((s) => s.selectedIds);
  const currentOutput = store((s) => s.currentOutput);
  const zoom = store((s) => s.zoom);
  const viewportX = store((s) => s.viewportX);
  const viewportY = store((s) => s.viewportY);
  const pushHistory = store((s) => s.pushHistory);
  const setSelectedIds = store((s) => s.setSelectedIds);
  const updateElement = store((s) => s.updateElement);
  const updateElementsEphemeral = store((s) => s.updateElementsEphemeral);
  const commitElementGesture = store((s) => s.commitElementGesture);
  const addElement = store((s) => s.addElement);
  const setZoom = store((s) => s.setZoom);
  const setViewport = store((s) => s.setViewport);
  const snapEnabled = store((s) => s.snapEnabled);
  const fitNonce = store((s) => s.fitNonce);

  const output: any = doc.outputs[currentOutput];
  const outputFrozen = output?.frozen === true;
  const currentPage = store((s) => s.currentPage);
  const previewPatches = store((s) => s.previewPatches);
  const previewOutput = store((s) => s.previewOutput);
  const previewPage = store((s) => s.previewPage);
  const configuredGradientOption = store((s) =>
    s.toolOptions.gradient?.gradient as DesignerGradient | undefined
  );
  const configuredGradient = configuredGradientOption || FALLBACK_GRADIENT;
  const activePreviewPatches =
    previewOutput === currentOutput && previewPage === currentPage ? previewPatches : null;
  /**
   * The ACTIVE PAGE as an output-shaped view: same canvas size and metadata,
   * but `children`/`bg` resolve to the current page (page 0 = the output
   * itself). Element tools, hit-testing, the text-edit guard and the paint
   * stack all read this — never the raw output — so page 2+ edits behave
   * exactly like page 1 edits.
   */
  const pageOutput = useMemo(() => {
    if (!output || doc.mode === 'video' || !('children' in output) || !currentPage) {
      return output as DesignerOutput | undefined;
    }
    return {
      ...(output as DesignerOutput),
      bg: pageBackground(output as DesignerOutput, currentPage),
      children: pageChildren(output as DesignerOutput, currentPage),
    };
  }, [output, currentPage, doc.mode]);
  const gradientTarget = gradientSession &&
    gradientSession.outputIndex === currentOutput && gradientSession.page === currentPage
    ? (pageOutput?.children || []).find((element) => element.id === gradientSession.targetId)
    : undefined;
  const gradientReady = !!gradientSession && !gradientSession.dragging &&
    Math.hypot(
      gradientSession.current.x - gradientSession.start.x,
      gradientSession.current.y - gradientSession.start.y
    ) >= 4;

  const clearGradient = useCallback(() => {
    setGradientSession(null);
    store.getState().clearElementPreview();
  }, [store, setGradientSession]);
  const projectGradient = useCallback((session: GradientSession) => {
    const state = store.getState();
    if (state.doc.mode !== 'image' || state.currentOutput !== session.outputIndex || state.currentPage !== session.page) return;
    const output = state.doc.outputs[session.outputIndex];
    if (!output) return;
    const target = pageChildren(output as DesignerOutput, session.page)
      .find((element) => element.id === session.targetId);
    if (!target || !gradientTargetSupported(target)) return;
    const gradient = gradientForDrag(configuredGradient, target, session.start, session.current);
    state.previewElements({ [target.id]: gradientPatch(target, gradient) });
  }, [store, configuredGradient]);
  const commitGradient = useCallback(() => {
    const session = gradientSessionRef.current;
    if (!session || session.dragging || Math.hypot(session.current.x - session.start.x, session.current.y - session.start.y) < 4) return;
    const state = store.getState();
    const output = state.doc.outputs[session.outputIndex];
    if (state.doc.mode !== 'image' || state.currentOutput !== session.outputIndex || state.currentPage !== session.page || !output || output.frozen) {
      clearGradient();
      return;
    }
    const target = pageChildren(output as DesignerOutput, session.page)
      .find((element) => element.id === session.targetId);
    if (!target || !gradientTargetSupported(target)) {
      clearGradient();
      return;
    }
    const gradient = gradientForDrag(configuredGradient, target, session.start, session.current);
    if (gradientMatchesTarget(target, gradient)) {
      clearGradient();
      return;
    }
    if (state.updateElement(target.id, gradientPatch(target, gradient))) {
      state.pushHistory('apply_gradient');
    }
    clearGradient();
  }, [store, configuredGradient, clearGradient]);
  useEffect(() => {
    if (gradientSessionRef.current) projectGradient(gradientSessionRef.current);
  }, [configuredGradient, projectGradient]);
  useEffect(() => {
    if (gradientSession && (!gradientTarget || gradientSession.outputIndex !== currentOutput || gradientSession.page !== currentPage)) {
      clearGradient();
    }
  }, [gradientSession, gradientTarget, currentOutput, currentPage, clearGradient]);
  useEffect(() => () => {
    if (gradientSessionRef.current) store.getState().clearElementPreview();
  }, [store]);

  const paint = usePaintTools({
    store,
    stageRef,
    output: pageOutput as DesignerOutput | undefined,
    fetchFn: fetch,
  });
  const isVideo = doc.mode === 'video';
  const groupOutlines = useMemo(
    () => isVideo ? [] : selectedGroupOutlines(pageOutput?.children || [], selectedIds),
    [isVideo, pageOutput?.children, selectedIds]
  );
  // If the edit target disappears mid-edit (output switch, undo, a collab doc
  // replace), the overlay unmounts without a blur and editingTextId would
  // leak: the keyboard handler short-circuits on it and the Konva text node
  // stays hidden — an unresponsive, invisible text box. Clear it instead.
  const clearEditingText = useCallback(() => setEditingTextId(null), []);
  useTextEditTargetGuard({
    editingTextId,
    output: pageOutput,
    symbols: doc.symbols,
    isVideo,
    onClear: clearEditingText,
  });
  // Tools apply to video as well as image documents: a clip is a canvas object
  // like any other, so nothing is forced to the Move tool any more.
  const effectiveTool = store((s) => s.activeTool);
  const toolCursor = getTool(effectiveTool)?.cursor || 'default';
  // The rail hides AI-only tools when the provider disappears, but the store
  // can still hold one chosen while AI was available. Reconcile it to the
  // AI-free sibling so the cursor and click behavior match what the rail shows.
  useEffect(() => {
    if (aiAvailable || store.getState().activeTool !== 'object-select') return;
    store.getState().setActiveTool('quick-select');
  }, [aiAvailable, store]);
  const selectedClip = store((s) => s.selectedClip);
  const selectedClips = store((s) => s.selectedClips);
  // Re-resolve attached nodes only when a selection/playhead boundary changes,
  // not on every playback frame.
  const selectedClipsAtPlayhead = store((s) => {
    if (s.doc.mode !== 'video') return '';
    const vo = s.doc.outputs[s.currentOutput] as VideoOutput | undefined;
    return s.selectedClips.map((ref) => {
      const clip = vo?.tracks
        .find((track) => track.id === ref.trackId)
        ?.clips.find((item) => item.id === ref.clipId);
      if (!clip || !vo) return '';
      const end = clip.endMs + (clip.freezeAtMs || 0);
      const visible = s.playheadMs >= clip.startMs
        && (s.playheadMs < end || (s.playheadMs >= vo.durationMs && s.playheadMs <= end));
      return visible ? `${ref.trackId}:${ref.clipId}` : '';
    }).join('|');
  });
  void selectedClipsAtPlayhead;
  // The text editor tracks an animated clip's composed position per tick —
  // but only while a clip is actually being edited.
  const editingPlayheadMs = store((s) =>
    editingTextId && s.doc.mode === 'video' ? s.playheadMs : -1
  );
  // The Crop tool acts on the single selected element; with nothing selected it
  // simply has no target and the overlay stays hidden.
  // In video the target is the selected clip, adapted with the same intrinsic
  // size and fit/focal metadata the preview paints from.
  const cropClip =
    isVideo && effectiveTool === 'crop' && selectedClip
      ? (output as unknown as VideoOutput | undefined)?.tracks
          ?.find((tr) => tr.id === selectedClip.trackId)
          ?.clips.find((c) => c.id === selectedClip.clipId)
      : undefined;
  const cropTrack = isVideo && selectedClip
    ? (output as unknown as VideoOutput | undefined)?.tracks?.find((tr) => tr.id === selectedClip.trackId)
    : undefined;
  const cropTarget = isVideo
    ? cropClip
      ? ({
          id: cropClip.id,
          type: 'image',
          x: cropClip.x ?? 0,
          y: cropClip.y ?? 0,
          width: cropClip.width ?? 100,
          height: cropClip.height ?? 100,
          rotation: cropClip.rotation ?? 0,
          opacity: 1,
          locked: cropTrack?.locked ?? false,
          hidden: false,
          src: cropClip.src,
          crop: cropClip.crop,
          naturalWidth: cropClip.naturalWidth,
          naturalHeight: cropClip.naturalHeight,
          fitMode: cropClip.fitMode || 'cover',
          focalPoint: cropClip.focalPoint,
        } as DesignerElement)
      : undefined
    : effectiveTool === 'crop' && selectedIds.length === 1
      ? ((pageOutput as DesignerOutput | undefined)?.children || []).find(
          (c) => c.id === selectedIds[0] && (c.type === 'image' || c.type === 'raster')
        )
      : undefined;
  const cropNatural = cropTarget
    ? cropTarget.naturalWidth && cropTarget.naturalHeight
      ? { width: cropTarget.naturalWidth, height: cropTarget.naturalHeight }
      : getImageNaturalSize(cropTarget.src)
    : null;
  // Crop writes geometry just like a drag or resize, so it must honor the
  // inherited lock too. Video clips keep using their own track lock, matching
  // release behavior.
  const cropLocked = !!cropTarget && (isVideo
    ? !!cropTarget.locked
    : isEffectivelyLocked((pageOutput as DesignerOutput | undefined)?.children || [], cropTarget));
  const cropEnabled = !!cropTarget && !!cropNatural && cropNatural.width > 0 && cropNatural.height > 0 &&
    !cropLocked && !cropTarget.hidden && !outputFrozen;
  const cropRatio = store((s) => String(s.toolOptions['crop']?.ratio ?? 'free'));
  const cropSessionKey = cropTarget
    ? `${currentOutput}:${currentPage}:${isVideo ? selectedClip?.trackId : 'element'}:${cropTarget.id}:${cropRatio}`
    : '';
  const cropInitialFraction = cropTarget && cropNatural
    ? centeredCropFraction(
        parseCropRatio(cropRatio),
        cropDisplayBox(cropTarget, cropNatural).width,
        cropDisplayBox(cropTarget, cropNatural).height
      )
    : { x: 0, y: 0, width: 1, height: 1 };
  const cropFraction = cropDraft?.key === cropSessionKey ? cropDraft.fraction : cropInitialFraction;
  const cancelCrop = useCallback(() => store.getState().setActiveTool('move'), [store]);
  const commitCrop = () => {
    if (!cropTarget || !cropNatural || !cropEnabled) return;
    const fraction = normaliseFraction(cropFraction);
    if (fraction.x === 0 && fraction.y === 0 && fraction.width === 1 && fraction.height === 1) {
      cancelCrop();
      return;
    }
    const patch = cropFromBoxFraction(
      cropTarget,
      cropNatural,
      fraction,
      cropDraft?.key === cropSessionKey ? cropDraft.lastHandle : undefined
    );
    const accepted = isVideo && selectedClip
      ? store.getState().updateClipSilent(
          selectedClip.outputIndex,
          selectedClip.trackId,
          selectedClip.clipId,
          patch as never
        )
      : store.getState().updateElement(cropTarget.id, patch);
    if (accepted) store.getState().pushHistory('crop_image');
    store.getState().setActiveTool('move');
  };
  /** The selected path, for the anchor-editing pens and Direct Selection. */
  const penEditTarget =
    selectedIds.length === 1
      ? ((pageOutput as DesignerOutput | undefined)?.children || []).find(
          (c) => c.id === selectedIds[0] && c.type === 'path'
        )
      : undefined;
  // Lock is inherited, so a path inside a locked group is read-only here even
  // when its own `locked` flag is false. Keep the target resolved so the user
  // gets the lock message rather than the misleading "Select a path first".
  const penEditLocked =
    !!penEditTarget &&
    isEffectivelyLocked(
      (pageOutput as DesignerOutput | undefined)?.children || [],
      penEditTarget
    );

  const mousePosRef = useRef({ x: 0, y: 0 });
  const awarenessThrottleRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sendAwareness = useCallback(() => {
    if (!sendImageAwareness || isVideo) return;
    sendImageAwareness(
      currentOutput,
      mousePosRef.current.x,
      mousePosRef.current.y,
      selectedIds
    );
  }, [sendImageAwareness, currentOutput, selectedIds, isVideo]);

  useEffect(() => {
    sendAwareness();
  }, [selectedIds, currentOutput, sendAwareness]);

  useEffect(() => {
    const updateSize = () => {
      if (containerRef.current) {
        setStageSize({
          width: containerRef.current.offsetWidth,
          height: containerRef.current.offsetHeight,
        });
      }
    };
    updateSize();
    // Observe the container so the stage tracks panel toggles / window resize,
    // not just window resize (otherwise the canvas keeps a stale fixed size).
    const ro = new ResizeObserver(updateSize);
    if (containerRef.current) ro.observe(containerRef.current);
    window.addEventListener('resize', updateSize);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', updateSize);
    };
  }, []);

  // Load a output background image when the output uses an image fill (C4).
  useEffect(() => {
    const src = pageOutput?.bg?.type === 'image' ? pageOutput.bg.src : undefined;
    if (!src) {
      return;
    }
    let cancelled = false;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      if (!cancelled) setBgImage(img);
    };
    img.onerror = () => {
      if (!cancelled) setBgImage(null);
    };
    img.src = src;
    return () => {
      cancelled = true;
    };
  }, [pageOutput?.bg]);

  // Warm every font the document uses, then redraw. Nothing else loads fonts
  // on OPEN — `ensureFontLoaded` only ran when adding or restyling text — so
  // a doc carrying a display face (every AI-composed headline) opened in a
  // fallback serif and, Konva never being invalidated, stayed there.
  //
  // Keyed on a signature of the families+weights in use, not on `doc`: an
  // edit that changes no fonts (every keystroke) must not re-walk the doc
  // re-calling document.fonts.load.
  const fontSignature = React.useMemo(() => {
    // Weights as well as families: a face loads per weight, so warming only the
    // default would leave a 700 headline measuring against the 400 cut.
    const families = new Map<string, Set<number>>();
    const italicFamilies = new Set<string>();
    const note = (family?: string, weight?: number, italic = false) => {
      if (!family) return;
      if (!families.has(family)) families.set(family, new Set());
      families.get(family)!.add(weight ?? 400);
      if (italic) italicFamilies.add(family);
    };
    for (const out of doc.outputs || []) {
      const pages = [
        ...(((out as DesignerOutput).children ? [(out as DesignerOutput).children] : []) as DesignerElement[][]),
        ...(((out as DesignerOutput).pages?.map((pg) => pg.children) ?? []) as DesignerElement[][]),
      ];
      for (const pageEls of pages) {
      for (const el of pageEls || []) {
        note(el.fontFamily, el.fontWeight, el.fontStyle === 'italic');
        for (const run of el.richText || []) {
          note(run.fontFamily, run.fontWeight, run.fontStyle === 'italic');
        }
      }
      }
      for (const track of (out as any).tracks || []) {
        for (const clip of track.clips || []) {
          note(clip.fontFamily, clip.fontWeight, clip.fontStyle === 'italic');
        }
      }
    }
    return [...families.entries()]
      .map(([family, weights]) =>
        `${family}@${[...weights].sort((a, b) => a - b).join(',')}${italicFamilies.has(family) ? ':italic' : ''}`
      )
      .sort()
      .join('|');
  }, [doc]);

  useEffect(() => {
    if (!fontSignature) return;
    const families = new Map<string, Set<number>>();
    const italicFamilies = new Set<string>();
    for (const entry of fontSignature.split('|')) {
      const [family, spec] = entry.split('@');
      const [weights, style] = spec.split(':');
      families.set(family, new Set(weights.split(',').map(Number)));
      if (style === 'italic') italicFamilies.add(family);
    }
    let cancelled = false;
    void ensureFontsUsed(families, italicFamilies).then(() => {
      if (cancelled) return;
      const stage = stageRef.current;
      if (!stage) return;
      // Redrawing is not enough. Konva measures a Text node once and caches the
      // line arrangement, so a headline first laid out in the fallback serif
      // keeps the fallback's line breaks even after the real font arrives — a
      // word wider in the fallback gets wrapped, and with a fixed box height
      // the overflow line is dropped, silently truncating the headline. Konva
      // recomputes on a genuine attribute change and ignores a write of the
      // same value, so the round-trip is what forces the re-measure.
      for (const node of stage.find('Text')) {
        const text = (node as unknown as { text(): string; text(v: string): void }).text();
        if (typeof text !== 'string') continue;
        (node as unknown as { text(v: string): void }).text(`${text} `);
        (node as unknown as { text(v: string): void }).text(text);
      }
      stage.batchDraw();
    });
    return () => {
      cancelled = true;
    };
  }, [fontSignature]);

  useEffect(() => {
    const isTypingTarget = (t: EventTarget | null) =>
      !!(t as HTMLElement)?.matches?.('input,textarea,select') ||
      !!(t as HTMLElement)?.isContentEditable;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.code === 'Space' && !isTypingTarget(e.target)) {
        e.preventDefault();
        setIsSpacePressed(true);
        return;
      }

      // Enter finishes an open Pen path; Escape abandons it. Handled before the
      // tool shortcuts so `p` can't restart a path you were trying to close.
      if (penDraftRef.current && (e.key === 'Enter' || e.key === 'Escape')) {
        e.preventDefault();
        const draft = penDraftRef.current;
        if (e.key === 'Enter' && draft.nodes.length >= 2) {
          const finalDraft =
            store.getState().activeTool === 'pen-curvature' ? curvatureFinish(draft) : draft;
          const el = buildPathElement(
            finalDraft,
            store.getState().toolOptions[store.getState().activeTool] || {}
          );
          if (el) {
            // addElement pushes history itself; a second push here stacked two
            // identical snapshots and Undo took two clicks.
            store.getState().addElement(el);
          }
        }
        setPenDraft(null);
        return;
      }

      // Mid-draft, ⌘Z / Ctrl+Z and Backspace/Delete edit the DRAFT — pop the
      // last anchor — rather than undoing the document or deleting the
      // selected element. The canvas container's own onKeyDown sees the same
      // keys first (React dispatches before this window listener) and is
      // guarded to leave them alone while a draft is open.
      if (
        penDraftRef.current &&
        !isTypingTarget(e.target) &&
        (e.key === 'Backspace' ||
          e.key === 'Delete' ||
          ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z'))
      ) {
        e.preventDefault();
        setPenDraft((d) => (d ? popDraftAnchor(d) : d));
        return;
      }

      // Bare-letter tool shortcuts; Shift cycles within the group. Safe because
      // every pre-existing letter binding in image mode requires ⌘/Ctrl. Video
      // mode is excluded — the timeline owns bare `s` and Space there — and
      // inline text editing must keep its letters.
      if (
        isVideo ||
        editingTextId ||
        e.metaKey ||
        e.ctrlKey ||
        e.altKey ||
        isTypingTarget(e.target)
      ) {
        return;
      }
      const next = resolveToolShortcut(
        e.key,
        e.shiftKey,
        store.getState().activeTool,
        store.getState().lastToolPerGroup,
        aiAvailable
      );
      if (next) {
        e.preventDefault();
        store.getState().clearElementPreview();
        store.getState().setActiveTool(next);
      }
    };
    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') setIsSpacePressed(false);
    };
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
    };
    // Read tool state through getState() so switching tools doesn't re-bind the
    // window listener on every keystroke.
  }, [isVideo, editingTextId, store, aiAvailable]);

  // Keep the window key handler's view of the draft current without re-binding
  // the listener on every anchor. Writing the ref in an effect rather than
  // during render is what react-hooks/refs requires.
  useEffect(() => {
    penDraftRef.current = penDraft;
  }, [penDraft]);

  // Switching tools abandons an in-progress pen draft — otherwise the next
  // click with the NEW tool would resume a path the user can no longer see
  // being drawn. A store subscription rather than a setState-in-effect.
  useEffect(() => {
    let last = store.getState().activeTool;
    return store.subscribe((s: { activeTool: string }) => {
      if (s.activeTool === last) return;
      last = s.activeTool;
      setPenDraft(null);
      freeformTrail.current = null;
      penDragging.current = false;
      clearGradient();
    });
  }, [store, clearGradient]);

  // A paint stroke mutates the raster buffer in place, so the Konva image prop
  // keeps the same object identity and React alone won't trigger a repaint.
  useEffect(() => {
    stageRef.current?.getLayers()?.forEach((l) => l.batchDraw());
  }, [paint.paintNonce]);

  // Attach transformer to the current selection. In video mode the selection is
  // a clip rather than a list of elements, but the node lookup is the same — the
  // overlay gives each clip node its clip id.
  //
  // Runs after EVERY commit (no dep array): React can unmount a Konva node
  // (font load, element type swap, tool switch remounting the Transformer
  // itself) without any membership key changing. Konva 9's destroy() is just
  // remove()+clearCache(), so the detached node stays in transformer._nodes
  // with a null parent — and during an active anchor drag, the window-level
  // mousemove → Transformer._fitNodesInto → node.getParent().getAbsoluteTransform()
  // throws on EVERY mousemove until mouseup (POSTMILL-APP-Y, 74 events/sec).
  // Re-resolving by id always lands on the live instance (or drops the id).
  //
  // The identity check is load-bearing the other way: a live drag/transform
  // writes the store per frame (rAF-throttled), and re-binding the Transformer
  // each frame would fight the gesture. Same instances in the same order →
  // leave it alone; only a real membership/instance change re-binds.
  useEffect(() => {
    const transformer = transformerRef.current;
    const stage = stageRef.current;
    if (!transformer || !stage) return;
    const videoOutput = isVideo
      ? store.getState().doc.outputs[store.getState().currentOutput] as VideoOutput | undefined
      : undefined;
    const ids = isVideo
      ? selectedClips
          .filter((ref) => !videoOutput?.tracks.find((track) => track.id === ref.trackId)?.locked)
          .map((ref) => ref.clipId)
      : selectedIds;
    const activeChildren = (pageOutput as DesignerOutput | undefined)?.children || [];
    const nodeIds = isVideo
      ? ids
      : (() => {
          // Lock is inherited. A selected group expands to its leaves, but a
          // leaf inside a locked group must not get transform handles — the
          // Layers panel already shows it as locked, and resizing here would
          // write geometry the lock is supposed to protect.
          const lockedIds = effectivelyLockedIds(activeChildren);
          return selectionLeafIds(activeChildren, ids).filter((id) => !lockedIds.has(id));
        })();
    const nodes = nodeIds
      .map((id) => stage.findOne('#' + id))
      .filter((n): n is Konva.Node => !!n);
    const stageTransform = [
      stage.x(), stage.y(), stage.scaleX(), stage.scaleY(), stage.rotation(),
    ].join(':');
    const stageTransformChanged = transformerStageTransformRef.current !== stageTransform;
    transformerStageTransformRef.current = stageTransform;
    const refreshNodeTransforms = () => nodes.forEach(refreshTransformerNodeTransform);
    const current = transformer.nodes();
    const unchanged =
      current.length === nodes.length &&
      current.every((n, i) => n === nodes[i]);
    if (unchanged) {
      if (stageTransformChanged) {
        // A cached effect wrapper stops Konva's descendant invalidation. Refresh
        // only selected nodes so the Transformer uses the current stage matrix.
        refreshNodeTransforms();
        transformer.forceUpdate();
        transformer.getLayer()?.batchDraw();
      }
      return;
    }
    refreshNodeTransforms();
    transformer.nodes(nodes);
    transformer.getLayer()?.batchDraw();
  });

  // Detach on canvas unmount so the Transformer never outlives its stage.
  useEffect(
    () => () => {
      transformerRef.current?.nodes([]);
    },
    []
  );

  // Resolve a click into a selection, honoring group membership and additive (shift/meta) clicks.
  const handleElementSelect = useCallback(
    (id: string, evt?: Konva.KonvaEventObject<MouseEvent | TouchEvent>) => {
      if (isVideo) return;
      const children = (pageOutput as DesignerOutput | undefined)?.children || [];
      // An expanded symbol child (e.g. a CTA label) is not a real layer — its
      // instance is what move/delete/transform should act on.
      id = resolveSelectableId(pageOutput as DesignerOutput | undefined, id);
      const el = children.find((c) => c.id === id);
      const groupId = el?.groupId;
      const groupIds = groupId
        ? children.filter((c) => c.groupId === groupId).map((c) => c.id)
        : [id];
      const native = evt?.evt as MouseEvent | undefined;
      if (native && (native.button ?? 0) !== 0) {
        if (!selectedIds.includes(id)) setSelectedIds(groupIds);
        return;
      }
      const additive = !!(native && (native.shiftKey || native.metaKey || native.ctrlKey));
      if (additive) {
        const set = new Set(selectedIds);
        const allSelected = groupIds.every((g) => set.has(g));
        groupIds.forEach((g) => (allSelected ? set.delete(g) : set.add(g)));
        setSelectedIds(Array.from(set));
      } else {
        setSelectedIds(groupIds);
      }
    },
    [output, pageOutput, selectedIds, setSelectedIds, isVideo]
  );

  const handleStageMouseDown = useCallback(
    (e: CanvasInputEvent) => {
      // The canvas-scoped shortcuts live on the container div's onKeyDown, and
      // a div only receives keys while focused — on macOS clicking a div never
      // focuses it, so ⌘G / ⌘Z / arrows were dead until something else stole
      // focus into the canvas. Focus on every press, but never pull focus out
      // of a field the user is typing in.
      const pressTarget = e.evt?.target as HTMLElement | null;
      const isTypingTarget =
        !!pressTarget?.matches?.('input,textarea,select') ||
        !!pressTarget?.isContentEditable;
      if (!isTypingTarget) containerRef.current?.focus({ preventScroll: true });

      if (isSpacePressed || effectiveTool === 'hand') {
        setIsPanning(true);
        return;
      }

      const stage = stageRef.current;
      const pos = stage?.getRelativePointerPosition();

      // Shape tools draw by dragging a box; the preview reuses the marquee rect
      // so there is only one rubber-band implementation on the stage.
      if (effectiveTool.startsWith('shape-') && pos) {
        drawStart.current = { x: pos.x, y: pos.y };
        marqueeStart.current = { x: pos.x, y: pos.y };
        setMarquee({ x: pos.x, y: pos.y, w: 0, h: 0 });
        setSelectedIds([]);
        return;
      }

      // Paint tools: brush-family strokes and the bucket.
      if (isPaintTool(effectiveTool) && pos) {
        paint.beginPaint(effectiveTool, pos, e.evt);
        return;
      }

      // Selection tools: marquee, lasso, quick/object selection.
      if (isSelectionTool(effectiveTool) && pos) {
        if (effectiveTool === 'object-select') {
          // The tool can stay active after a provider is removed or agent
          // readiness re-resolves false. Never fire the paid remove-background
          // call in that state; hand the click to the AI-free Quick Selection.
          if (!aiAvailable) {
            store.getState().setActiveTool('quick-select');
            paint.beginSelection('quick-select', pos, e.evt);
            return;
          }
          if (selectedIds.length === 1) void paint.runObjectSelection(selectedIds[0]);
          return;
        }
        paint.beginSelection(effectiveTool, pos, e.evt);
        if (isMarqueeTool(effectiveTool)) {
          marqueeStart.current = { x: pos.x, y: pos.y };
          setMarquee({ x: pos.x, y: pos.y, w: 0, h: 0 });
        }
        return;
      }

      // Pen group. The standard and curvature pens accumulate anchors across
      // clicks; the freeform pen traces a trail. Add/Delete/Convert Anchor edit
      // the selected path in place.
      if (effectiveTool.startsWith('pen') && pos) {
        const opts = store.getState().toolOptions[effectiveTool] || {};
        const target = penEditTarget;
        // CLOSE_HIT_RADIUS is a SCREEN-px measure; the hit tests run in
        // document space, so un-scale it — at fit-to-screen zoom a raw 8 doc px
        // is ~3px of pointer travel and anchors are unhittable.
        const hitRadius = CLOSE_HIT_RADIUS / (zoom || 1);

        // The anchor-editing pens need a selected path. Without this early
        // return a click fell through to penClick below and "Delete Anchor
        // Point" silently started adding anchors to a fresh draft.
        if (
          effectiveTool === 'pen-add-anchor' ||
          effectiveTool === 'pen-delete-anchor' ||
          effectiveTool === 'pen-convert-point'
        ) {
          if (!target) {
            toaster.show(
              t('designer_select_path_to_edit_anchors', 'Select a path first to edit its anchors'),
              'warning'
            );
            return;
          }
          if (penEditLocked) {
            toaster.show(
              t('designer_layer_locked', 'Layer is locked'),
              'warning'
            );
            return;
          }
          const local = { x: pos.x - target.x, y: pos.y - target.y };
          if (effectiveTool === 'pen-add-anchor') {
            const accepted = updateElement(
              target.id,
              refitPathElement(target, addAnchorAt(target.nodes || [], !!target.closed, local))
            );
            if (accepted) pushHistory();
            return;
          }
          const idx = findNodeAt(target.nodes || [], local, hitRadius);
          if (idx >= 0) {
            const accepted = updateElement(
              target.id,
              refitPathElement(
                target,
                effectiveTool === 'pen-delete-anchor'
                  ? deleteAnchorAt(target.nodes || [], idx)
                  : convertAnchorAt(target.nodes || [], idx, !!target.closed)
              )
            );
            if (accepted) pushHistory();
          }
          return;
        }

        if (effectiveTool === 'pen-freeform') {
          freeformTrail.current = [{ x: pos.x, y: pos.y }];
          return;
        }

        // Pen / Curvature Pen: add an anchor, or close onto the first one.
        // Read the draft from the ref, not the state variable: this callback is
        // memoised without `penDraft` in its deps, so the captured value would
        // be a stale null and every click would restart a one-anchor path.
        const { draft, finished } = penClick(penDraftRef.current ?? emptyDraft(), pos, hitRadius);
        if (finished) {
          const finalDraft =
            effectiveTool === 'pen-curvature' ? curvatureFinish(draft) : draft;
          const el = buildPathElement(finalDraft, opts);
          if (el) {
            // addElement already pushed history — no second push here.
            addElement(el);
          }
          setPenDraft(null);
        } else {
          setPenDraft(draft);
          penDragging.current = true;
        }
        return;
      }

      if (effectiveTool === 'gradient' && pos) {
        if (isVideo) return;
        let node: Konva.Node | null = e.target as Konva.Node;
        let target: DesignerElement | undefined;
        while (node) {
          const id = node.id();
          target = (pageOutput?.children || []).find((element) => element.id === id);
          if (target || node === stageRef.current) break;
          node = node.getParent();
        }
        if (outputFrozen || !target || !gradientTargetSupported(target)) {
          toaster.show(t('tool_opt_gradient_target_hint', 'Drag across an unlocked text, shape, closed path, or fill layer.'), 'warning');
          return;
        }
        const session: GradientSession = {
          targetId: target.id,
          outputIndex: currentOutput,
          page: currentPage,
          start: pos,
          current: pos,
          dragging: true,
        };
        setGradientSession(session);
        projectGradient(session);
        return;
      }

      // Type tools place a text box at the click and go straight into editing —
      // the click-to-place path the panel presets never had. In a video document
      // this makes a text CLIP instead; `addText` owns that difference.
      if (effectiveTool.startsWith('type-') && pos) {
        const opts = store.getState().toolOptions[effectiveTool] || {};
        const fontSize = Number(opts.fontSize ?? 32);
        const created = addText(
          store as never,
          { fontSize },
          {
            at: { x: Math.round(pos.x), y: Math.round(pos.y) },
            orientation: effectiveTool === 'type-vertical' ? 'vertical' : 'horizontal',
          }
        );
        if (created && !isVideo) {
          store.getState().setSelectedIds([created]);
          store.getState().updateElement(created, { align: 'left' });
          setEditingTextId(created);
        }
        store.getState().setActiveTool('move');
        return;
      }

      // Empty-canvas press starts an OBJECT rubber-band. This is Move-tool
      // behaviour and is a different thing from the Marquee tool group, which
      // selects pixels — see the selection work in a later batch.
      if (effectiveTool !== 'move') return;
      if (e.target === e.target.getStage()) {
        const stage = stageRef.current;
        const pos = stage?.getRelativePointerPosition();
        if (pos) {
          marqueeStart.current = { x: pos.x, y: pos.y };
          setMarquee({ x: pos.x, y: pos.y, w: 0, h: 0 });
        }
        const additive = e.evt.shiftKey || e.evt.metaKey || e.evt.ctrlKey;
        if (!additive) {
          setSelectedIds([]);
          if (isVideo) store.getState().setSelectedClip(null);
        }
        setEditingTextId(null);
      }
    },
    [
      isSpacePressed,
      effectiveTool,
      setSelectedIds,
      store,
      penEditTarget,
      penEditLocked,
      selectedIds,
      addElement,
      updateElement,
      pushHistory,
      paint,
      toaster,
      t,
      zoom,
      isVideo,
      aiAvailable,
      pageOutput,
      currentOutput,
      currentPage,
      outputFrozen,
      projectGradient,
      setGradientSession,
    ]
  );

  const handleStageMouseMove = useCallback(
    (e: CanvasInputEvent) => {
      const stagePos = stageRef.current?.getRelativePointerPosition();

      if (stagePos && effectiveTool === 'gradient' && gradientSessionRef.current?.dragging) {
        const next = { ...gradientSessionRef.current, current: stagePos };
        setGradientSession(next);
        projectGradient(next);
        return;
      }

      if (stagePos && isPaintTool(effectiveTool)) {
        paint.movePaint(effectiveTool, stagePos);
        return;
      }
      if (stagePos && isSelectionTool(effectiveTool)) {
        paint.moveSelection(effectiveTool, stagePos);
        // Marquee tools still draw the rubber-band preview below.
        if (!isMarqueeTool(effectiveTool)) return;
      }

      // Freeform Pen collects a dense trail; it is simplified on release.
      if (freeformTrail.current && stagePos) {
        freeformTrail.current.push({ x: stagePos.x, y: stagePos.y });
        setPenDraft({ nodes: freeformTrail.current.map((p) => ({ ...p })), closed: false });
        return;
      }

      // Dragging just after placing an anchor pulls its bezier handles out.
      if (penDragging.current && stagePos) {
        setPenDraft((d) => (d ? penDragHandle(d, stagePos) : d));
        return;
      }

      if (!marqueeStart.current) return;
      const stage = stageRef.current;
      const pos = stage?.getRelativePointerPosition();
      if (!pos) return;
      const s = marqueeStart.current;

      // While drawing a shape the preview honours Shift/Alt so what you see is
      // what gets inserted.
      if (drawStart.current) {
        const r = rectFromDrag(drawStart.current, pos, {
          shift: e.evt?.shiftKey,
          alt: e.evt?.altKey,
        });
        setMarquee({ x: r.x, y: r.y, w: r.width, h: r.height });
        return;
      }

      setMarquee({
        x: Math.min(s.x, pos.x),
        y: Math.min(s.y, pos.y),
        w: Math.abs(pos.x - s.x),
        h: Math.abs(pos.y - s.y),
      });
    },
    // Empty deps here silently froze the handler on the first render's tool, so
    // paint strokes only ever stamped once (on mousedown) and never dragged.
    [effectiveTool, paint, projectGradient, setGradientSession]
  );

  const handleStageMouseUp = useCallback((e?: CanvasInputEvent) => {
    setIsPanning(false);
    penDragging.current = false;

    const stagePos = stageRef.current?.getRelativePointerPosition();
    if (isPaintTool(effectiveTool)) {
      void paint.endPaint();
      return;
    }
    if (isSelectionTool(effectiveTool) && stagePos) {
      paint.endSelection(effectiveTool, stagePos, (e?.evt || {}) as MouseEvent);
      marqueeStart.current = null;
      setMarquee(null);
      return;
    }

    // Freeform Pen: simplify the trail into anchors and commit it in one go.
    if (freeformTrail.current) {
      const trail = freeformTrail.current;
      freeformTrail.current = null;
      setPenDraft(null);
      if (trail.length > 2) {
        const el = buildPathElement(
          freeformFinish(trail),
          store.getState().toolOptions['pen-freeform'] || {}
        );
        if (el) {
          // addElement already pushed history — no second push here.
          addElement(el);
        }
      }
      return;
    }

    if (gradientSessionRef.current) {
      const session = gradientSessionRef.current;
      const pos = stageRef.current?.getRelativePointerPosition();
      const next = { ...session, current: pos || session.current, dragging: false };
      if (Math.hypot(next.current.x - next.start.x, next.current.y - next.start.y) < 4) {
        clearGradient();
        return;
      }
      setGradientSession(next);
      projectGradient(next);
      return;
    }

    // Commit a drawn shape.
    if (drawStart.current) {
      const rect = marquee
        ? { x: marquee.x, y: marquee.y, width: marquee.w, height: marquee.h }
        : null;
      const committedRect = rect && isMeaningfulDraw(rect)
        ? rect
        : e?.evt.type === 'touchend'
          ? rectFromTap(drawStart.current, output)
          : null;
      if (committedRect) {
        const opts = store.getState().toolOptions[effectiveTool] || {};
        if (isVideo) {
          // A shape drawn on a timeline is a clip on a shape track, created on
          // demand — the same shape, expressed in the other document model.
          const st = store.getState();
          const vo = st.doc.outputs[st.currentOutput] as unknown as VideoOutput;
          let track = vo.tracks?.find((tr) => tr.type === 'shape');
          if (!track) {
            st.addTrack(st.currentOutput, 'shape');
            const refreshed = store.getState().doc.outputs[st.currentOutput] as unknown as VideoOutput;
            track = refreshed.tracks.find((tr) => tr.type === 'shape');
          }
          if (track) {
            store.getState().addClip(
              st.currentOutput,
              track.id,
              buildShapeClip(effectiveTool, committedRect, st.playheadMs, vo.durationMs, opts)
            );
          }
        } else {
          store.getState().addElement(buildShapeElement(effectiveTool, committedRect, opts));
        }
        // addElement/addClip both push history themselves — a trailing push
        // stacked an identical snapshot and Undo took two clicks.
        // Photoshop keeps the shape tool active after drawing; switching to
        // Move here would fight anyone laying out several shapes in a row.
      }
      drawStart.current = null;
      marqueeStart.current = null;
      setMarquee(null);
      return;
    }

    if (marqueeStart.current && marquee && (marquee.w > 3 || marquee.h > 3)) {
      if (isVideo) {
        const state = store.getState();
        const vo = state.doc.outputs[state.currentOutput] as VideoOutput | undefined;
        if (vo) {
          const hits = clipsInMarquee(
            composeClipsAtPlayhead(vo, state.playheadMs),
            marquee,
            new Set(vo.tracks.filter((track) => track.locked).map((track) => track.id))
          );
          const additive = e?.evt.shiftKey || e?.evt.metaKey || e?.evt.ctrlKey;
          state.setSelectedClips(
            expandClipRefs(vo, [...(additive ? state.selectedClips : []), ...hits])
          );
        }
      } else {
        const hits = ((pageOutput as DesignerOutput | undefined)?.children || [])
          .filter((el) => !el.hidden && !el.locked)
          .filter(
            (el) =>
              el.x < marquee.x + marquee.w &&
              el.x + el.width > marquee.x &&
              el.y < marquee.y + marquee.h &&
              el.y + el.height > marquee.y
          )
          .map((el) => el.id);
        if (hits.length) setSelectedIds(hits);
      }
    }
    marqueeStart.current = null;
    setMarquee(null);
  }, [
    marquee,
    output,
    pageOutput,
    setSelectedIds,
    effectiveTool,
    isVideo,
    store,
    addElement,
    paint,
    clearGradient,
    projectGradient,
    setGradientSession,
  ]);

  // Snapping during drag: align edges/centers to other elements + output guides (B3).
  const computeSnap = useCallback(
    (node: Konva.Node): SnapFeedback | null => {
      if (!output || isVideo) return null;
      if (!snapEnabled) return { guides: [], spacingGuide: null, hud: null };
      const children = (pageOutput as DesignerOutput | undefined)?.children || [];
      const selectedGeometryIds = new Set(selectionLeafIds(children, selectedIds));
      const others = children.filter(
        (el) => !selectedGeometryIds.has(el.id) && el.id !== node.id() && el.type !== 'group' && !el.hidden
      );
      // A warped shape is a Konva `Line`, whose `width()` is the bbox of its
      // POINTS — so it snapped on its bulge while a warped PATH (a `Shape`,
      // which reports the element box) snapped on its box. The element box is
      // the authoring rectangle for both: it is what the Transformer shows and
      // what the marquee hit-tests, so it is what snapping measures.
      const attached = transformerRef.current?.nodes() || [];
      const movingNodes = movingNodesForSnap(attached, node);
      const movingBox = boundsForSnapBoxes(movingNodes.map((movingNode) => {
        const moving = children.find((el) => el.id === movingNode.id());
        return {
          x: movingNode.x(),
          y: movingNode.y(),
          width: (moving ? moving.width : movingNode.width()) * Math.abs(movingNode.scaleX()),
          height: (moving ? moving.height : movingNode.height()) * Math.abs(movingNode.scaleY()),
        };
      }));
      const targetsX = [0, output.width / 2, output.width];
      const targetsY = [0, output.height / 2, output.height];
      // A guide you can't snap to is a decoration; same for a grid.
      targetsX.push(...(docGuides.x || []));
      targetsY.push(...(docGuides.y || []));
      if (snapToGrid && gridSize > 0) {
        for (let g = 0; g <= output.width; g += gridSize) targetsX.push(g);
        for (let g = 0; g <= output.height; g += gridSize) targetsY.push(g);
      }
      others.forEach((el) => {
        targetsX.push(el.x, el.x + el.width / 2, el.x + el.width);
        targetsY.push(el.y, el.y + el.height / 2, el.y + el.height);
      });
      const snapped = nearestSnap(movingBox, targetsX, targetsY, zoom);
      for (const movingNode of movingNodes) {
        if (snapped.dx) movingNode.x(movingNode.x() + snapped.dx);
        if (snapped.dy) movingNode.y(movingNode.y() + snapped.dy);
      }
      const placed = {
        ...movingBox,
        x: movingBox.x + snapped.dx,
        y: movingBox.y + snapped.dy,
      };
      const lines: { points: number[] }[] = [];
      if (snapped.verticalGuide !== null) {
        lines.push({ points: [snapped.verticalGuide, 0, snapped.verticalGuide, output.height] });
      }
      if (snapped.horizontalGuide !== null) {
        lines.push({ points: [0, snapped.horizontalGuide, output.width, snapped.horizontalGuide] });
      }

      // Equal-spacing detection, on top of the edge/centre snaps. This is what
      // separates a smart guide from a plain one: it can tell you three cards
      // are evenly spread, which no edge comparison can.
      const spacing = findEqualSpacing(
        { id: '__moving', ...placed },
        others.map((el) => ({ id: el.id, x: el.x, y: el.y, width: el.width, height: el.height })),
        EQUAL_SPACING_DOCUMENT_PX
      );
      return {
        guides: lines,
        spacingGuide: spacing
          ? {
              ...spacing,
              // The badge sits on the axis the gap runs along, centred in it.
              cross: spacing.axis === 'x'
                ? placed.y + placed.height / 2
                : placed.x + placed.width / 2,
            }
          : null,
        hud: { x: node.x(), y: node.y() - 22, text: `${Math.round(node.x())}, ${Math.round(node.y())}` },
      };
    },
    [output, pageOutput, selectedIds, snapEnabled, isVideo, docGuides, snapToGrid, gridSize, zoom]
  );
  // Grid lines in document space. Capped: a 2px grid on a 4000px artboard is
  // 2,000 nodes Konva would redraw on every pan.
  const gridLines = React.useMemo(() => {
    if (!showGrid || !output || gridSize <= 0) return [] as number[][];
    const w = output.width;
    const h = output.height;
    const step = Math.max(gridSize, Math.min(w, h) / MAX_GRID_LINES);
    const lines: number[][] = [];
    for (let x = step; x < w; x += step) lines.push([x, 0, x, h]);
    for (let y = step; y < h; y += step) lines.push([0, y, w, y]);
    return lines;
  }, [showGrid, gridSize, output]);

  // Element drags fire on the element node itself and bubble to the Layer (the
  // Transformer is a sibling and never sees them), so these handlers live on the
  // <Layer>. `e.target.id()` is the real dragged element there. For a
  // multi-selection the Transformer moves every attached node together, so on
  // drag-end we persist all of them.
  const handleDragMove = useCallback(
    (e: Konva.KonvaEventObject<DragEvent>) => {
      if (isVideo) return;
      if (e.target === e.target.getStage()) return;
      snapFeedbackRef.current = computeSnap(e.target);
      if (rafIdRef.current) return;
      rafIdRef.current = requestAnimationFrame(() => {
        const feedback = snapFeedbackRef.current;
        if (feedback) {
          setGuides(feedback.guides);
          setSpacingGuide(feedback.spacingGuide);
          setHud(feedback.hud);
        }
        const trNodes = transformerRef.current?.nodes() || [];
        const nodes = trNodes.length > 1 ? trNodes : [e.target];
        const patches = nodes.flatMap((node) => {
          const id = node.id();
          return id ? [{ id, updates: { x: node.x(), y: node.y() } }] : [];
        });
        updateElementsEphemeral(patches);
        rafIdRef.current = null;
      });
    },
    [computeSnap, updateElementsEphemeral, isVideo]
  );

  const handleDragEnd = useCallback(
    (e: Konva.KonvaEventObject<DragEvent>) => {
      if (isVideo) return;
      try {
        setGuides([]);
        setSpacingGuide(null);
        setHud(null);
        snapFeedbackRef.current = null;
        if (rafIdRef.current) {
          cancelAnimationFrame(rafIdRef.current);
          rafIdRef.current = null;
        }
        if (e.target === e.target.getStage()) return;
        const trNodes = transformerRef.current?.nodes() || [];
        const nodes = trNodes.length > 1 ? trNodes : [e.target];
        const patches = nodes.flatMap((node) => {
          const id = node.id();
          return id ? [{ id, updates: { x: node.x(), y: node.y() } }] : [];
        });
        if (patches.length) {
          commitElementGesture(patches, patches.length === 1 ? 'move_layer' : 'move_layers');
          // Gesture committed: rebuild the cached wrappers around the moved
          // nodes exactly once (see useGeometryNonce). Other commit paths (a
          // direct-select anchor drag ends here with no element id) are caught
          // by the store subscription's trailing debounce.
          bumpGeometryNow();
        }
      } finally {
        noteGestureEnd();
        store.getState().endGesture();
      }
    },
    [commitElementGesture, noteGestureEnd, bumpGeometryNow, isVideo, store]
  );

  /**
   * Bake every transforming node's live scale into absolute width/height (and,
   * for corner-dragged flat text, fontSize) and hand the numbers to the store.
   *
   * Two things here are load-bearing:
   *
   * 1. The scale reset is SYNCHRONOUS. The store write may be throttled, but
   *    the node's scale must go back to 1 in the same tick it was read, because
   *    react-konva re-applies `width` from the store and never touches `scale`
   *    — deferring the reset let the new width stack on top of the old scale
   *    and the box grew on every frame.
   * 2. Every attached node is processed. Konva fires `transformend` once, with
   *    the transformer's first node as the target, so keying off `e.target`
   *    left the rest of a multi-selection permanently scaled with stale stored
   *    geometry — corruption that persisted into saves and exports.
   */
  const bakeTransform = useCallback(
    (e: Konva.KonvaEventObject<Event>) => {
      const trNodes = transformerRef.current?.nodes() || [];
      const target = e.target as Konva.Node | undefined;
      // Prefer the live transformer, fall back to the nodes captured at
      // transformstart (the transformer destroys itself before emitting the
      // final `transformend`), then to the event target, and finally to
      // nothing: a missing target must not reach `node.id()`.
      const nodes = trNodes.length > 0
        ? trNodes
        : transformNodesRef.current.length > 0
          ? transformNodesRef.current
          : target
            ? [target]
            : [];
      const anchor = transformerRef.current?.getActiveAnchor();
      const children =
        (store.getState().doc.outputs[store.getState().currentOutput] as
          | DesignerOutput
          | undefined)?.children || [];
      // Same inherited-lock rule as the Transformer binding. The handles are
      // already filtered, but a stale gesture or a programmatic transform end
      // must still not bake geometry for a locked layer.
      const lockedIds = effectivelyLockedIds(
        (pageOutput as DesignerOutput | undefined)?.children || children
      );

      const patches: { id: string; patch: ReturnType<typeof buildResizePatch> }[] = [];
      if (transformOriginalsRef.current.size === 0) {
        nodes.forEach((node) => {
          const id = node.id();
          const el = id ? children.find((c) => c.id === id) : undefined;
          if (id && el) transformOriginalsRef.current.set(id, el);
        });
      }
      nodes.forEach((node) => {
        const id = node.id();
        if (!id || lockedIds.has(id)) return;
        const el = children.find((c) => c.id === id);
        if (!el) return;
        // Konva's `Line` overrides `width()` to return the bbox of its POINTS,
        // and warped shapes plus the polygonal shapes (star/triangle/polygon)
        // are all drawn as Lines — so reading the node shrank `el.width`
        // asymmetrically on every mousemove and the shape distorted as you
        // dragged or even rotated it. `bakeElementTransform` uses the element's
        // own box for those; the node stays authoritative for the rest,
        // because a live drag folds each tick's scale back into it below.
        const { patch, writeBackSize } = bakeElementTransform(
          el,
          {
            x: node.x(),
            y: node.y(),
            width: node.width(),
            height: node.height(),
            scaleX: node.scaleX(),
            scaleY: node.scaleY(),
            rotation: node.rotation(),
          },
          anchor
        );
        patches.push({ id, patch });
        // Synchronous: fold the scale into the node's own size so the next
        // mousemove measures from a scale of 1 (see note 1 above).
        // Writing width/height onto a Line would not rescale its points; they
        // re-derive from the patched element on the next render.
        if (writeBackSize) {
          node.width(patch.width);
          node.height(patch.height);
        }
        node.scaleX(1);
        node.scaleY(1);
      });
      return patches;
    },
    [store, pageOutput]
  );

  const handleTransform = useCallback(
    (e: Konva.KonvaEventObject<Event>) => {
      // Clips write their own geometry from the overlay, which knows the track
      // and the keyframe rule; these element patches would target a clip id.
      if (isVideo) return;
      const patches = bakeTransform(e);
      const first = patches[0];
      if (first) {
        setHud({
          x: first.patch.x,
          y: first.patch.y - 22,
          text: `${Math.round(first.patch.width)} × ${Math.round(first.patch.height)}`,
        });
      }
      // Throttle only the store write; the node attrs above are already correct.
      if (rafIdRef.current) return;
      rafIdRef.current = requestAnimationFrame(() => {
        updateElementsEphemeral(
          patches.map(({ id, patch }) => ({ id, updates: patch }))
        );
        rafIdRef.current = null;
      });
    },
    [bakeTransform, updateElementsEphemeral, isVideo]
  );

  const handleTransformEnd = useCallback(
    async (e: Konva.KonvaEventObject<Event>) => {
      if (isVideo) return;
      return runGestureCommit(store, async () => {
        setHud(null);
        if (rafIdRef.current) {
          cancelAnimationFrame(rafIdRef.current);
          rafIdRef.current = null;
        }
        const patches = bakeTransform(e);
        const originals = new Map(transformOriginalsRef.current);
        // The gesture is over either way: do not let a later transformend (or a
        // second one from a destroyed Transformer) reuse this gesture's nodes.
        transformNodesRef.current = [];
        transformOriginalsRef.current.clear();
        if (!patches.length) return;
        const history = store.getState().history;
        patches.forEach(({ id, patch }) => updateElement(id, patch));

        const remapped: { id: string; src: string; fileId?: string; canvas: HTMLCanvasElement }[] = [];
        for (const { id, patch } of patches) {
          const original = originals.get(id);
          if (
            original?.type !== 'image' || !original.maskSrc || original.maskEnabled === false ||
            !original.naturalWidth || !original.naturalHeight ||
            original.fitMode === 'fill' ||
            !maskFrameAspectChanged(original, patch)
          ) continue;
          try {
            const uploaded = await remapBackgroundRemovalMask({
              fetch,
              maskSrc: original.maskSrc,
              source: { naturalWidth: original.naturalWidth, naturalHeight: original.naturalHeight },
              previousFrame: original,
              nextFrame: {
                width: patch.width,
                height: patch.height,
                crop: original.crop,
                fitMode: original.fitMode,
                focalPoint: original.focalPoint,
              },
              id,
            });
            remapped.push({ id, src: uploaded.src, fileId: uploaded.fileId, canvas: uploaded.canvas });
          } catch {
            // Keep the existing mask if its pixels cannot be read or saved.
          }
        }

        const children = (store.getState().doc.outputs[store.getState().currentOutput] as DesignerOutput | undefined)?.children || [];
        const stale = store.getState().history !== history || patches.some(({ id, patch }) => {
          const current = children.find((child) => child.id === id);
          return !current || current.x !== patch.x || current.y !== patch.y ||
            current.width !== patch.width || current.height !== patch.height ||
            current.rotation !== patch.rotation;
        });
        if (stale) {
          await Promise.all(remapped.map((mask) => discardBackgroundRemovalMask(fetch, mask)));
          return;
        }
        remapped.forEach(({ id, src, fileId, canvas }) => {
          seedBufferFromCanvas(`${id}:mask`, canvas);
          updateElement(id, {
            maskSrc: src,
            maskFileId: fileId,
            maskEnabled: true,
          });
        });
        // Name the operation the baked geometry actually performed. The full
        // resize patch always carries x/y/width/height/rotation, and
        // elementPatchHistoryLabel checks position first, so diff against the
        // pre-gesture element and pass only the fields that changed. A mask
        // remap keeps its own label (one entry per gesture).
        const first = patches[0];
        const original = originals.get(first.id);
        const geometry: Record<string, unknown> = {};
        if (!original || first.patch.width !== original.width || first.patch.height !== original.height) {
          geometry.width = first.patch.width;
          geometry.height = first.patch.height;
        }
        if (!original || first.patch.rotation !== original.rotation) {
          geometry.rotation = first.patch.rotation;
        }
        pushHistory(remapped.length ? 'edit_mask' : elementPatchHistoryLabel(geometry));
        // Same commit-time cache rebuild as dragEnd (see useGeometryNonce).
        bumpGeometryNow();
      }, noteGestureEnd);
    },
    [bakeTransform, pushHistory, updateElement, isVideo, noteGestureEnd, bumpGeometryNow, fetch, store]
  );

  const handleWheel = useCallback(
    (e: Konva.KonvaEventObject<WheelEvent>) => {
      e.evt.preventDefault();
      const stage = stageRef.current;
      if (!stage) return;
      const action = canvasWheelAction({
        touchpadMode,
        ctrlKey: e.evt.ctrlKey,
        metaKey: e.evt.metaKey,
      });
      if (action === 'pan') {
        const next = canvasPanViewport(
          { x: stage.x(), y: stage.y() },
          normalizeCanvasWheel(e.evt)
        );
        stage.position(next);
        setViewport(next.x, next.y);
        return;
      }

      const scaleBy = 1.1;
      const oldScale = stage.scaleX();
      const pointer = stage.getPointerPosition();
      if (!pointer) return;
      const next = canvasZoomAtPoint({
        scale: oldScale,
        viewport: { x: stage.x(), y: stage.y() },
        point: pointer,
        nextScale: e.evt.deltaY > 0 ? oldScale / scaleBy : oldScale * scaleBy,
      });
      stage.scale({ x: next.scale, y: next.scale });
      stage.position(next.viewport);
      setZoom(next.scale);
      setViewport(next.viewport.x, next.viewport.y);
    },
    [setZoom, setViewport, touchpadMode]
  );

  const handlePinchStart = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length < 2) {
      if (suppressTouchRef.current) {
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    suppressTouchRef.current = true;
    stageRef.current?.stopDrag();
    drawStart.current = null;
    marqueeStart.current = null;
    freeformTrail.current = null;
    clearGradient();
    penDragging.current = false;
    setMarquee(null);
    setPenDraft(null);
    setIsPanning(false);
    const stagePos = stageRef.current?.getRelativePointerPosition();
    if (isPaintTool(effectiveTool)) void paint.endPaint();
    if (isSelectionTool(effectiveTool) && stagePos) {
      paint.endSelection(effectiveTool, stagePos, e.nativeEvent as unknown as MouseEvent);
    }

    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const points = [0, 1].map((index) => ({
      x: e.touches[index].clientX - rect.left,
      y: e.touches[index].clientY - rect.top,
    })) as [{ x: number; y: number }, { x: number; y: number }];
    const { center, distance } = measureCanvasPinch(points);
    const current = store.getState();
    pinchRef.current = {
      startDistance: Math.max(1, distance),
      startScale: current.zoom,
      startViewport: { x: current.viewportX, y: current.viewportY },
      documentCenter: {
        x: (center.x - current.viewportX) / current.zoom,
        y: (center.y - current.viewportY) / current.zoom,
      },
    };
  }, [effectiveTool, paint, store, clearGradient]);

  const handlePinchMove = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
    if (!suppressTouchRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    const gesture = pinchRef.current;
    if (!gesture || e.touches.length < 2) return;
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const points = [0, 1].map((index) => ({
      x: e.touches[index].clientX - rect.left,
      y: e.touches[index].clientY - rect.top,
    })) as [{ x: number; y: number }, { x: number; y: number }];
    const { center, distance } = measureCanvasPinch(points);
    const next = canvasZoomAtPoint({
      scale: gesture.startScale,
      viewport: gesture.startViewport,
      point: center,
      nextScale: gesture.startScale * distance / gesture.startDistance,
    });
    setZoom(next.scale);
    setViewport(next.viewport.x, next.viewport.y);
  }, [setViewport, setZoom]);

  const handlePinchEnd = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
    if (!suppressTouchRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.touches.length === 0) {
      pinchRef.current = null;
      suppressTouchRef.current = false;
    } else {
      pinchRef.current = null;
    }
  }, []);

  const fitToScreen = useCallback(() => {
    if (!stageSize.width || !stageSize.height) return;
    const next = fitCanvasToViewport(
      stageSize,
      { width: output.width, height: output.height },
      FIT_PADDING
    );
    setZoom(next.zoom);
    setViewport(next.x, next.y);
  }, [stageSize, output.width, output.height, setZoom, setViewport]);

  // Auto fit-to-screen once the stage is measured and whenever the doc's
  // dimensions change (preset pick, opening with an asset). Keyed
  // on doc size so it does NOT refight on panel toggles or after the user zooms
  // — only a genuine canvas-size change re-fits.
  const lastFitKey = useRef('');
  useEffect(() => {
    if (!stageSize.width || !stageSize.height) return;
    const key = `${output.width}x${output.height}`;
    if (lastFitKey.current === key) return;
    lastFitKey.current = key;
    fitToScreen();
  }, [stageSize.width, stageSize.height, output.width, output.height, fitToScreen]);

  // Explicit Fit-to-Screen requests from the View menu (D-12). The store bumps
  // fitNonce; skip the very first value so this doesn't double-fit on mount.
  const lastFitNonce = useRef(fitNonce);
  useEffect(() => {
    if (lastFitNonce.current === fitNonce) return;
    lastFitNonce.current = fitNonce;
    fitToScreen();
  }, [fitNonce, fitToScreen]);

  // Refit the canvas when the viewport changes (window/browser resize, device
  // tilt/orientation) — rescales to fit and re-centers in the gray area, which
  // reads better than a same-zoom recenter on big aspect changes. Compare the
  // width the canvas would have WITHOUT the docked panel, so opening or
  // closing the panel keeps the user's zoom and pan and only a genuine resize
  // re-fits. The first measurement is owned by the fit-on-doc-size effect
  // above, so skip it here. The docked state stays in a ref (synced on render,
  // kept out of the deps) so this still fires only on measured-size changes.
  const dockedWorkspaceOpenRef = useRef(dockedWorkspaceOpen);
  dockedWorkspaceOpenRef.current = dockedWorkspaceOpen;
  const lastStageSize = useRef({ width: 0, height: 0 });
  useEffect(() => {
    const width = stageSize.width + (dockedWorkspaceOpenRef.current ? DOCKED_WORKSPACE_WIDTH : 0);
    const height = stageSize.height;
    const prev = lastStageSize.current;
    lastStageSize.current = { width, height };
    if (!width || !height) return;
    if (!prev.width || !prev.height) return; // first real measurement → initial fit owns it
    if (prev.width === width && prev.height === height) return;
    fitToScreen();
  }, [stageSize.width, stageSize.height, fitToScreen]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (editingTextId) return;
      if (cropEnabled && (e.key === 'Enter' || e.key === 'Escape')) return;
      if (gradientSessionRef.current && (e.key === 'Enter' || e.key === 'Escape')) {
        e.preventDefault();
        if (e.key === 'Enter') commitGradient();
        else clearGradient();
        return;
      }
      store.getState().clearElementPreview();
      const st = store.getState();
      const mod = e.ctrlKey || e.metaKey;
      // While a pen draft is open these keys belong to the draft — the window
      // handler pops the last anchor; here we only keep them off undo/delete.
      if (
        penDraftRef.current &&
        (e.key === 'Delete' || e.key === 'Backspace' || (mod && e.key.toLowerCase() === 'z'))
      ) {
        e.preventDefault();
        return;
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        // A video document holds clips, not elements — removeElements is a
        // no-op there, so the Delete key goes through the clip path, exactly
        // like the timeline's own Delete handler.
        if (isVideo) {
          e.preventDefault();
          st.removeClips(st.currentOutput, st.selectedClips);
        } else {
          st.removeElements(selectedIds);
        }
      } else if (e.key === 'Escape') {
        setSelectedIds([]);
        if (isVideo) st.setSelectedClip(null);
      } else if (mod && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        // Photoshop: ⌘A selects PIXELS, ⌥⌘A selects layers.
        if (e.altKey) {
          setSelectedIds(((pageOutput as any)?.children || []).filter((c: any) => !c.hidden).map((c: any) => c.id));
        } else if (output) {
          st.setSelection(fullMask(output.width, output.height));
        }
      } else if (mod && e.key.toLowerCase() === 'c') {
        e.preventDefault();
        if (isVideo) st.copySelectedClips();
        else st.copySelection();
      } else if (mod && e.key.toLowerCase() === 'x') {
        e.preventDefault();
        st.cutSelection();
      } else if (mod && e.key.toLowerCase() === 'v') {
        e.preventDefault();
        if (isVideo) st.pasteClips(st.playheadMs);
        else st.paste();
      } else if (mod && e.key.toLowerCase() === 'g') {
        e.preventDefault();
        if (e.shiftKey) st.ungroupSelection();
        else st.groupSelection();
      } else if (mod && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        // ⌘D deselects, ⇧⌘D reselects — Duplicate keeps ⌘J on the Layer menu.
        if (e.shiftKey) {
          if (!st.selection && st.lastSelection) st.setSelection(st.lastSelection);
        } else {
          st.setSelection(null);
        }
      } else if (mod && e.key.toLowerCase() === 'i' && e.shiftKey) {
        e.preventDefault();
        if (st.selection) st.setSelection(invertMask(st.selection));
      } else if (mod && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        // The shortcut the Edit ▸ Duplicate menu item advertises.
        if (isVideo) {
          if (st.selectedClips.length > 1) {
            st.copySelectedClips();
            store.getState().pasteClips(st.playheadMs);
          } else {
            const sel = st.selectedClip;
            if (sel?.outputIndex === st.currentOutput) {
              st.duplicateClip(sel.outputIndex, sel.trackId, sel.clipId);
            }
          }
        } else {
          st.duplicateElements(selectedIds);
        }
      } else if (fontSizeShortcutDelta(e)) {
        e.preventDefault();
        adjustSelectedTextFontSize(store, fontSizeShortcutDelta(e));
      } else if (mod && (e.key === '=' || e.key === '+')) {
        e.preventDefault();
        st.setZoom(st.zoom * 1.2);
      } else if (mod && (e.key === '-' || e.key === '_')) {
        e.preventDefault();
        st.setZoom(st.zoom / 1.2);
      } else if (mod && e.key === '0') {
        e.preventDefault();
        st.requestFit();
      } else if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) st.redo();
        else st.undo();
      } else if (e.key.startsWith('Arrow')) {
        e.preventDefault();
        const delta = e.shiftKey ? 10 : 1;
        let dx = 0;
        let dy = 0;
        if (e.key === 'ArrowUp') dy = -delta;
        if (e.key === 'ArrowDown') dy = delta;
        if (e.key === 'ArrowLeft') dx = -delta;
        if (e.key === 'ArrowRight') dx = delta;
        if (isVideo) {
          const vo = st.doc.outputs[st.currentOutput] as VideoOutput | undefined;
          if (!vo) return;
          const composed = composeClipsAtPlayhead(vo, st.playheadMs);
          let moved = false;
          for (const ref of st.selectedClips) {
            const track = vo.tracks.find((item) => item.id === ref.trackId);
            const clip = track?.clips.find((item) => item.id === ref.clipId);
            if (!track || !clip || track.locked) continue;
            const rendered = composed.find(
              (item) => item.trackId === ref.trackId && item.clip.id === ref.clipId
            );
            if (!rendered) continue;
            const before: ClipBox = {
              x: rendered.props.x,
              y: rendered.props.y,
              width: rendered.props.width,
              height: rendered.props.height,
              rotation: rendered.props.rotation,
            };
            const update = clipGeometryUpdate(
              clip,
              before,
              { ...before, x: before.x + dx, y: before.y + dy },
              st.playheadMs,
              { trackType: track.type, fontSize: rendered?.props.fontSize }
            );
            if (update && st.updateClipSilent(st.currentOutput, ref.trackId, ref.clipId, update)) {
              moved = true;
            }
          }
          if (moved) st.pushHistory('nudge_clips');
          return;
        }
        if (selectedIds.length === 0) return;
        const children = (pageOutput as DesignerOutput | undefined)?.children || [];
        let moved = false;
        selectionLeafIds(children, selectedIds).forEach((id) => {
          const el = children.find((candidate) => candidate.id === id);
          if (!el || isEffectivelyLocked(children, el) || isEffectivelyHidden(children, el)) return;
          moved = updateElement(id, { x: el.x + dx, y: el.y + dy }) || moved;
        });
        if (moved) pushHistory('nudge_layers');
      } else if (e.key === 'Enter') {
        if (selectedIds.length === 1) {
          if (resolveTextEditTarget(pageOutput as DesignerOutput | undefined, doc.symbols, selectedIds[0])) {
            e.preventDefault();
            setEditingTextId(selectedIds[0]);
          }
        }
      }
    },
    [editingTextId, selectedIds, setSelectedIds, updateElement, output, pageOutput, doc, store, pushHistory, isVideo, cropEnabled, commitGradient, clearGradient]
  );

  const handleStageDblClick = useCallback(

    (e: Konva.KonvaEventObject<any>) => {
      // The polygonal lasso's gesture spans several clicks; a double-click is
      // what closes it (the two extra vertices it adds are coincident and
      // harmless to the polygon fill).
      if (effectiveTool === 'lasso-polygonal') {
        paint.closePolygonalLasso(!!e.evt?.shiftKey, !!e.evt?.altKey);
        return;
      }
      const target = e.target;
      const id = target.id() || target.getParent()?.id();
      const cutout = id ? findCutoutTarget(store, id) : undefined;
      if (id && cutout?.maskSrc && (doc.mode === 'video' || cutout.type === 'image')) {
        void armCutoutRefinement(store, id);
        return;
      }
      const editId = doubleClickTextEditId(
        pageOutput as DesignerOutput | undefined,
        doc.symbols,
        id
      );
      if (editId) setEditingTextId(editId);
    },
    [pageOutput, doc, effectiveTool, paint, store]
  );

  const findImageDropTarget = useCallback((clientX: number, clientY: number, rect: DOMRect) =>
    resolveImageDropTarget({
      stage: stageRef.current,
      store,
      clientX,
      clientY,
      containerRect: rect,
    }), [store]);

  // Drop from panels (designer elements) and OS file drops.
  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setDragOver(false);
      setDragReplacement(null);
      containerRef.current?.classList.remove('designer-drop-active');
      if (outputFrozen) return;

      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect) return;

      const px = (e.clientX - rect.left - viewportX) / zoom;
      const py = (e.clientY - rect.top - viewportY) / zoom;

      const stock = readStockMediaDrag(e.dataTransfer);
      if (stock) {
        const replacement = !e.shiftKey && isStillImageMedia(stock.kind, stock.item)
          ? findImageDropTarget(e.clientX, e.clientY, rect)
          : null;
        if (replacement) {
          void (async () => {
            const isContentPack = stock.item.source === 'stock' && isContentPackSource(stock.item.stockSource);
            const initial = store.getState();
            if (isOutputFrozen(initial.doc.outputs[initial.currentOutput])) {
              toaster.show(
                t('designer_frozen_read_only', 'This format is frozen. Unfreeze it to edit.'),
                'warning'
              );
              return;
            }
            let item = stock.item;
            // Content packs only expose preview URLs from search, so mint the
            // licensed asset before it replaces the target. Free stock replaces
            // directly, as before.
            try {
              item = await importContentPack(item);
            } catch (error) {
              toaster.show((error as Error).message || t('import_failed', 'Import failed'), 'warning');
              return;
            }
            const notifyFailure = (message: string) => {
              const importedFileId = isContentPack && item.fileId ? item.fileId : undefined;
              if (importedFileId) {
                toaster.show(
                  `${message} ${t('saved_to_files', 'Saved to Files')}`,
                  'warning',
                  `/files?highlight=${encodeURIComponent(importedFileId)}`,
                  t('open_files', 'Open Files'),
                  true
                );
              } else {
                toaster.show(message, 'warning');
              }
            };
            try {
              const replaced = await replaceMediaImageAtDropTarget({
                store,
                target: replacement.target,
                item,
              });
              if (replaced && item.fileId) {
                await recordFileUsage(fetch, item.fileId, 'replace');
              }
              if (!replaced) {
                const currentOutput = store.getState().doc.outputs[store.getState().currentOutput];
                notifyFailure(
                  isOutputFrozen(currentOutput)
                    ? t('designer_frozen_read_only', 'This format is frozen. Unfreeze it to edit.')
                    : t('designer_image_replace_failed', 'That image replacement could not be applied')
                );
              }
            } catch (error) {
              notifyFailure(imageDropErrorMessage(error, t));
            }
          })();
          return;
        }
        void onInsertMedia?.(stock.kind, stock.item, { x: px, y: py });
        return;
      }

      const raw = e.dataTransfer.getData('application/x-designer-element');
      if (raw) {
        if (isVideo) return;
        let payload: Partial<DesignerElement>;
        try {
          payload = JSON.parse(raw);
        } catch {
          return;
        }
        const w = payload.width || 200;
        const h = payload.height || 200;
        addElement({
          id: '',
          type: payload.type || 'image',
          x: px,
          y: py,
          width: w,
          height: h,
          rotation: 0,
          opacity: 1,
          locked: false,
          hidden: false,
          ...payload,
        } as DesignerElement);
        return;
      }

      const files = e.dataTransfer.files;
      if (!files.length) return;

      const file = files[0];
      if (!file.type.startsWith('image/')) return;

      const replacementTarget = !e.shiftKey && isReplaceableImageMime(file.type)
        ? findImageDropTarget(e.clientX, e.clientY, rect)
        : null;
      if (replacementTarget) {
        setUploadingFile(true);
        void uploadDroppedImage(fetch, file)
          .then(async (item) => {
            const replaced = await replaceUploadedImageAtDropTarget({
              fetch, store, target: replacementTarget.target, item,
            });
            if (replaced && item.fileId) {
              await recordFileUsage(fetch, item.fileId, 'replace');
            }
            return replaced;
          })
          .then((replaced) => {
            if (!replaced) {
              toaster.show(t('designer_image_replace_failed', 'That image replacement could not be applied'), 'warning');
            }
          })
          .catch((error) => {
            toaster.show(imageDropErrorMessage(error, t), 'warning');
          })
          .finally(() => setUploadingFile(false));
        return;
      }

      if (isVideo) return;

      // An SVG comes in as EDITABLE PATHS, not as a raster. It used to be
      // uploaded and placed as an `image`, so a vector arrived as pixels and
      // could be neither recoloured nor reshaped.
      if (file.type === 'image/svg+xml') {
        void file.text().then((markup) => {
          const side = Math.min(output.width, output.height) * 0.6;
          const { elements, skipped } = svgToPathElements(markup, {
            x: px,
            y: py,
            width: side,
            height: side,
          });
          if (!elements.length) {
            toaster.show(t('couldnt_import_svg', "Couldn't import that SVG"), 'warning');
            return;
          }
          const state = store.getState();
          for (const el of elements) {
            state.addElement({
              id: '',
              rotation: 0,
              opacity: 1,
              locked: false,
              hidden: false,
              ...el,
            } as DesignerElement);
          }
          if (skipped.length) {
            // Say what was dropped rather than let a partial import look whole.
            toaster.show(
              t('svg_import_skipped', 'Imported as paths; skipped {{tags}}', {
                tags: skipped.join(', '),
              }),
              'warning'
            );
          }
        });
        return;
      }

      setUploadingFile(true);
      const formData = new FormData();
      formData.append('file', file);

      fetch('/files/upload-simple', { method: 'POST', body: formData })
        .then(async (res) => {
          if (!res.ok) throw new Error('Upload failed');
          const data = await res.json() as { id: string; path: string };

          const img = new Image();
          img.onload = () => {
            const natW = img.naturalWidth || 400;
            const natH = img.naturalHeight || 400;
            const { width: w, height: h } = fitWithin(natW, natH, output.width * 0.8, output.height * 0.8);

            store.getState().addElement({
              id: '',
              type: 'image',
              x: px,
              y: py,
              width: w,
              height: h,
              rotation: 0,
              opacity: 1,
              locked: false,
              hidden: false,
              src: data.path,
              fileId: data.id,
              naturalWidth: natW,
              naturalHeight: natH,
              fitMode: 'cover',
              focalPoint: { x: 0.5, y: 0.5 },
            });
            void recordFileUsage(fetch, data.id, 'insert');
            setUploadingFile(false);
          };
          img.onerror = () => {
            setUploadingFile(false);
            toaster.show(t('failed_to_load_dropped_image', 'Failed to load dropped image'), 'warning');
          };
          img.src = data.path;
        })
        .catch(() => {
          setUploadingFile(false);
          toaster.show(t('failed_to_upload_file', 'Failed to upload file'), 'warning');
        });
    },
    [addElement, viewportX, viewportY, zoom, store, output, outputFrozen, toaster, fetch, isVideo, t, findImageDropTarget, onInsertMedia, importContentPack]
  );

  const bg = pageOutput?.bg;
  const bgGrad =
    bg?.type === 'gradient' ? gradientFillProps(bg.gradient, output.width, output.height) : {};
  // The texture is an overlay on the base fill (shared generator tile), painted
  // by a separate fill-pattern Rect in both the visible stack and the backdrop
  // fold — matching the server, where drawBackground composites it over the base.
  const bgTexture = bg?.texture ? textureFillProps(bg.texture) : null;

  const dismissMobileSheet = (event: React.MouseEvent<HTMLDivElement> | React.TouchEvent<HTMLDivElement>) => {
    if (!mobileSheetOpen || !onMobileSheetDismiss) return false;
    if (event.type === 'mousedown' && (event as React.MouseEvent<HTMLDivElement>).button !== 0) return false;
    const target = event.target as HTMLElement | null;
    if (!target?.closest('.konva-stage')) return false;
    event.preventDefault();
    event.stopPropagation();
    onMobileSheetDismiss();
    return true;
  };

  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      ref={containerRef}
      className="flex-1 min-w-0 min-h-[240px] relative overflow-hidden bg-[#e5e7eb] designer-canvas-container mobile:min-h-0"
      // Space-to-pan always wins over the tool's own cursor, so the transient
      // Hand reads correctly no matter which tool is selected.
      style={{
        touchAction: 'none',
        cursor: isPanning
          ? 'grabbing'
          : isSpacePressed
            ? 'grab'
            : isVideo
              ? 'default'
              : toolCursor,
      }}
      tabIndex={0} // eslint-disable-line jsx-a11y/no-noninteractive-tabindex
      role="application"
      aria-label={t('design_canvas', 'Design canvas')}
      onKeyDown={handleKeyDown}
      onMouseDownCapture={dismissMobileSheet}
      onTouchStartCapture={(event) => {
        if (!dismissMobileSheet(event)) handlePinchStart(event);
      }}
      onTouchMoveCapture={handlePinchMove}
      onTouchEndCapture={handlePinchEnd}
      onTouchCancelCapture={handlePinchEnd}
      onMouseMove={(e) => {
        const rect = containerRef.current?.getBoundingClientRect();
        if (!rect) return;
        mousePosRef.current = {
          x: e.clientX - rect.left,
          y: e.clientY - rect.top,
        };
        if (!sendImageAwareness || isVideo) return;
        if (awarenessThrottleRef.current) return;
        awarenessThrottleRef.current = setTimeout(() => {
          awarenessThrottleRef.current = null;
          sendAwareness();
        }, 50);
      }}
      onDragOver={(e) => {
        e.preventDefault();
        if (outputFrozen) {
          e.dataTransfer.dropEffect = 'none';
          return;
        }
        e.dataTransfer.dropEffect = 'copy';
        const rect = containerRef.current?.getBoundingClientRect();
        const fileTypes = e.dataTransfer.files.length
          ? Array.from(e.dataTransfer.files, (file) => file.type)
          : Array.from(e.dataTransfer.items, (item) => item.kind === 'file' ? item.type : '');
        const replacementSource = hasStillImageDrag(e.dataTransfer) || fileTypes.some(isReplaceableImageMime);
        const replacement = rect && !e.shiftKey && replacementSource
          ? findImageDropTarget(e.clientX, e.clientY, rect)
          : null;
        setDragReplacement(replacement);
        if (rect) {
          setDragPosition({
            x: (e.clientX - rect.left - viewportX) / zoom,
            y: (e.clientY - rect.top - viewportY) / zoom,
          });
        }
        setDragOver(true);
        containerRef.current?.classList.add('designer-drop-active');
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node)) return;
        setDragOver(false);
        setDragReplacement(null);
        containerRef.current?.classList.remove('designer-drop-active');
      }}
      onDrop={handleDrop}
    >
      <Stage
        ref={stageRef}
        className="konva-stage"
        width={stageSize.width}
        height={stageSize.height}
        x={viewportX}
        y={viewportY}
        scaleX={zoom}
        scaleY={zoom}
        // Rotate View turns the CANVAS, never the document — it is a viewing
        // aid, so nothing here is persisted or exported.
        rotation={viewRotation}
        onWheel={handleWheel}
        onDblClick={handleStageDblClick}
        onDblTap={handleStageDblClick}
        // The Hand tool pans the same way Space does; both route through the
        // Stage's own drag and commit via onDragEnd below.
        draggable={isSpacePressed || effectiveTool === 'hand'}
        onMouseDown={handleStageMouseDown}
        onMouseMove={handleStageMouseMove}
        onMouseUp={handleStageMouseUp}
        onTouchStart={handleStageMouseDown}
        onTouchMove={handleStageMouseMove}
        onTouchEnd={handleStageMouseUp}
        onMouseLeave={() => {
          setIsPanning(false);
          marqueeStart.current = null;
          setMarquee(null);
        }}
        onDragEnd={(e) => {
          if (e.target === e.target.getStage()) {
            setIsPanning(false);
            setViewport(e.target.x(), e.target.y());
          }
        }}
        onContextMenu={(e) => {
          e.evt.preventDefault();
          if (e.target === e.target.getStage()) {
            const point = stageRef.current?.getRelativePointerPosition();
            setContextMenu({ x: e.evt.clientX, y: e.evt.clientY, targetType: 'canvas', canvasPoint: point });
          }
        }}
      >
        <Layer
          onDragStart={(e) => {
            if (!isVideo) {
              const id = e.target.id();
              if (id && !selectedIds.includes(id)) handleElementSelect(id);
              noteGestureStart();
              store.getState().beginGesture();
            }
          }}
          onDragMove={handleDragMove}
          onDragEnd={handleDragEnd}
        >
          <Rect
            x={0}
            y={0}
            width={output.width}
            height={output.height}
            fill={bg?.type === 'gradient' ? undefined : bg?.color || pageOutput?.background || (isVideo ? '#000000' : '#ffffff')}
            {...bgGrad}
            shadowColor="rgba(0,0,0,0.3)"
            shadowBlur={20}
            shadowOffset={{ x: 0, y: 4 }}
          />
          {bgTexture && (
            // Overlay only — the page-chrome shadow stays on the base Rect
            // alone, and clicks fall through to it for canvas deselect.
            <Rect
              x={0}
              y={0}
              width={output.width}
              height={output.height}
              {...bgTexture}
              listening={false}
            />
          )}
          <CanvasElements
            elements={isVideo ? [] : (pageOutput?.children || [])}
            previewPatches={isVideo ? null : activePreviewPatches}
            symbols={doc.symbols}
            editingTextId={editingTextId}
            geometryNonce={geometryNonce}
            gestureDepth={gestureDepth}
            // Re-cache the adjustment scopes once the bg image arrives — see
            // `backdropKey` on ElementsProps.
            backdropKey={bgImage ? 'bg-loaded' : 'bg-pending'}
            // The Rect above keeps the page drop-shadow (editor chrome, which
            // must never be filtered); this fill-only copy is what an
            // adjustment layer sees, matching the server's page readback.
            backdrop={
              <Group key="__backdrop" listening={false}>
                <Rect
                  x={0}
                  y={0}
                  width={output.width}
                  height={output.height}
                  fill={bg?.type === 'gradient' ? undefined : bg?.color || pageOutput?.background || (isVideo ? '#000000' : '#ffffff')}
                  {...bgGrad}
                  listening={false}
                />
                {bg?.type === 'image' && bgImage && (
                  <KonvaImage
                    image={bgImage}
                    x={0}
                    y={0}
                    width={output.width}
                    height={output.height}
                    // The server cover-crops the page background around
                    // `focalPoint`; the canvas used to stretch it, so a photo
                    // whose aspect didn't match the artboard was authored
                    // squashed and exported cropped — and `bg.focalPoint`, which
                    // the AI composer sets from the subject centroid, did
                    // nothing here at all.
                    crop={computeCoverCrop(
                      bgImage.naturalWidth || output.width,
                      bgImage.naturalHeight || output.height,
                      output.width,
                      output.height,
                      bg.focalPoint
                    )}
                    listening={false}
                  />
                )}
                {bgTexture && (
                  // Folded into the backdrop so an unclipped adjustment layer
                  // sees the texture, exactly as the server's page render does.
                  <Rect
                    x={0}
                    y={0}
                    width={output.width}
                    height={output.height}
                    {...bgTexture}
                    listening={false}
                  />
                )}
              </Group>
            }
            onSelect={handleElementSelect}
            onContextMenu={(elementId, clientX, clientY) => {
              const point = stageRef.current?.getRelativePointerPosition();
              setContextMenu({ x: clientX, y: clientY, targetType: 'element', elementId, canvasPoint: point });
            }}
            // Only the Move tool drags elements; every other tool needs the
            // press for itself. Space-pan also suspends dragging so a pan that
            // starts over an element doesn't move it.
            interactive={!outputFrozen && effectiveTool === 'move' && !isSpacePressed}
          />
          {isVideo && (
            <VideoCanvasOverlay
              store={store}
              width={output.width}
              height={output.height}
              interactive={!outputFrozen && effectiveTool === 'move' && !isSpacePressed}
              onEditText={setEditingTextId}
              onRefineCutout={(clipId) => void armCutoutRefinement(store, clipId)}
              editingTextId={editingTextId}
              getTransformAnchor={() => transformerRef.current?.getActiveAnchor()}
              onClipContextMenu={(clipId, clientX, clientY) =>
                setContextMenu({ x: clientX, y: clientY, targetType: 'clip', elementId: clipId })
              }
              fetchFn={fetch}
            />
          )}
          {/* Artboard edge. Overflow is unclipped, so paint past the edge
              covers the pasteboard and the design boundary disappears — this
              hairline stays on top of both. A separate node, not a stroke on
              the bg Rect, which carries the page-chrome shadow. Editor chrome
              like the grid below: exports render from the document and never
              see it. */}
          <Rect
            x={0}
            y={0}
            width={output.width}
            height={output.height}
            stroke="rgba(120,130,150,0.55)"
            strokeWidth={1 / zoom}
            listening={false}
          />
          {/* Grid overlay. Editor chrome: drawn on the stage but never in an
              export, which renders from the document, not from this component. */}
          {showGrid &&
            !isVideo &&
            gridLines.map((line) => (
              <KonvaLine
                key={`grid-${line.join(',')}`}
                points={line}
                stroke="rgba(120,130,150,0.28)"
                strokeWidth={1 / zoom}
                listening={false}
              />
            ))}

          {/* Ruler guides — draggable, unlike the transient snap guides below. */}
          {!isVideo &&
            (['x', 'y'] as const).flatMap((axis) =>
              (docGuides[axis] || []).map((position, index) => (
                <KonvaLine
                  key={`guide-${axis}-${index}`}
                  points={
                    axis === 'x'
                      ? [position, -GUIDE_OVERREACH, position, output.height + GUIDE_OVERREACH]
                      : [-GUIDE_OVERREACH, position, output.width + GUIDE_OVERREACH, position]
                  }
                  stroke="#22C3E6"
                  strokeWidth={1 / zoom}
                  hitStrokeWidth={8 / zoom}
                  draggable={!outputFrozen}
                  dragBoundFunc={(pos) => ({
                    x: axis === 'x' ? pos.x : 0,
                    y: axis === 'y' ? pos.y : 0,
                  })}
                  onDragEnd={(e) => {
                    const moved =
                      position + (axis === 'x' ? e.target.x() : e.target.y()) / 1;
                    e.target.position({ x: 0, y: 0 });
                    // Dragged back onto its ruler means "delete", the same
                    // gesture every other editor uses.
                    store.getState().moveGuide(
                      axis,
                      index,
                      moved < -GUIDE_DELETE_SLACK ? null : Math.round(moved)
                    );
                  }}
                  onDblClick={() => store.getState().moveGuide(axis, index, null)}
                />
              ))
            )}

          {guides.map((g) => (
            <KonvaLine key={g.points.join(',')} points={g.points} stroke="#FF3B7F" strokeWidth={1 / zoom} dash={[4, 4]} listening={false} />
          ))}
          {/* Equal-spacing measurement: a bar across each matching gap, with the
              distance stated once. Illustrator draws the same thing. */}
          {spacingGuide?.spans.map((span, i) => {
            const horizontal = spacingGuide.axis === 'x';
            const mid = (span.from + span.to) / 2;
            return (
              <React.Fragment key={`${span.from}-${span.to}-${i}`}>
                <KonvaLine
                  points={
                    horizontal
                      ? [span.from, spacingGuide.cross, span.to, spacingGuide.cross]
                      : [spacingGuide.cross, span.from, spacingGuide.cross, span.to]
                  }
                  stroke="#FF3B7F"
                  strokeWidth={1 / zoom}
                  listening={false}
                />
                <KonvaText
                  x={horizontal ? mid : spacingGuide.cross + 4 / zoom}
                  y={horizontal ? spacingGuide.cross - 14 / zoom : mid}
                  text={String(Math.round(spacingGuide.gap))}
                  fontSize={11 / zoom}
                  fill="#FF3B7F"
                  listening={false}
                />
              </React.Fragment>
            );
          })}
          {showSafeZones && safeZonePreset && (
            <SafeZoneOverlay presetId={safeZonePreset} width={output.width} height={output.height} visible={true} zoom={zoom} />
          )}
          {marquee && (
            <Rect
              x={marquee.x}
              y={marquee.y}
              width={marquee.w}
              height={marquee.h}
              fill="rgba(43,92,211,0.12)"
              stroke="#2B5CD3"
              strokeWidth={1 / zoom}
              listening={false}
            />
          )}
          {/* Marching ants for the active pixel selection. Drawn as boundary
              segments rather than a re-rasterised outline so it stays crisp at
              any zoom. */}
          {paint.selection && (
            <KonvaLine
              points={[]}
              listening={false}
              sceneFunc={(ctx: Konva.Context, shape: Konva.Shape) => {
                ctx.beginPath();
                for (const [x1, y1, x2, y2] of maskOutline(paint.selection!)) {
                  ctx.moveTo(x1, y1);
                  ctx.lineTo(x2, y2);
                }
                ctx.strokeShape(shape);
              }}
              stroke="#ffffff"
              strokeWidth={1 / zoom}
              dash={[4 / zoom, 4 / zoom]}
              shadowColor="#000000"
              shadowBlur={2 / zoom}
            />
          )}

          {/* In-progress lasso trail. */}
          {paint.lassoPoints && paint.lassoPoints.length > 1 && (
            <KonvaLine
              points={paint.lassoPoints.flatMap((p) => [p.x, p.y])}
              stroke="#2B5CD3"
              strokeWidth={1.5 / zoom}
              dash={[4 / zoom, 3 / zoom]}
              listening={false}
            />
          )}

          {/* In-progress Pen path: the curve so far plus its anchors, so the
              user can see what closing the path would produce. */}
          {penDraft && penDraft.nodes.length > 0 && (
            <>
              <Shape
                listening={false}
                sceneFunc={(ctx: Konva.Context, shape: Konva.Shape) => {
                  tracePathNodes(ctx as never, penDraft.nodes, penDraft.closed);
                  ctx.strokeShape(shape);
                }}
                stroke="#2B5CD3"
                strokeWidth={1.5 / zoom}
              />
              {penDraft.nodes.map((n, i) => (
                <Rect
                  key={`pen-anchor-${i}`}
                  x={n.x - 3 / zoom}
                  y={n.y - 3 / zoom}
                  width={6 / zoom}
                  height={6 / zoom}
                  fill={i === 0 ? '#2B5CD3' : '#ffffff'}
                  stroke="#2B5CD3"
                  strokeWidth={1 / zoom}
                  listening={false}
                />
              ))}
            </>
          )}

          {/* Direct Selection: expose the selected path's anchors for dragging.
              A locked path (own lock or a locked parent group) keeps its
              anchors visible for inspection, but they refuse to drag and say
              why instead of silently editing geometry. */}
          {effectiveTool === 'direct-select' && penEditTarget && (
            <>
              {(penEditTarget.nodes || []).map((n, i) => (
                <Rect
                  key={`node-${i}`}
                  name="path-anchor"
                  x={penEditTarget.x + n.x - 4 / zoom}
                  y={penEditTarget.y + n.y - 4 / zoom}
                  width={8 / zoom}
                  height={8 / zoom}
                  fill="#ffffff"
                  stroke="#2B5CD3"
                  strokeWidth={1 / zoom}
                  draggable={!penEditLocked}
                  onMouseDown={() => {
                    if (penEditLocked) {
                      toaster.show(
                        t('designer_layer_locked', 'Layer is locked'),
                        'warning'
                      );
                    }
                  }}
                  onDragEnd={(e) => {
                    if (penEditLocked) {
                      toaster.show(
                        t('designer_layer_locked', 'Layer is locked'),
                        'warning'
                      );
                      return;
                    }
                    const node = e.target;
                    const nodes = (penEditTarget.nodes || []).slice();
                    const dx = node.x() + 4 / zoom - (penEditTarget.x + nodes[i].x);
                    const dy = node.y() + 4 / zoom - (penEditTarget.y + nodes[i].y);
                    nodes[i] = {
                      ...nodes[i],
                      x: nodes[i].x + dx,
                      y: nodes[i].y + dy,
                      ...(typeof nodes[i].inX === 'number'
                        ? { inX: (nodes[i].inX as number) + dx, inY: (nodes[i].inY as number) + dy }
                        : {}),
                      ...(typeof nodes[i].outX === 'number'
                        ? { outX: (nodes[i].outX as number) + dx, outY: (nodes[i].outY as number) + dy }
                        : {}),
                    };
                    if (updateElement(penEditTarget.id, refitPathElement(penEditTarget, nodes))) {
                      pushHistory('edit_path');
                    }
                  }}
                />
              ))}
            </>
          )}

          {/* Artboard tool: drag the frame's corner to resize the output. The
              inspector's numeric Width/Height stay the precise route; this is
              the direct-manipulation one. */}
          {effectiveTool === 'artboard' && output && (
            <Rect
              x={output.width - 14 / zoom}
              y={output.height - 14 / zoom}
              width={14 / zoom}
              height={14 / zoom}
              fill="#ffffff"
              stroke="#2B5CD3"
              strokeWidth={1.5 / zoom}
              draggable={!outputFrozen}
              onDragMove={(e) => {
                const node = e.target;
                const w = Math.max(16, Math.round(node.x() + 14 / zoom));
                const h = Math.max(16, Math.round(node.y() + 14 / zoom));
                setArtboardPreview({ w, h });
              }}
              onDragEnd={(e) => {
                const node = e.target;
                const w = Math.max(16, Math.round(node.x() + 14 / zoom));
                const h = Math.max(16, Math.round(node.y() + 14 / zoom));
                setArtboardPreview(null);
                store.getState().resizeOutput(currentOutput, w, h);
              }}
            />
          )}
          {artboardPreview && (
            <Rect
              x={0}
              y={0}
              width={artboardPreview.w}
              height={artboardPreview.h}
              stroke="#2B5CD3"
              strokeWidth={1.5 / zoom}
              dash={[6 / zoom, 4 / zoom]}
              listening={false}
            />
          )}

          {gradientSession && gradientTarget && (
            <>
              <Rect
                name="gradient-target-highlight"
                x={gradientTarget.x}
                y={gradientTarget.y}
                width={gradientTarget.width}
                height={gradientTarget.height}
                rotation={gradientTarget.rotation}
                scaleX={gradientTarget.flipX ? -1 : 1}
                scaleY={gradientTarget.flipY ? -1 : 1}
                offsetX={gradientTarget.flipX ? gradientTarget.width : 0}
                offsetY={gradientTarget.flipY ? gradientTarget.height : 0}
                stroke="#2B5CD3"
                strokeWidth={2 / zoom}
                dash={[6 / zoom, 4 / zoom]}
                listening={false}
              />
              <KonvaLine
                name="gradient-drag-guide"
                points={[
                  gradientSession.start.x, gradientSession.start.y,
                  gradientSession.current.x, gradientSession.current.y,
                ]}
                stroke="#2B5CD3"
                strokeWidth={2 / zoom}
                listening={false}
              />
            </>
          )}

          {/* Crop tool: direct-manipulation overlay over the selected element.
              The inspector's percentage sliders remain the numeric route; both
              compose onto any existing crop through crop-geometry. */}
          {effectiveTool === 'crop' && cropTarget && cropNatural && cropEnabled && (
            <CropOverlay
              key={cropSessionKey}
              element={cropTarget}
              natural={cropNatural}
              zoom={zoom}
              fraction={cropFraction}
              onDraftChange={(fraction, lastHandle) => {
                const display = cropDisplayBox(cropTarget, cropNatural);
                setCropDraft({
                  key: cropSessionKey,
                  fraction: constrainFractionToRatio(
                    normaliseFraction(fraction),
                    parseCropRatio(cropRatio),
                    display.width,
                    display.height,
                    lastHandle
                  ),
                  lastHandle,
                });
              }}
              onCommit={commitCrop}
              onCancel={cancelCrop}
            />
          )}

          {groupOutlines.map((outline) => (
            <Rect
              key={outline.groupId}
              name="group-selection-outline"
              x={outline.x - 4 / zoom}
              y={outline.y - 4 / zoom}
              width={outline.width + 8 / zoom}
              height={outline.height + 8 / zoom}
              stroke="#2B5CD3"
              strokeWidth={1.5 / zoom}
              dash={[2 / zoom, 3 / zoom]}
              listening={false}
            />
          ))}

          {/* Transform handles belong to the Move tool. Other tools keep the
              selection but hide the handles, so a stray anchor can't swallow a
              brush stroke or a marquee drag. */}
          {/* A video document selects a CLIP rather than element ids, so the
              handles have to key off whichever selection this document uses. */}
          {!outputFrozen && (isVideo ? selectedClips.length > 0 : selectedIds.length > 0) &&
            effectiveTool === 'move' && (
            <Transformer
              ref={setTransformerRef}
              rotateEnabled={true}
              ignoreStroke={true}
              enabledAnchors={['top-left', 'top-center', 'top-right', 'middle-left', 'middle-right', 'bottom-left', 'bottom-center', 'bottom-right']}
              borderStroke="#2B5CD3"
              borderStrokeWidth={1.5}
              anchorFill="#ffffff"
              anchorStroke="#2B5CD3"
              anchorSize={coarsePointer ? 22 : 10}
              anchorCornerRadius={coarsePointer ? 8 : 5}
              rotateAnchorOffset={coarsePointer ? 40 : 24}
              onTransformStart={() => {
                if (isVideo) return;
                const transformer = transformerRef.current;
                transformNodesRef.current = transformer ? transformer.nodes().slice() : [];
                transformOriginalsRef.current.clear();
                noteGestureStart();
                store.getState().beginGesture();
              }}
              onTransform={handleTransform}
              onTransformEnd={handleTransformEnd}
            />
          )}
        </Layer>
      </Stage>

      {gradientReady && gradientTarget && (
        <div
          data-testid="gradient-actions"
          className="absolute bottom-4 start-1/2 z-30 flex -translate-x-1/2 items-center gap-1 rounded-md border border-studioBorder bg-newBgColorInner p-1 shadow-menu"
        >
          <button
            type="button"
            className="min-h-[32px] px-3 rounded-sm bg-designerAccent text-[12px] font-medium text-white hover:bg-designerAccent/90"
            onClick={commitGradient}
          >
            {t('apply', 'Apply')}
          </button>
          <button
            type="button"
            className="min-h-[32px] px-3 rounded-sm text-[12px] text-textColor hover:bg-boxHover"
            onClick={clearGradient}
          >
            {t('cancel', 'Cancel')}
          </button>
        </div>
      )}

      {effectiveTool === 'crop' && cropEnabled && (
        <div
          data-testid="crop-actions"
          className="absolute bottom-4 start-1/2 z-30 flex -translate-x-1/2 items-center gap-1 rounded-md border border-studioBorder bg-newBgColorInner p-1 shadow-menu"
        >
          <button
            type="button"
            className="min-h-[32px] px-3 rounded-sm bg-designerAccent text-[12px] font-medium text-white hover:bg-designerAccent/90"
            onClick={commitCrop}
          >
            {t('done', 'Done')}
          </button>
          <button
            type="button"
            className="min-h-[32px] px-3 rounded-sm text-[12px] text-textColor hover:bg-boxHover"
            onClick={cancelCrop}
          >
            {t('cancel', 'Cancel')}
          </button>
          <button
            type="button"
            className="min-h-[32px] px-3 rounded-sm text-[12px] text-textColor hover:bg-boxHover"
            onClick={() => setCropDraft({
              key: cropSessionKey,
              fraction: cropInitialFraction,
              lastHandle: undefined,
            })}
          >
            {t('reset', 'Reset')}
          </button>
        </div>
      )}

      {outputFrozen && (
        <div
          className="pointer-events-none absolute inset-0 z-10 flex items-start justify-center pt-4"
          aria-disabled="true"
          data-testid="frozen-canvas-guard"
        >
          <div className="pointer-events-none rounded-md border border-studioBorder bg-newBgColorInner px-3 py-2 text-[12px] text-textColor shadow-menu">
            {t('designer_frozen_read_only', 'This format is frozen. Unfreeze it to edit.')}
          </div>
        </div>
      )}

      {isVideo && selectedClip && (
        <div className="absolute top-2 end-2 z-30 flex gap-1 rounded-md border border-studioBorder bg-newBgColorInner p-1 shadow-menu">
          <button
            type="button"
            className="px-2 py-1 rounded-sm text-[11px] text-textColor hover:bg-boxHover"
            onClick={() => store.getState().copySelectedClips()}
          >
            {t('copy', 'Copy')}
          </button>
          <button
            type="button"
            className="px-2 py-1 rounded-sm text-[11px] text-textColor hover:bg-boxHover"
            onClick={() => store.getState().pasteClips(store.getState().playheadMs)}
          >
            {t('designer_action_paste_paste', 'Paste')}
          </button>
          <button
            type="button"
            className="px-2 py-1 rounded-sm text-[11px] text-textColor hover:bg-boxHover"
            onClick={() =>
              store.getState().duplicateClip(
                selectedClip.outputIndex,
                selectedClip.trackId,
                selectedClip.clipId
              )
            }
          >
            {t('designer_action_duplicate_duplicate', 'Duplicate')}
          </button>
        </div>
      )}

      {dragOver && !uploadingFile && (
        <div
          data-drop-mode={dragReplacement ? 'replace' : 'insert'}
          className={dragReplacement
            ? 'absolute pointer-events-none z-40 rounded-lg border-2 border-solid border-designerAccent bg-designerAccent/10'
            : 'absolute pointer-events-none z-40 flex h-12 w-12 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-lg border-2 border-dashed border-designerAccent bg-designerAccent/10'}
          style={dragReplacement ? {
            left: dragReplacement.bounds.x,
            top: dragReplacement.bounds.y,
            width: dragReplacement.bounds.width,
            height: dragReplacement.bounds.height,
          } : {
            left: dragPosition.x * zoom + viewportX,
            top: dragPosition.y * zoom + viewportY,
          }}
        >
          {dragReplacement && (
            <span className="absolute start-1 top-1 rounded bg-newBgColorInner px-2 py-1 text-[12px] font-medium whitespace-nowrap text-btnPrimaryAccent">
              {t('designer_drop_to_replace', 'Drop to replace')}
            </span>
          )}
        </div>
      )}

      {uploadingFile && (
        <div className="absolute inset-0 z-40 flex items-center justify-center bg-[#e5e7eb]/60">
          <div className="flex items-center gap-2 px-4 py-2 rounded-lg bg-newBgColorInner border border-studioBorder text-[13px] text-textColor">
            <svg className={`w-4 h-4 ${reduceMotion ? '' : 'animate-spin'}`} viewBox="0 0 24 24" fill="none">
              <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" strokeDasharray="32" opacity="0.3" />
              <path d="M12 2a10 10 0 0 1 10 10" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
            </svg>
            {t('uploading_ellipsis', 'Uploading…')}
          </div>
        </div>
      )}

      {showRulers && (
        <Rulers
          zoom={zoom}
          viewportX={viewportX}
          viewportY={viewportY}
          width={stageSize.width}
          height={stageSize.height}
          onDragOutGuide={
            isVideo ? undefined : (axis, position) => store.getState().addGuide(axis, position)
          }
        />
      )}

      {hud && (
        <div
          className="absolute pointer-events-none z-10 px-2 py-1 rounded-sm bg-designerAccent text-white text-[11px] font-medium"
          style={{ left: viewportX + hud.x * zoom, top: viewportY + hud.y * zoom }}
        >
          {hud.text}
        </div>
      )}

      {editingTextId && !isVideo && (() => {
        const target = resolveTextEditTarget(
          output as DesignerOutput | undefined,
          doc.symbols,
          editingTextId
        );
        if (!target) return null;
        return (
          <TextEditingOverlay
            element={target.element}
            stageRect={{ x: viewportX, y: viewportY, scale: zoom }}
            onUpdate={(id, updates) => {
              // A commit can arrive from the overlay's UNMOUNT cleanup (the
              // target vanished mid-edit), so re-resolve against the live
              // store rather than trusting the render-time target — a
              // genuinely gone element gets no write, only the state cleanup.
              const liveState = store.getState();
              const liveTarget = resolveTextEditTarget(
                liveState.doc.outputs[liveState.currentOutput] as DesignerOutput | undefined,
                liveState.doc.symbols,
                id
              );
              if (!liveTarget) return;
              if (target.instanceId && target.childId) {
                // A symbol child writes through the instance's overrides — the
                // only channel an instance may write (see symbol-edit.ts).
                const instance = (pageOutput?.children || []).find(
                  (c: DesignerElement) => c.id === target.instanceId
                );
                if (instance) {
                  const definition = instance.symbolId
                    ? doc.symbols?.find(
                        (d: SymbolDefinition) => d.id === instance.symbolId
                      )
                    : undefined;
                  updateElement(target.instanceId, {
                    ...symbolTextCommit(
                      instance,
                      target.childId,
                      updates.text ?? '',
                      updates.fill
                    ),
                    // Longer copy refits the pill instead of shrinking the
                    // font — see refitSymbolToText.
                    ...(definition
                      ? refitSymbolToText(
                          instance,
                          definition,
                          target.childId,
                          updates.text ?? '',
                          measureForElement(target.element)
                        )
                      : null),
                  });
                }
                return;
              }
              updateElement(id, updates);
            }}
            onAdjustFontSize={(delta) => adjustSelectedTextFontSize(store, delta)}
            onComplete={() => setEditingTextId(null)}
          />
        );
      })()}

      {/* Same editor over a text CLIP. The overlay only reads geometry and type
          fields, so a clip is adapted into that shape rather than the component
          being taught about two document models. Geometry comes from the
          COMPOSED props so the editor sits over an animated clip correctly. */}
      {editingTextId && isVideo && (() => {
        const vo = output as unknown as VideoOutput | undefined;
        if (!vo?.tracks) return null;
        const track = vo.tracks.find((tr) =>
          tr.clips.some((c) => c.id === editingTextId)
        );
        const clip = track?.clips.find((c) => c.id === editingTextId);
        if (!track || !clip) return null;
        const composed = composeClipsAtPlayhead(vo, editingPlayheadMs).find(
          (c) => c.clip.id === editingTextId
        );
        const boxProps = composed?.props;
        const pseudo = {
          id: clip.id,
          type: 'text',
          x: boxProps?.x ?? clip.x ?? 0,
          y: boxProps?.y ?? clip.y ?? 0,
          width: boxProps?.width ?? clip.width ?? 200,
          height: boxProps?.height ?? clip.height ?? 40,
          rotation: boxProps?.rotation ?? clip.rotation ?? 0,
          opacity: 1,
          locked: false,
          hidden: false,
          text: clip.text || '',
          textOrientation: clip.textOrientation,
          fontFamily: clip.fontFamily,
          fontSize: clip.fontSize,
          fontWeight: clip.fontWeight,
          fontStyle: clip.fontStyle,
          fill: clip.fill,
        } as DesignerElement;
        return (
          <TextEditingOverlay
            element={pseudo}
            stageRect={{ x: viewportX, y: viewportY, scale: zoom }}
            onUpdate={(id, updates) =>
              store.getState().updateClip(currentOutput, track.id, id, {
                text: updates.text,
                // A caption clip renders from its `words`, not `text` — a text
                // edit must re-derive them (same count keeps timings, a changed
                // count re-splits evenly) or the karaoke caption keeps showing
                // the pre-edit words.
                ...(track.type === 'caption'
                  ? { words: reconcileCaptionWords(updates.text ?? '', clip) }
                  : null),
              })
            }
            onAdjustFontSize={(delta) => adjustSelectedTextFontSize(store, delta)}
            onComplete={() => setEditingTextId(null)}
          />
        );
      })()}

      <div
        role="group"
        aria-label={t('canvas_zoom_controls', 'Canvas zoom controls')}
        data-testid="canvas-zoom-controls"
        className="absolute bottom-3 start-3 z-10 flex items-center gap-1 rounded-lg border border-studioBorder bg-newBgColorInner px-2 py-1.5 text-[12px] text-textColor shadow-menu"
      >
        <button
          type="button"
          onClick={() => setZoom(zoom / 1.25)}
          className="flex h-8 w-8 items-center justify-center rounded-sm text-[18px] hover:bg-studioBorder/30 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent"
          aria-label={t('zoom_out', 'Zoom out')}
        >
          −
        </button>
        <span aria-live="polite" aria-atomic="true" className="min-w-[48px] text-center tabular-nums">
          {Math.round(zoom * 100)}%
        </span>
        <button
          type="button"
          onClick={() => setZoom(zoom * 1.25)}
          className="flex h-8 w-8 items-center justify-center rounded-sm text-[18px] hover:bg-studioBorder/30 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent"
          aria-label={t('zoom_in', 'Zoom in')}
        >
          +
        </button>
        <button
          type="button"
          onClick={fitToScreen}
          className="flex h-8 min-w-12 items-center justify-center rounded-sm px-2 font-medium hover:bg-studioBorder/30 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent"
          aria-label={t('fit_to_screen', 'Fit to screen')}
        >
          {t('fit', 'Fit')}
        </button>
      </div>

      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          targetType={contextMenu.targetType}
          elementId={contextMenu.elementId}
          canvasPoint={contextMenu.canvasPoint}
          store={store}
          onClose={() => setContextMenu(null)}
          onAddImage={onAddImage}
        />
      )}
    </div>
  );
};
