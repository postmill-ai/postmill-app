import { create } from 'zustand';
import { defaultDesignName } from './design-name';
import { CHANNEL_PRESETS } from '@postmill-ai/nestjs-libraries/integrations/social/channel-presets';
import { detectFocalPoint } from './reflow';
import {
  clipCreationHistoryLabel,
  clipPatchHistoryLabel,
  elementCreationHistoryLabel,
  elementPatchHistoryLabel,
} from './history-labels';
import {
  disposeAllBuffers,
  disposeElementBuffers,
  reconcileBuffersWithDoc,
} from './raster-layers';
import { DEFAULT_TOOL_ID, getTool, railGroupOfTool, railMemoryKey } from './tools';
import type { SelectionMask } from './selection-mask';
import { DESIGNER_DOC_VERSION, MAX_DIMENSION, MAX_OUTPUTS, MAX_VIDEO_DURATION_MS } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.limits';
import { splitSourceForClip, splitSpeedCurveForClip } from '@postmill-ai/nestjs-libraries/media/designer-doc/speed-curve';
import {
  pageChildren,
  withPageChildren,
  pageCount,
  appendPage,
  removePageAt,
  duplicatePageAt,
  movePage,
  cloneElementsForDuplication,
  currentPageAfterReorder,
  currentPageAfterHistory,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.pages';
import {
  duplicateImageOutput,
  duplicateVideoOutput,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/output-duplication';
import {
  migrateDoc,
  genId,
  matchPreset,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.migrate';
import { withLoopAnimationVersion, withMotionPathVersion, withTextStrokeVersion } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.version';
import { rescaleMotionPathTimes, splitMotionPath } from '@postmill-ai/nestjs-libraries/media/designer-doc/motion-path';
import {
  smartReflow,
  reflowBackground,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/reflow';
import { restoreMissingPrimaryElements, resizeImageOutput, seedCopy, seedChildren } from '@postmill-ai/nestjs-libraries/media/designer-doc/seed-copy';
import { canSplitClipAt, splitClipAnimation, splitClipTransitions } from './timeline-split';
import { clampFreezeAtMs } from './clip-freeze';
import { TEXT_ANIMATION_PRESETS, buildTextAnimationUpdate, matchTextAnimationPreset } from './text-animation-presets';
import {
  applyLinked,
  applyElementPatch,
  applyLinkedVideoClip,
  GEOMETRY_KEYS,
  outputsLinkedForInsertion,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/apply-linked';
import {
  hasFrozenOutputMutation,
  isOutputFrozen,
  structurallyEqual,
  withOutputFrozen,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/output-freeze';
import {
  seedVideoOutput,
  reflowVideoOutputInPlace,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/video-reflow';
import {
  moveLayers,
  descendantIds,
  groupBounds,
  effectivelyLockedIds,
  isEffectivelyLocked,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/layer-tree';
import type {
  DesignerDoc,
  DesignerElement,
  DesignerOutput,
  VideoOutput,
  VideoTrack,
  VideoClip,
  VideoMarker,
  ClipTransition,
  DesignerBackground,
  DesignerGradient,
  DesignerTexture,
  DesignerMask,
  TextRun,
  DesignerAttribution,
  DesignerTextShadow,
  StickerFrame,
  DesignerBlendMode,
  DesignerLayerStyle,
  DesignerPattern,
  DesignerFillStyle,
  DesignerAdjustment,
  DesignerPageContent,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.schema';
import type { FillContents } from '@postmill-ai/nestjs-libraries/media/designer-doc/fill-stroke';
import { mergeKeyframes } from './keyframe-props';
import {
  planAnimationPaste,
  snapshotAnimation,
  type AnimationPatch,
  type AnimationSkipReason,
  type AnimationSnapshot,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/animation-clipboard';
import { expandClipRefs, groupRefsForClip, toggleClipRefs } from './video-selection';
import {
  planClipArrangement,
  expandClipArrangementRefs,
  type ClipArrangementDirection,
  type ClipArrangementFailure,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/clip-arrangement';
import type { DesignerAssistantSuggestionEntry } from './panels/designer-assistant-cache';
import { generatedLayerName } from './panels/layer-presentation';

export type {
  DesignerDoc,
  DesignerElement,
  DesignerOutput,
  VideoOutput,
  VideoTrack,
  VideoClip,
  VideoMarker,
  ClipTransition,
  DesignerBackground,
  DesignerGradient,
  DesignerTexture,
  DesignerMask,
  TextRun,
  DesignerAttribution,
  DesignerTextShadow,
  StickerFrame,
  DesignerBlendMode,
  DesignerLayerStyle,
  DesignerPattern,
  DesignerFillStyle,
  DesignerAdjustment,
  DesignerPageContent,
  FillContents,
};
export { migrateDoc };

/** Hard cap on timeline tracks per output — unbounded track creation (the
 *  drag-below-creates-track gesture, landing on occupied tracks) would
 *  otherwise grow the doc and the render graph without limit. */
export const MAX_TRACKS = 40;

/**
 * The single clip-write guard.
 *
 * Every surface that mutates a clip — inspector controls, the keyframe lane,
 * the paint tools, smart-filter bakes — funnels through this resolution, so
 * "the track is locked" cannot drift between gestures, history and autosave.
 * Null means the write must be refused: no doc change, no history entry, no
 * upload. A frozen output and a missing clip are refused for the same reason.
 */
export const resolveClipWriteTarget = (
  doc: DesignerDoc,
  outputIndex: number,
  trackId: string,
  clipId: string
): { output: VideoOutput; track: VideoTrack; clip: VideoClip } | null => {
  const output = doc.outputs[outputIndex] as VideoOutput | undefined;
  if (!output || doc.mode !== 'video' || isOutputFrozen(output)) return null;
  const track = output.tracks.find((candidate) => candidate.id === trackId);
  if (!track || track.locked) return null;
  const clip = track.clips.find((candidate) => candidate.id === clipId);
  if (!clip) return null;
  return { output, track, clip };
};
export {
  pageChildren,
  pageCount,
  pageBackground,
  pageName,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.pages';

export interface AnimationCopyResult {
  status: 'copied' | 'empty' | 'unknown' | 'org-required';
  skipped: AnimationSkipReason[];
}

export interface AnimationSkipDetail {
  clipId?: string;
  reasons: AnimationSkipReason[];
}

export interface AnimationPasteResult {
  status: 'pasted' | 'empty' | 'org-mismatch' | 'frozen' | 'no-targets';
  targetCount: number;
  skipped: AnimationSkipDetail[];
}

export interface ElementMutationResult {
  affectedOutputs: number[];
  skippedFrozenOutputs: number[];
}

export interface ElementMutationNotice extends ElementMutationResult {
  id: number;
  kind: 'add' | 'remove';
}

export interface ElementMutationOptions {
  notify?: boolean;
  scope?: 'current' | 'all';
  /** Internal actions (replace-in-place, detach symbol) may delete locked layers. */
  includeLocked?: boolean;
}

export interface DesignerState {
  doc: DesignerDoc;
  selectedIds: string[];
  /**
   * Layer the user asked to rename from the Layer menu. The panel owns the
   * inline editor, so the menu action just names the target and the panel
   * picks it up; it clears itself once the editor opens.
   */
  renamingId: string | null;
  currentOutput: number;
  /**
   * 0-based page within the CURRENT output (doc v8): 0 is page 1
   * (`output.children`), n ≥ 1 is `output.pages[n - 1]`. Editor state, not
   * document content — it resets/clamps whenever outputs or history change.
   */
  currentPage: number;
  zoom: number; viewportX: number; viewportY: number;
  history: DesignerDoc[]; historyIndex: number;
  /**
   * What each history entry DID, parallel to `history`. Optional at every call
   * site — an unlabelled push reads as a generic edit rather than forcing all
   * ~60 callers to be touched at once.
   */
  historyLabels: string[];
  // The history index that matches the last persisted doc, so undo/redo back to a
  // saved state clears isDirty instead of always reporting unsaved.
  savedHistoryIndex: number;
  designId: string | null;
  designSession: number;
  designTemplateId: string | null;
  templateId: string | null;
  batchId: string | null;
  batchName: string | null;
  designName: string;
  designFolder: { id: string; name: string } | null;
  isUserNamed: boolean;
  isDirty: boolean; isSaving: boolean; lastSaved: Date | null;
  designUpdatedAt: string | null;
  /** Editor-only projection state; preview patches never enter `doc` or history. */
  previewRevision: number;
  isPreviewing: boolean;
  previewPatches: Record<string, Partial<DesignerElement>> | null;
  previewOutput: number | null;
  previewPage: number | null;
  /** An autosave write failed and a backoff retry is pending — drives the header pill. */
  saveFailed: boolean;
  /** Retries gave up after repeated failures; the next real edit re-arms them. */
  saveRetryPaused: boolean;
  clipboard: DesignerElement[];
  clipboardSource: { width: number; height: number; typeBudget?: number } | null;
  editFormatOnly: boolean;
  brandEnforcement: boolean;
  brandAdminOverride: boolean;
  playheadMs: number;
  /**
   * Whether timeline playback is currently running. Ephemeral editor state
   * (never part of history); mirrored from VideoTimeline so sibling subtrees —
   * the canvas overlay's repaint loop — can gate per-frame work on it without
   * prop-threading through DesignerCanvas.
   */
  isPlaying: boolean;
  /** Active canvas gestures; document autosave waits for the final commit. */
  gestureDepth: number;
  /** The primary selection — drives the inspector. Always a member of `selectedClips`. */
  selectedClip: { outputIndex: number; trackId: string; clipId: string } | null;
  motionPathRecording: {
    outputIndex: number;
    trackId: string;
    clipId: string;
    startedAtMs: number;
    originalPath?: VideoClip['motionPath'];
  } | null;
  /** Selected editable point on the active motion path; editor state only. */
  motionPathPointIndex: number | null;
  /**
   * Multi-select on the video timeline. Editor state, deliberately NOT part of
   * history (snapshots carry only `doc`). Members carry no outputIndex — track
   * ids are doc-unique and the timeline only renders the current output.
   */
  selectedClips: { trackId: string; clipId: string }[];
  /**
   * Clips copied from the timeline. `trackId` targets the paste at the original
   * track; `trackType` is the fallback when that track is gone (find-or-create,
   * the same rule add-media-to-timeline uses).
   */
  clipClipboard: { clip: VideoClip; trackId: string; trackType: VideoTrack['type'] }[];
  /** Deep-cloned clip-relative keyframes for the audio keyframe clipboard. */
  keyframeClipboard: NonNullable<VideoClip['keyframes']> | null;
  /** In-memory, organization-bound animation snapshot; never persisted in the document. */
  animationClipboard: { orgId: string; snapshot: AnimationSnapshot } | null;
  linkedUpdateFlash: Record<number, number>;
  elementMutationNotice: ElementMutationNotice | null;
  // View prefs / canvas requests (menu-driven)
  snapEnabled: boolean;
  /** Timeline clip/marker snapping — a view pref like `snapEnabled`, not document content. */
  timelineSnap: boolean;
  /** Video timeline panel height in px (drag-resized); view pref, clamped on write. */
  timelineHeight: number;
  timelineDensity: 'comfortable' | 'compact';
  collapsedTimelineTrackIds: string[];
  timelineCollapsed: boolean;
  /** Grid overlay — a view pref, like snapping, not part of the document. */
  showGrid: boolean;
  gridSize: number;
  snapToGrid: boolean;
  fitNonce: number;
  // Photoshop-style tool palette (see tools.ts). Tool state is editor UI, not
  // document content — it is deliberately NOT part of DesignerDoc and never
  // reaches the renderer.
  activeTool: string;
  /** Last tool used per group, so a rail slot shows the option you last picked. */
  lastToolPerGroup: Record<string, string>;
  /** Per-tool settings shown in the options bar, keyed by tool id. */
  toolOptions: Record<string, Record<string, unknown>>;
  /**
   * The pixel selection — Photoshop's marching ants.
   *
   * Editor state, NOT document content: it lives here rather than inside the
   * paint hook only so the Select menu and the filter runner can reach it, and
   * it must never be written into `doc`, or every marquee drag would land in
   * undo history and in the saved design.
   */
  selection: SelectionMask | null;
  /** The last non-empty selection, for Select ▸ Reselect. */
  lastSelection: SelectionMask | null;
  /**
   * The layer whose MASK the paint tools should write into, rather than its
   * pixels. Editor state — which of a layer's two surfaces is armed is not part
   * of the document.
   */
  maskTargetId: string | null;
  /**
   * A generation the Tools menu asked the timeline to open.
   *
   * The dialogs and their result-landing logic live in `video-timeline`, which
   * the menu can't reach — so the menu names what it wants and the timeline
   * opens its own dialog, then clears this. Same request/consume shape as
   * `renamingId`.
   */
  generateRequest: 'video' | 'music' | 'voiceover' | 'record-voiceover' | null;
  assistantSuggestions: Record<string, DesignerAssistantSuggestionEntry>;
}

export interface DesignerActions {
  setDoc: (doc: DesignerDoc) => boolean;
  /** Trusted server/remote replacement, not a local edit. Caller owns history semantics. */
  replaceDocTrusted: (doc: DesignerDoc) => void;
  adoptPersistedDoc: (sentDoc: DesignerDoc, persistedDoc: DesignerDoc) => boolean;
  setCharacterReferences: (references: DesignerDoc['characterReferences']) => void;
  setBrandProfileId: (brandProfileId: string | null) => void;
  setDesignName: (name: string) => void;
  renameDesign: (name: string) => void;
  setDesignFolder: (folder: { id: string; name: string } | null) => void;
  setDesignId: (id: string | null) => void;
  setTemplateId: (id: string | null) => void;
  addElement: (element: DesignerElement, beforeId?: string, options?: ElementMutationOptions) => ElementMutationResult;
  // Returns whether the write landed; an unknown, locked, or frozen target is refused.
  updateElement: (id: string, updates: Partial<DesignerElement>) => boolean;
  updateElements: (ids: string[], updates: Partial<DesignerElement>) => void;
  // Same as updateElements but does NOT commit history — for continuous controls
  // (slider/drag), which push a single history entry on release instead.
  // `target` writes to that exact output/page instead of the active one. Late
  // async metadata uses it to land where an element was inserted even after
  // the user switched formats, and skips linked propagation unless
  // `propagateLinked` is set for a page-1 pixel commit.
  updateElementsSilent: (
    ids: string[],
    updates: Partial<DesignerElement>,
    target?: { outputIndex: number; pageIndex: number; propagateLinked?: boolean }
  ) => boolean;
  previewElements: (patches: Record<string, Partial<DesignerElement>>) => void;
  clearElementPreview: () => void;
  /**
   * Gesture-scoped writes patch only the CURRENT output, without linked-edit
   * propagation or history. Each animation frame commits all moved nodes in one
   * store update; the final gesture commit applies linked edits and one Undo.
   */
  updateElementEphemeral: (id: string, updates: Partial<DesignerElement>) => boolean;
  updateElementsEphemeral: (
    patches: { id: string; updates: Partial<DesignerElement> }[]
  ) => boolean;
  commitElementGesture: (
    patches: { id: string; updates: Partial<DesignerElement> }[],
    label?: string
  ) => void;
  /** Atomically replace the active page through the freeze guard and commit one history entry. */
  commitActivePage: (children: DesignerElement[], selectedIds: string[], label: string) => boolean;
  /**
   * Atomically replace a video output through the freeze guard and commit one history entry.
   * `selection` names a clip in the committed output to make the primary/only selection —
   * actions that replace clips (Freeze Frame) must not leave `selectedClip` on a removed id.
   */
  commitVideoOutput: (
    outputIndex: number,
    output: VideoOutput,
    label: string,
    selection?: { trackId: string; clipId: string }
  ) => boolean;
  removeElement: (id: string, options?: ElementMutationOptions) => ElementMutationResult;
  removeElements: (ids: string[], options?: ElementMutationOptions) => ElementMutationResult;
  restoreMissingElements: (outputIndex: number) => number;
  /**
   * Atomically swap target elements for replacements and commit one history
   * entry (replace-in-place actions). Pass `scope: 'current'` for actions that
   * must stay local to the active format; the default mirrors `addElement`'s
   * page-1 linked-output seeding.
   */
  replaceElements: (
    targetIds: string[],
    replacements: DesignerElement[],
    label?: string,
    options?: ElementMutationOptions
  ) => void;
  applyMagicGrab: (id: string, background: DesignerElement, subject: DesignerElement) => boolean;
  applyMagicGrabClip: (
    target: { outputIndex: number; trackId: string; clipId: string },
    background: VideoClip,
    subject: VideoClip
  ) => boolean;
  duplicateElement: (id: string) => void;
  duplicateElements: (ids: string[]) => void;
  setSelectedIds: (ids: string[]) => void;
  setAssistantSuggestions: (key: string, entry: DesignerAssistantSuggestionEntry) => void;
  requestRename: (id: string | null) => void;
  // `commit: false` writes without a history entry — continuous controls
  // (texture sliders) write silently per tick and pushHistory once on release,
  // the same discipline `updateElementsSilent` gives element sliders.
  /** Returns false when a frozen output rejected the write. */
  setOutputBackground: (bg: DesignerBackground, commit?: boolean) => boolean;
  /**
   * Write a background to one specific output even if the user has switched
   * formats since the action started. Returns false when that output is
   * missing or frozen.
   */
  setOutputBackgroundAt: (outputIndex: number, bg: DesignerBackground, commit?: boolean) => boolean;
  copySelection: () => void; cutSelection: () => void; paste: (at?: { x: number; y: number }) => void;
  groupSelection: (ids?: string[]) => void; ungroupSelection: (ids?: string[]) => void;
  /** Turn the selection into a reusable symbol, replacing it with an instance. */
  createSymbol: (name?: string) => void;
  /** Place another instance of an existing symbol. */
  placeSymbol: (symbolId: string) => void;
  /** Push edits back into the definition, updating every instance at once. */
  updateSymbolDefinition: (symbolId: string, children: DesignerElement[]) => void;
  reorder: (ids: string[], dir: 'front' | 'back' | 'forward' | 'backward') => void;
  /** Drag-to-reorder / reparent. `reorder` can only nudge front/back. */
  moveLayersTo: (ids: string[], targetIndex: number, parentId?: string) => void;
  /** Insert a new layer of any kind above the current selection. */
  addLayer: (kind: 'group' | 'fill' | 'adjustment', init?: Partial<DesignerElement>) => void;
  /** Toggle Photoshop's clipping-mask flag on the selection. */
  toggleClipped: (ids: string[]) => void;
  setLayerBlend: (ids: string[], blendMode: DesignerBlendMode) => void;
  /** Collapse/expand a group in the layers panel. */
  toggleGroupCollapsed: (id: string) => void;
  // outputs (replaces multi-page)
  setCurrentOutput: (index: number) => void;
  addOutput: (
    preset: { formatId: string; name: string; width: number; height: number },
    opts?: { linkContent?: boolean; sourceIndex?: number }
  ) => boolean;
  addOutputFromGroup: (groupId: string) => boolean;
  duplicateOutput: (index: number, opts?: { linkContent?: boolean }) => boolean;
  removeOutput: (index: number) => void;
  resizeOutput: (index: number, width: number, height: number, formatId?: string, name?: string) => void;
  renameOutput: (index: number, name: string) => void;
  setOutputFrozen: (index: number, frozen: boolean) => void;
  // pages within an image output (doc v8). pageNumber is 0-based; 0 = page 1.
  setCurrentPage: (pageNumber: number) => void;
  /** Append a blank page, or insert it after a slide. No-op at the page cap. */
  addPage: (name?: string, afterPageNumber?: number) => void;
  /** Deep-clone page `pageNumber` of the current output (fresh ids/originIds). */
  duplicatePage: (pageNumber: number) => void;
  /** Carousel may remove page 1 and promote the next slide into the base slot. */
  removePage: (pageNumber: number, allowFirst?: boolean) => void;
  renamePage: (pageNumber: number, name: string) => void;
  /** Move a page within the current output's full page range [0..pageCount). */
  reorderPage: (from: number, to: number) => void;
  // linked-by-default
  setEditFormatOnly: (v: boolean) => void;
  setBrandEnforcement: (v: boolean) => void;
  setBrandAdminOverride: (v: boolean) => void;
  unlinkElement: (id: string) => void;
  relinkElement: (id: string, originId: string) => void;
  setZoom: (zoom: number) => void;
  setViewport: (x: number, y: number) => void;
  setSnapEnabled: (v: boolean) => void;
  setTimelineSnap: (v: boolean) => void;
  setTimelineHeight: (px: number) => void;
  setTimelineDensity: (density: DesignerState['timelineDensity']) => void;
  setCollapsedTimelineTrackIds: (trackIds: string[]) => void;
  setTimelineCollapsed: (collapsed: boolean) => void;
  setShowGrid: (v: boolean) => void;
  setGridSize: (n: number) => void;
  setSnapToGrid: (v: boolean) => void;
  /** Add a ruler guide to the active output. Editor state, never exported. */
  addGuide: (axis: 'x' | 'y', position: number) => void;
  /** Move guide `index` on `axis`; pass null to delete it. */
  moveGuide: (axis: 'x' | 'y', index: number, position: number | null) => void;
  clearGuides: () => void;
  requestFit: () => void;
  /** Select a tool; also remembers it as its group's last-used option. */
  setActiveTool: (toolId: string) => void;
  setToolOption: (toolId: string, key: string, value: unknown) => void;
  /** Replace the pixel selection. Remembers the outgoing one for Reselect. */
  setSelection: (mask: SelectionMask | null) => void;
  requestGenerate: (kind: 'video' | 'music' | 'voiceover' | 'record-voiceover' | null) => void;
  /** Arm a layer's mask as the paint target (null = paint the pixels). */
  setMaskTarget: (id: string | null) => void;
  beginGesture: () => void;
  endGesture: () => void;
  undo: () => void; redo: () => void; pushHistory: (label?: string) => void;
  /** Jump straight to a history entry, as Photoshop's History panel does. */
  jumpToHistory: (index: number) => void;
  markSaved: (updatedAt?: string) => void; setDesignUpdatedAt: (updatedAt: string | null) => void;
  setSaving: (saving: boolean) => void; setSaveFailed: (failed: boolean) => void;
  setSaveRetryPaused: (paused: boolean) => void;
  reset: (width?: number, height?: number) => void;
  loadDesign: (
    doc: any,
    id: string | null,
    name: string,
    templateId?: string | null,
    batch?: { id: string; name: string } | null,
    metadata?: { folder?: { id: string; name: string } | null; updatedAt?: string; isUserNamed?: boolean },
  ) => void;
  // video mode
  addTrack: (outputIndex: number, type: VideoTrack['type']) => void;
  removeTrack: (outputIndex: number, trackId: string) => void;
  addClip: (outputIndex: number, trackId: string, clip: VideoClip) => void;
  removeClip: (outputIndex: number, trackId: string, clipId: string) => void;
  /**
   * The timeline's cross-track drop: move clips onto other tracks — or onto a
   * freshly appended track (`opts.newTrackType`, referenced by `toTrackId:
   * null`) — as ONE history entry. Timings arrive already collision-resolved
   * (clip-geometry `resolveClipPlacement`/`planTrackDrop`). Returns false —
   * nothing moved, no history — when any move is illegal: unknown clip,
   * type-mismatched or locked target, out-of-bounds timing, or the new track
   * would exceed MAX_TRACKS. Selection refs follow the moved clips.
   */
  moveClips: (
    outputIndex: number,
    moves: { trackId: string; clipId: string; toTrackId: string | null; startMs: number; endMs: number }[],
    opts?: { newTrackType?: VideoTrack['type'] }
  ) => boolean;
  arrangeVideoClips: (
    outputIndex: number,
    refs: { trackId: string; clipId: string }[],
    direction: ClipArrangementDirection
  ) => ClipArrangementFailure | 'ok';
  updateClip: (outputIndex: number, trackId: string, clipId: string, updates: Partial<VideoClip>) => void;
  // Same as updateClip but does NOT commit history — for continuous controls
  // (slider/drag), which push a single history entry on release instead, the
  // same discipline `updateElementsSilent` gives element sliders.
  // Returns whether the write landed.
  updateClipSilent: (outputIndex: number, trackId: string, clipId: string, updates: Partial<VideoClip>) => boolean;
  /**
   * The shared lock check: whether a clip accepts writes right now (video
   * document, unfrozen output, unlocked track, clip exists). Surfaces use it
   * to refuse a gesture before it starts and to skip the history commit that
   * would otherwise leave an empty undo entry.
   */
  canWriteClip: (outputIndex: number, trackId: string, clipId: string) => boolean;
  setVideoDuration: (outputIndex: number, durationMs: number) => void;
  splitClip: (outputIndex: number, trackId: string, clipId: string, atMs: number) => void;
  setMode: (mode: 'image' | 'video') => void;
  setPlayhead: (ms: number) => void;
  startMotionPathRecording: (outputIndex: number, trackId: string, clipId: string) => boolean;
  cancelMotionPathRecording: () => void;
  finishMotionPathRecording: () => void;
  setMotionPathPointIndex: (index: number | null) => void;
  setIsPlaying: (playing: boolean) => void;
  setSelectedClip: (clip: { outputIndex: number; trackId: string; clipId: string } | null) => void;
  /**
   * Replace the multi-selection. Keeps the primary (`selectedClip`) a member:
   * a primary outside the new set is moved to its first entry (or null).
   */
  setSelectedClips: (
    clips: { trackId: string; clipId: string }[],
    primary?: { trackId: string; clipId: string }
  ) => void;
  /** Shift-click: add/remove one clip or its group, making an added clip the primary. */
  toggleClipSelection: (trackId: string, clipId: string) => void;
  setTrackGain: (outputIndex: number, trackId: string, gain: number, commit?: boolean) => void;
  setTrackAutoDuck: (outputIndex: number, trackId: string, autoDuck: boolean) => void;
  /** Rename a track (empty/whitespace clears the custom name back to the type label). */
  renameTrack: (outputIndex: number, trackId: string, name: string) => void;
  /** Muted audio tracks contribute nothing to preview or export. */
  setTrackMuted: (outputIndex: number, trackId: string, muted: boolean) => void;
  /** Locked tracks refuse clip edits (drag/trim/split/delete skip their clips). */
  setTrackLocked: (outputIndex: number, trackId: string, locked: boolean) => void;
  /** Hidden tracks are excluded from the preview AND the export renderers. */
  setTrackHidden: (outputIndex: number, trackId: string, hidden: boolean) => void;
  /** Add a marker at `tMs` on the output's ruler. Returns the new marker id. */
  addMarker: (outputIndex: number, tMs: number, name?: string) => string | null;
  /** Rename a marker (empty/whitespace clears the custom name). */
  renameMarker: (outputIndex: number, markerId: string, name: string) => void;
  removeMarker: (outputIndex: number, markerId: string) => void;
  /**
   * Copy a clip onto the same track right after the source clip (extending the
   * output duration when it would overflow, like an insert). Returns the new
   * clip id, or null when there is no room even after extension.
   */
  duplicateClip: (outputIndex: number, trackId: string, clipId: string) => string | null;
  /**
   * Remove the clip and pull every later clip on the SAME track left by the
   * removed clip's effective duration (freeze extension included), clamped at
   * t=0. One history entry; other tracks are untouched.
   */
  rippleDeleteClip: (outputIndex: number, trackId: string, clipId: string) => void;
  /**
   * Multi-clip variants of removeClip/rippleDeleteClip — the timeline's Delete
   * and Shift+Delete act on the whole multi-selection as ONE history step.
   * Refs that don't resolve to a clip are ignored.
   */
  removeClips: (outputIndex: number, refs: { trackId: string; clipId: string }[]) => void;
  rippleDeleteClips: (outputIndex: number, refs: { trackId: string; clipId: string }[]) => void;
  /** Deep-clone the multi-selection (primary when it stands alone) into the clip clipboard. */
  copySelectedClips: () => void;
  /**
   * Paste the clip clipboard with the group's earliest clip landing at `atMs`
   * (the playhead), onto the original tracks — falling back to the first track
   * of the same type, created when none exists. Fresh ids, the output duration
   * extends like duplicateClip (MAX_VIDEO_DURATION_MS ceiling; clips that still
   * overflow are skipped). One history entry; the pasted clips become the selection.
   */
  pasteClips: (atMs: number) => void;
  copyClipKeyframes: (outputIndex: number, trackId: string, clipId: string) => void;
  pasteClipKeyframes: (atMs?: number) => void;
  /** Capture a deep-cloned, org-bound animation snapshot without editing history. */
  copyAnimation: (
    outputIndex: number,
    trackId: string,
    clipId: string,
    orgId?: string
  ) => AnimationCopyResult;
  /** Preflight and apply one atomic, format-local animation patch to every eligible target. */
  pasteAnimation: (
    outputIndex: number,
    refs: { trackId: string; clipId: string }[],
    orgId?: string
  ) => AnimationPasteResult;
}

export type DesignerStore = DesignerState & DesignerActions;

const createEmptyDoc = (width = 1080, height = 1080, attribution?: DesignerAttribution, mode: 'image' | 'video' = 'image'): DesignerDoc => {
  const m = matchPreset(width, height);
  if (mode === 'video') {
    const trackId = genId();
    const preset = CHANNEL_PRESETS.find((p) => p.id === m.formatId);
    return {
      version: DESIGNER_DOC_VERSION,
      mode: 'video',
      outputs: [{
        id: genId(),
        formatId: m.formatId,
        name: m.name,
        width,
        height,
        fps: preset?.fps ?? 30,
        // The preset's maxDurationMs is a hard cap, not a default — new
        // timelines start at 10 s, lowered only when the cap is tighter.
        durationMs: Math.min(preset?.maxDurationMs ?? 10000, 10000),
        tracks: [{ id: trackId, type: 'video', clips: [] }],
      }],
      attribution,
    };
  }
  return {
    version: DESIGNER_DOC_VERSION,
    mode: 'image',
    outputs: [{ id: genId(), formatId: m.formatId, name: m.name, width, height, background: '#ffffff', contentLinkGroup: genId(), children: [] }],
    attribution,
  };
};

const sharedUpdates = (updates: Partial<DesignerElement>): Partial<DesignerElement> => {
  const out: any = {};
  for (const k of Object.keys(updates)) if (!GEOMETRY_KEYS.has(k)) out[k] = (updates as any)[k];
  return out;
};

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const uniqueOutputName = (
  outputs: DesignerDoc['outputs'],
  requestedName: string | undefined,
  excludeIndex = -1
) => {
  const base = (requestedName ?? '').trim().slice(0, 200);
  if (!base) return '';
  const taken = new Set(
    outputs.filter((_, index) => index !== excludeIndex).map((output) => output.name)
  );
  if (!taken.has(base)) return base;
  for (let suffix = 2; ; suffix++) {
    const tail = ` ${suffix}`;
    const candidate = `${base.slice(0, 200 - tail.length)}${tail}`;
    if (!taken.has(candidate)) return candidate;
  }
};

/**
 * Keep only the clip selection that still exists in `doc.outputs[outputIndex]`.
 * The primary survives while its clip does; otherwise the last surviving ref is
 * promoted, the same rule `removeClips` uses.
 */
const reconcileClipSelection = (
  doc: DesignerDoc,
  outputIndex: number,
  selectedClip: DesignerState['selectedClip'],
  selectedClips: DesignerState['selectedClips'],
): Pick<DesignerState, 'selectedClip' | 'selectedClips'> => {
  const vo = doc.outputs[outputIndex] as VideoOutput | undefined;
  const exists = (ref: { trackId: string; clipId: string }) =>
    !!vo?.tracks?.some((t) => t.id === ref.trackId && t.clips.some((c) => c.id === ref.clipId));
  const kept = selectedClips.filter(exists);
  const primary = selectedClip?.outputIndex === outputIndex && exists(selectedClip)
    ? selectedClip
    : kept.length
      ? { outputIndex, ...kept[kept.length - 1] }
      : null;
  return { selectedClip: primary, selectedClips: kept };
};

export const createDesignerStore = (
  width?: number,
  height?: number,
  attribution?: DesignerAttribution,
  fetch?: FetchLike,
) =>
  create<DesignerStore>((set, get) => {
    const rawSet = set;
    const mutate = (
      partial: Partial<DesignerStore> | ((state: DesignerStore) => Partial<DesignerStore>)
    ): boolean => {
      let accepted = true;
      const updater = (state: DesignerStore) => {
        const update = typeof partial === 'function' ? partial(state) : partial;
        const nextDoc = update && typeof update === 'object' ? update.doc : undefined;
        if (nextDoc && hasFrozenOutputMutation(state.doc, nextDoc)) {
          accepted = false;
          return {};
        }
        return update;
      };
      rawSet(updater);
      return accepted;
    };
    let mutationNoticeId = 0;
    const mutationNotice = (
      kind: ElementMutationNotice['kind'],
      result: ElementMutationResult,
      options?: ElementMutationOptions
    ): Partial<DesignerStore> => options?.notify === false ? {} : {
      elementMutationNotice: { id: ++mutationNoticeId, kind, ...result },
    };

    const initialDoc = createEmptyDoc(width, height, attribution);
    const active = () => get().doc.outputs[get().currentOutput] as DesignerOutput | VideoOutput;
    const activeImage = () => get().doc.outputs[get().currentOutput] as DesignerOutput;
    const isVideoMode = () => get().doc.mode === 'video';
    /** Children of the ACTIVE PAGE — page-aware read counterpart of withActiveChildren. */
    const activePageChildren = () =>
      pageChildren(activeImage(), get().currentPage);
    const withActiveChildren = (children: DesignerElement[]) => {
      const { doc, currentOutput, currentPage } = get();
      const outs = [...doc.outputs];
      const out = outs[currentOutput] as DesignerOutput;
      outs[currentOutput] = withPageChildren(out, currentPage, children);
      return outs;
    };
    /**
     * Clamp a page index against an output of an arbitrary doc (undo/redo and
     * output removal both restore docs whose page counts may have shrunk).
     */
    const clampPage = (doc: DesignerDoc, outputIndex: number, page: number) => {
      const out = doc.outputs[outputIndex] as DesignerOutput | undefined;
      const max = out && 'children' in out ? pageCount(out) - 1 : 0;
      return Math.max(0, Math.min(page, max));
    };
    /**
     * Async focal-point attach for a freshly inserted image. `outputIndex` and
     * `pageIndex` are recorded AT INSERT TIME — detection resolves later, and
     * the user may have switched formats or pages by then; the write must
     * still land where the element was inserted. `copyIds` (page-1 inserts
     * only) propagates the focal point to the linked copies seeded on the
     * other outputs.
     */
    const attachFocalPoint = (
      id: string,
      src: string,
      outputIndex: number,
      pageIndex: number,
      copyIds?: Map<number, string>
    ) => {
      detectFocalPoint(src, fetch).then((fp) => {
        const state = get();
        const source = state.doc.outputs[outputIndex] as DesignerOutput | undefined;
        if (!source || !('children' in source)) return;
        // Stale guard: the element must still be on its page with the same src.
        const sourceEl = pageChildren(source, pageIndex).find((c) => c.id === id);
        if (!sourceEl || sourceEl.src !== src) return;
        if (pageIndex > 0 || !copyIds) {
          // Page-2+ inserts exist on their page only — no linked copies.
          const children = pageChildren(source, pageIndex);
          if (isEffectivelyLocked(children, sourceEl)) return;
          const outs = [...state.doc.outputs];
          outs[outputIndex] = withPageChildren(
            source,
            pageIndex,
            children.map((c) =>
              c.id === id ? { ...c, focalPoint: fp } : c
            )
          );
          mutate({ doc: { ...state.doc, outputs: outs }, isDirty: true });
          return;
        }
        let changed = false;
        const nextOutputs = state.doc.outputs.map((out, i) => {
          const target = out as DesignerOutput;
          const targetId = i === outputIndex ? id : copyIds.get(i);
          if (!targetId) return out;
          const children = target.children ?? [];
          const targetEl = children.find((c) => c.id === targetId);
          if (!targetEl || isEffectivelyLocked(children, targetEl)) return out;
          changed = true;
          return {
            ...out,
            children: children.map((c) =>
              c.id === targetId ? { ...c, focalPoint: fp } : c
            ),
          };
        });
        if (!changed) return;
        mutate({ doc: { ...state.doc, outputs: nextOutputs }, isDirty: true });
      }).catch(() => {
        // Non-fatal: center fallback is already in place.
      });
    };
    return {
      doc: initialDoc,
      selectedIds: [],
      renamingId: null,
      currentOutput: 0,
      currentPage: 0,
      zoom: 1, viewportX: 0, viewportY: 0,
      history: [initialDoc], historyIndex: 0, historyLabels: ['open'],
      savedHistoryIndex: 0,
      designId: null, designSession: 0, designTemplateId: null, templateId: null,
      batchId: null, batchName: null,
      designName: defaultDesignName(initialDoc.outputs[0]?.name || ''),
      designFolder: null,
      isUserNamed: false,
      isDirty: false, isSaving: false, lastSaved: null, designUpdatedAt: null,
      previewRevision: 0,
      isPreviewing: false,
      previewPatches: null,
      previewOutput: null,
      previewPage: null,
      saveFailed: false, saveRetryPaused: false,
      editFormatOnly: false,
      brandEnforcement: false,
      brandAdminOverride: false,
      playheadMs: 0,
      isPlaying: false,
      gestureDepth: 0,
      selectedClip: null,
      motionPathRecording: null,
      motionPathPointIndex: null,
      selectedClips: [],
      clipClipboard: [],
      keyframeClipboard: null,
      animationClipboard: null,
      linkedUpdateFlash: {},
      elementMutationNotice: null,
      snapEnabled: true,
      timelineSnap: true,
      timelineHeight: 240,
      timelineDensity: 'comfortable',
      collapsedTimelineTrackIds: [],
      timelineCollapsed: false,
      showGrid: false,
      gridSize: 50,
      snapToGrid: false,
      fitNonce: 0,
      activeTool: DEFAULT_TOOL_ID,
      lastToolPerGroup: {},
      toolOptions: {},
      selection: null,
      lastSelection: null,
      generateRequest: null,
      maskTargetId: null,
      clipboard: [],
      clipboardSource: null,
      assistantSuggestions: {},
      setDoc: (doc) => {
        get().clearElementPreview();
        return mutate({ doc: migrateDoc(doc), isDirty: true });
      },
      replaceDocTrusted: (doc) => {
        const nextDoc = migrateDoc(doc);
        const { currentOutput, selectedClip, selectedClips } = get();
        rawSet({
          doc: nextDoc,
          isDirty: true,
          ...reconcileClipSelection(nextDoc, currentOutput, selectedClip, selectedClips),
        });
        reconcileBuffersWithDoc(nextDoc);
      },
      adoptPersistedDoc: (sentDoc, persistedDoc) => {
        const state = get();
        if (state.doc !== sentDoc || !persistedDoc || typeof persistedDoc !== 'object') return false;
        const nextDoc = migrateDoc(persistedDoc);
        if (state.history[state.historyIndex] === sentDoc) {
          state.history[state.historyIndex] = nextDoc;
          rawSet({ doc: nextDoc, history: state.history });
        } else {
          rawSet({ doc: nextDoc });
        }
        reconcileBuffersWithDoc(nextDoc);
        return true;
      },
      setCharacterReferences: (references) => {
        const { doc } = get();
        if (doc.mode !== 'video') return;
        const nextReferences = references?.length
          ? references.slice(0, 3).map((reference) => ({
              fileId: reference.fileId,
              src: reference.src,
              ...(reference.name?.trim() ? { name: reference.name.trim().slice(0, 200) } : {}),
            }))
          : undefined;
        if (JSON.stringify(doc.characterReferences ?? []) === JSON.stringify(nextReferences ?? [])) return;
        const nextDoc = { ...doc };
        if (nextReferences) nextDoc.characterReferences = nextReferences;
        else delete nextDoc.characterReferences;
        mutate({ doc: nextDoc, isDirty: true });
        get().pushHistory('edit_character_references');
      },
      setDesignName: (name) => mutate({ designName: name, isDirty: true }),
      renameDesign: (name) => mutate({ designName: name, isUserNamed: true, isDirty: true }),
      setDesignFolder: (folder) => mutate({ designFolder: folder }),
      setDesignId: (id) => mutate({ designId: id }),
      setTemplateId: (id) => mutate({ templateId: id }),

      addElement: (element, beforeId, options) => {
        const result: ElementMutationResult = { affectedOutputs: [], skippedFrozenOutputs: [] };
        if (isVideoMode() || isOutputFrozen(activeImage())) return result;
        get().clearElementPreview();
        const { doc, currentOutput, currentPage, editFormatOnly } = get();
        const originId = element.originId || genId();
        const sourceOutput = doc.outputs[currentOutput] as DesignerOutput;
        const sourceChildren = pageChildren(sourceOutput, currentPage);
        const baseEl = { ...element, id: element.id || genId(), originId };
        const beforeOriginId = beforeId
          ? sourceChildren.find((c) => c.id === beforeId)?.originId
          : undefined;
        const insert = (children: DesignerElement[], el: DesignerElement) => {
          if (!beforeId) return [...children, el];
          const idx = children.findIndex(
            (c) => c.id === beforeId || (beforeOriginId && c.originId === beforeOriginId)
          );
          if (idx === -1) return [...children, el];
          const next = [...children];
          next.splice(idx, 0, el);
          return next;
        };
        // Cross-format seeding is a PAGE-1 behavior: an element added on a
        // later page or with format-local editing exists on the active
        // output/page only. Seeded siblings follow content-link groups below.
        if (currentPage > 0 || options?.scope === 'current' ||
            (options?.scope !== 'all' && editFormatOnly)) {
          result.affectedOutputs = [currentOutput];
          const accepted = mutate({
            doc: {
              ...doc,
              outputs: withActiveChildren(insert(sourceChildren, baseEl)),
            },
            isDirty: true,
            selectedIds: [baseEl.id],
            ...mutationNotice('add', result, options),
          });
          if (accepted) {
            get().pushHistory(elementCreationHistoryLabel(baseEl.type));
            if (baseEl.type === 'image' && baseEl.src) {
              attachFocalPoint(baseEl.id, baseEl.src, currentOutput, currentPage);
            }
          }
          return result;
        }
        const copyIds = new Map<number, string>();
        const outs = doc.outputs.map((out, i) => {
          if (i === currentOutput) {
            result.affectedOutputs.push(i);
            return { ...out, children: insert((out as DesignerOutput).children, baseEl) };
          }
          const target = out as DesignerOutput;
          if (!outputsLinkedForInsertion(sourceOutput, target)) return out;
          if (isOutputFrozen(out)) {
            result.skippedFrozenOutputs.push(i);
            return out;
          }
          const copy = seedCopy(baseEl, sourceOutput, target, originId);
          copyIds.set(i, copy.id);
          result.affectedOutputs.push(i);
          return { ...out, children: insert(target.children, copy) };
        });
        const accepted = mutate({
          doc: { ...doc, outputs: outs }, isDirty: true, selectedIds: [baseEl.id],
          ...mutationNotice('add', result, options),
        });
        if (accepted) {
          get().pushHistory(elementCreationHistoryLabel(baseEl.type));
          if (baseEl.type === 'image' && baseEl.src) {
            attachFocalPoint(baseEl.id, baseEl.src, currentOutput, 0, copyIds);
          }
        }
        return result;
      },

      updateElement: (id, updates) => {
        if (isVideoMode() || isOutputFrozen(activeImage())) return false;
        // A locked layer — or one whose parent group is locked — must not take
        // an arbitrary content/geometry write. The Layers panel still needs to
        // toggle the lock itself (and visibility, which is not an edit), so
        // those two keys are the only writes a locked layer accepts.
        const source = activePageChildren();
        const target = source.find((el) => el.id === id);
        // A missing target is a refused write, like an unknown clip in
        // updateClipSilent: async commits that finish after a peer deletes the
        // layer must not treat the no-op as landed and push peer deletion
        // into local history.
        if (!target) return false;
        if (isEffectivelyLocked(source, target)) {
          const allowed = Object.keys(updates).every(
            (key) => key === 'locked' || key === 'hidden'
          );
          if (!allowed) return false;
        }
        get().clearElementPreview();
        const { doc, currentOutput, currentPage, editFormatOnly, linkedUpdateFlash } = get();
        if (currentPage > 0) {
          // Per-page edits stay local — linked propagation is page-1-only.
          return mutate({
            doc: {
              ...doc,
              outputs: withActiveChildren(
                activePageChildren().map((el) => (el.id === id ? applyElementPatch(el, updates) : el))
              ),
            },
            isDirty: true,
          });
        }
        const { outputs, affected } = applyLinked(doc, currentOutput, new Set([id]), updates, editFormatOnly);
        const now = Date.now();
        const nextFlash: Record<number, number> = { ...linkedUpdateFlash };
        affected.forEach((i) => (nextFlash[i] = now));
        return mutate({ doc: { ...doc, outputs }, isDirty: true, linkedUpdateFlash: nextFlash });
      },

      updateElements: (ids, updates) => {
        if (isVideoMode() || isOutputFrozen(activeImage())) return;
        get().clearElementPreview();
        const { doc, currentOutput, currentPage, editFormatOnly, linkedUpdateFlash } = get();
        if (currentPage > 0) {
          const idSet = new Set(ids);
          mutate({
            doc: {
              ...doc,
              outputs: withActiveChildren(
                activePageChildren().map((el) => (idSet.has(el.id) ? applyElementPatch(el, updates) : el))
              ),
            },
            isDirty: true,
          });
          get().pushHistory(elementPatchHistoryLabel(updates));
          return;
        }
        const { outputs, affected } = applyLinked(doc, currentOutput, new Set(ids), updates, editFormatOnly);
        const now = Date.now();
        const nextFlash: Record<number, number> = { ...linkedUpdateFlash };
        affected.forEach((i) => (nextFlash[i] = now));
        mutate({ doc: { ...doc, outputs }, isDirty: true, linkedUpdateFlash: nextFlash });
        get().pushHistory(elementPatchHistoryLabel(updates));
      },

      updateElementsSilent: (ids, updates, target) => {
        if (isVideoMode()) return false;
        const state = get();
        const mediaUpdates = updates.src !== undefined && updates.qr === undefined
          ? { ...updates, qr: undefined }
          : updates;
        if (target) {
          const out = state.doc.outputs[target.outputIndex] as DesignerOutput | undefined;
          if (!out || !('children' in out) || isOutputFrozen(out)) return false;
          const children = pageChildren(out, target.pageIndex);
          // Late async metadata must not write through a locked layer or a
          // layer whose parent group is locked, matching ordinary edits.
          const lockedIds = effectivelyLockedIds(children);
          const idSet = new Set(ids.filter((id) => !lockedIds.has(id)));
          if (!idSet.size) return false;
          if (target.propagateLinked && target.pageIndex === 0) {
            const presentIds = new Set(
              children.filter((el) => idSet.has(el.id)).map((el) => el.id)
            );
            if (!presentIds.size) return false;
            state.clearElementPreview();
            const { outputs, affected } = applyLinked(
              state.doc,
              target.outputIndex,
              presentIds,
              mediaUpdates,
              state.editFormatOnly
            );
            const now = Date.now();
            const linkedUpdateFlash = { ...state.linkedUpdateFlash };
            affected.forEach((index) => (linkedUpdateFlash[index] = now));
            return mutate({
              doc: { ...state.doc, outputs },
              isDirty: true,
              linkedUpdateFlash,
            });
          }
          let changed = false;
          const nextChildren = children.map((el) => {
            if (!idSet.has(el.id)) return el;
            changed = true;
            return applyElementPatch(el, mediaUpdates);
          });
          if (!changed) return false;
          state.clearElementPreview();
          return mutate({
            doc: {
              ...state.doc,
              outputs: state.doc.outputs.map((o, i) =>
                i === target.outputIndex
                  ? withPageChildren(out, target.pageIndex, nextChildren)
                  : o
              ),
            },
            isDirty: true,
          });
        }
        if (isOutputFrozen(activeImage())) return false;
        get().clearElementPreview();
        const { doc, currentOutput, currentPage, editFormatOnly, linkedUpdateFlash } = get();
        if (currentPage > 0) {
          const idSet = new Set(ids);
          return mutate({
            doc: {
              ...doc,
              outputs: withActiveChildren(
                activePageChildren().map((el) => (idSet.has(el.id) ? applyElementPatch(el, mediaUpdates) : el))
              ),
            },
            isDirty: true,
          });
        }
        const { outputs, affected } = applyLinked(doc, currentOutput, new Set(ids), mediaUpdates, editFormatOnly);
        const now = Date.now();
        const nextFlash: Record<number, number> = { ...linkedUpdateFlash };
        affected.forEach((i) => (nextFlash[i] = now));
        return mutate({ doc: { ...doc, outputs }, isDirty: true, linkedUpdateFlash: nextFlash });
      },

      previewElements: (patches) => {
        if (isVideoMode()) return;
        const state = get();
        const out = state.doc.outputs[state.currentOutput] as DesignerOutput | undefined;
        if (!out || !('children' in out)) return;
        const ids = new Set(pageChildren(out, state.currentPage).map((element) => element.id));
        const scoped = Object.fromEntries(
          Object.entries(patches).filter(([id]) => ids.has(id))
        );
        if (!Object.keys(scoped).length) {
          get().clearElementPreview();
          return;
        }
        set({
          previewPatches: scoped,
          previewOutput: state.currentOutput,
          previewPage: state.currentPage,
          isPreviewing: true,
          previewRevision: state.previewRevision + 1,
        });
      },

      clearElementPreview: () => {
        const state = get();
        if (!state.isPreviewing && !state.previewPatches) return;
        set({
          previewPatches: null,
          previewOutput: null,
          previewPage: null,
          isPreviewing: false,
          previewRevision: state.previewRevision + 1,
        });
      },

      updateElementEphemeral: (id, updates) => {
        return get().updateElementsEphemeral([{ id, updates }]);
      },

      updateElementsEphemeral: (patches) => {
        if (isVideoMode() || !patches.length || isOutputFrozen(activeImage())) return false;
        get().clearElementPreview();
        const { doc, currentOutput, currentPage } = get();
        const out = doc.outputs[currentOutput] as DesignerOutput | undefined;
        if (!out || !('children' in out)) return false;
        const source = pageChildren(out, currentPage);
        // Inherited locks apply to gesture frames too. Blocking only the final
        // commit would still let a locked member move and mark the doc dirty
        // while the drag is in flight.
        const lockedIds = effectivelyLockedIds(source);
        const byId = new Map(
          patches
            .filter(({ id }) => !lockedIds.has(id))
            .map(({ id, updates }) => [id, updates])
        );
        if (!byId.size) return false;
        let changed = false;
        const children = source.map((el) => {
          const updates = byId.get(el.id);
          if (!updates) return el;
          changed = true;
          return applyElementPatch(el, updates);
        });
        if (!changed) return false;
        const outs = [...doc.outputs];
        outs[currentOutput] = withPageChildren(out, currentPage, children);
        return mutate({ doc: { ...doc, outputs: outs }, isDirty: true });
      },

      commitActivePage: (children, selectedIds, label) => {
        if (isVideoMode() || isOutputFrozen(activeImage())) return false;
        const accepted = mutate({
          doc: { ...get().doc, outputs: withActiveChildren(children) },
          selectedIds,
          isDirty: true,
        });
        if (!accepted) return false;
        get().pushHistory(label);
        return true;
      },

      commitVideoOutput: (outputIndex, output, label, selection) => {
        const { doc } = get();
        if (doc.mode !== 'video' || isOutputFrozen(doc.outputs[outputIndex])) return false;
        const outputs = [...doc.outputs];
        outputs[outputIndex] = output;
        const accepted = mutate({
          doc: { ...doc, outputs },
          isDirty: true,
          ...(selection
            ? {
                selectedClip: { outputIndex, ...selection },
                selectedClips: [selection],
                selectedIds: [],
              }
            : {}),
        });
        if (!accepted) return false;
        get().pushHistory(label);
        return true;
      },

      commitElementGesture: (patches, label) => {
        if (isVideoMode() || !patches.length || isOutputFrozen(activeImage())) return;
        const state = get();
        const { doc, currentOutput, currentPage, editFormatOnly } = state;
        // A locked layer — or one whose parent group is locked — must not
        // accept a gesture commit. Filter here as the final gate: the canvas
        // already excludes it from drag/transform, but a mixed selection or a
        // stale Transformer binding must still leave its geometry, dirty state
        // and history untouched.
        const lockedIds = effectivelyLockedIds(activePageChildren());
        const allowedPatches = patches.filter(({ id }) => !lockedIds.has(id));
        if (!allowedPatches.length) return;
        if (currentPage > 0) {
          const byId = new Map(allowedPatches.map(({ id, updates }) => [id, updates]));
          const accepted = mutate({
            doc: {
              ...doc,
              outputs: withActiveChildren(
                activePageChildren().map((el) => {
                  const updates = byId.get(el.id);
                  return updates ? applyElementPatch(el, updates) : el;
                })
              ),
            },
            isDirty: true,
          });
          if (accepted) get().pushHistory(label);
          return;
        }
        let nextDoc = doc;
        const affected = new Set<number>();
        for (const { id, updates } of allowedPatches) {
          const result = applyLinked(
            nextDoc,
            currentOutput,
            new Set([id]),
            updates,
            editFormatOnly
          );
          nextDoc = { ...nextDoc, outputs: result.outputs };
          result.affected.forEach((index) => affected.add(index));
        }
        const now = Date.now();
        const linkedUpdateFlash = { ...state.linkedUpdateFlash };
        affected.forEach((index) => (linkedUpdateFlash[index] = now));
        if (mutate({ doc: nextDoc, isDirty: true, linkedUpdateFlash })) get().pushHistory(label);
      },

      removeElement: (id, options) => get().removeElements([id], options),
      removeElements: (ids, options) => {
        const result: ElementMutationResult = { affectedOutputs: [], skippedFrozenOutputs: [] };
        if (isVideoMode() || isOutputFrozen(activeImage()) || !ids.length) return result;
        const { doc, currentOutput, currentPage, selectedIds } = get();
        const sourceOutput = doc.outputs[currentOutput] as DesignerOutput;
        const sourceChildren = pageChildren(sourceOutput, currentPage);

        // Static/locked layers are not deletable from the user surface. A group
        // that contains a locked member is protected as a whole (deleting it
        // would otherwise orphan the locked child). Internal replace-in-place
        // and detach actions opt out with `includeLocked`.
        const protectedIds = new Set<string>();
        if (!options?.includeLocked) {
          for (const el of sourceChildren.filter((child) => ids.includes(child.id))) {
            if (el.type === 'group') {
              const subtree = [el.id, ...descendantIds(sourceChildren, el.id)];
              if (subtree.some((id) => {
                const member = sourceChildren.find((candidate) => candidate.id === id);
                return member && isEffectivelyLocked(sourceChildren, member);
              })) {
                subtree.forEach((id) => protectedIds.add(id));
              }
            } else if (isEffectivelyLocked(sourceChildren, el)) {
              protectedIds.add(el.id);
            }
          }
        }

        const remove = new Set(ids.filter((id) => !protectedIds.has(id)));
        // Deleting a group takes its whole subtree with it (one undoable edit).
        for (const id of [...remove]) {
          const el = sourceChildren.find((child) => child.id === id);
          if (el?.type === 'group') {
            descendantIds(sourceChildren, id).forEach((childId) => remove.add(childId));
          }
        }
        if (!remove.size) return result;
        const origins = new Set(
          sourceChildren.flatMap((element) => remove.has(element.id) && element.originId
            ? [element.originId]
            : [])
        );
        const removedIds: string[] = [];
        let nextOutputs: (DesignerOutput | VideoOutput)[];

        if (currentPage > 0 || options?.scope !== 'all') {
          nextOutputs = [...doc.outputs];
          const children = sourceChildren.filter((element) => {
            const keep = !remove.has(element.id);
            if (!keep) removedIds.push(element.id);
            return keep;
          });
          if (removedIds.length) result.affectedOutputs.push(currentOutput);
          nextOutputs[currentOutput] = withPageChildren(sourceOutput, currentPage, children);
        } else {
          nextOutputs = doc.outputs.map((output, outputIndex) => {
            if (!('children' in output)) return output;
            if (outputIndex !== currentOutput &&
                !outputsLinkedForInsertion(sourceOutput, output)) return output;
            const matches = (element: DesignerElement) => outputIndex === currentOutput
              ? remove.has(element.id)
              : !!element.originId && origins.has(element.originId);
            if (isOutputFrozen(output)) {
              if (output.children.some(matches)) result.skippedFrozenOutputs.push(outputIndex);
              return output;
            }
            const children = output.children.filter((element) => {
              const keep = !matches(element);
              if (!keep) removedIds.push(element.id);
              return keep;
            });
            if (children.length !== output.children.length) {
              result.affectedOutputs.push(outputIndex);
              return { ...output, children };
            }
            return output;
          });
        }

        if (!removedIds.length) return result;
        const accepted = mutate({
          doc: { ...doc, outputs: nextOutputs },
          isDirty: true, selectedIds: selectedIds.filter((id) => !remove.has(id)),
          ...mutationNotice('remove', result, options),
        });
        if (accepted) {
          get().pushHistory(remove.size === 1 ? 'delete_layer' : 'delete_layers');
          removedIds.forEach(disposeElementBuffers);
        }
        return result;
      },

      restoreMissingElements: (outputIndex) => {
        if (isVideoMode() || outputIndex <= 0) return 0;
        const { doc } = get();
        const primary = doc.outputs[0];
        const target = doc.outputs[outputIndex];
        if (!primary || !target || !('children' in primary) || !('children' in target) ||
            isOutputFrozen(target) || !outputsLinkedForInsertion(primary, target)) return 0;
        const restored = restoreMissingPrimaryElements(primary, target);
        if (!restored.restored) return 0;
        mutate({
          doc: {
            ...doc,
            outputs: doc.outputs.map((output, index) =>
              index === outputIndex ? restored.output : output
            ),
          },
          isDirty: true,
        });
        get().pushHistory('add_missing_elements');
        return restored.restored;
      },

      replaceElements: (targetIds, replacements, label, options) => {
        if (isVideoMode() || isOutputFrozen(activeImage())) return;
        if (!targetIds.length && !replacements.length) return;
        get().clearElementPreview();
        const { doc, currentOutput, currentPage, editFormatOnly, selectedIds } = get();
        const remove = new Set(targetIds);
        const baseEls = replacements.map((element) => {
          const originId = element.originId || genId();
          return { ...element, id: element.id || genId(), originId };
        });
        const nextSelection = baseEls.length
          ? baseEls.map((el) => el.id)
          : selectedIds.filter((s) => !remove.has(s));
        const sourceOutput = doc.outputs[currentOutput] as DesignerOutput;
        const sourceChildren = pageChildren(sourceOutput, currentPage);
        const kept = sourceChildren.filter((el) => !remove.has(el.id));
        const removedIds = sourceChildren
          .filter((el) => remove.has(el.id))
          .map((el) => el.id);
        // Replacements take the target's place in the paint order instead of
        // jumping to the top of the stack. Without a target this is a pure
        // add, which appends like addElement.
        const firstTargetIndex = sourceChildren.findIndex((el) => remove.has(el.id));
        const nextChildren = firstTargetIndex < 0
          ? [...kept, ...baseEls]
          : [
              ...sourceChildren
                .slice(0, firstTargetIndex)
                .filter((el) => !remove.has(el.id)),
              ...baseEls,
              ...sourceChildren
                .slice(firstTargetIndex)
                .filter((el) => !remove.has(el.id)),
            ];
        // Cross-format seeding is a PAGE-1 behavior (same rule as addElement).
        // Replace-in-place actions that must stay local to the active format
        // (detach, convert to outlines) pass `scope: 'current'`.
        if (currentPage > 0 || options?.scope === 'current' ||
            (options?.scope !== 'all' && editFormatOnly)) {
          const accepted = mutate({
            doc: { ...doc, outputs: withActiveChildren(nextChildren) },
            isDirty: true,
            selectedIds: nextSelection,
          });
          if (!accepted) return;
          get().pushHistory(label);
          removedIds.forEach(disposeElementBuffers);
          baseEls.forEach((el) => {
            if (el.type === 'image' && el.src) attachFocalPoint(el.id, el.src, currentOutput, currentPage);
          });
          return;
        }
        const copyIdsByEl = new Map<string, Map<number, string>>();
        const outs = doc.outputs.map((out, i) => {
          if (i === currentOutput) {
            return { ...out, children: nextChildren };
          }
          const target = out as DesignerOutput;
          if (!baseEls.length || !outputsLinkedForInsertion(sourceOutput, target) || isOutputFrozen(out)) return out;
          let children = target.children;
          baseEls.forEach((baseEl) => {
            const copy = seedCopy(baseEl, sourceOutput, target, baseEl.originId || genId());
            const copyIds = copyIdsByEl.get(baseEl.id) || new Map<number, string>();
            copyIds.set(i, copy.id);
            copyIdsByEl.set(baseEl.id, copyIds);
            children = [...children, copy];
          });
          return { ...out, children };
        });
        const accepted = mutate({ doc: { ...doc, outputs: outs }, isDirty: true, selectedIds: nextSelection });
        if (!accepted) return;
        get().pushHistory(label);
        removedIds.forEach(disposeElementBuffers);
        baseEls.forEach((el) => {
          if (el.type === 'image' && el.src) attachFocalPoint(el.id, el.src, currentOutput, 0, copyIdsByEl.get(el.id));
        });
      },

      applyMagicGrab: (id, background, subject) => {
        if (isVideoMode() || isOutputFrozen(activeImage())) return false;
        const children = activePageChildren();
        const index = children.findIndex((element) => element.id === id);
        if (index < 0) return false;
        const subjectId = subject.id || genId();
        const next = [...children];
        next.splice(index, 1, background, {
          ...subject,
          id: subjectId,
          originId: subject.originId || genId(),
        });
        mutate({
          doc: { ...get().doc, outputs: withActiveChildren(next) },
          isDirty: true,
          selectedIds: [subjectId],
        });
        get().pushHistory('magic_grab');
        return true;
      },

      duplicateElement: (id) => get().duplicateElements([id]),

      duplicateElements: (ids) => {
        if (isVideoMode() || isOutputFrozen(activeImage())) return;
        const children = activePageChildren();
        // One remap per selection: copies of elements that shared a reflow group
        // must share one NEW group, not get a separate group per element.
        const groupRemap: Record<string, string> = {};
        const selected = [...new Set(ids)];
        // A selected group already takes its members with it. Copy those ids
        // only through the group, so a select-all does not duplicate them twice
        // (or leave the extra copy parented to the ORIGINAL group).
        const subtrees = new Map(selected.map((id) => {
          const el = children.find((e) => e.id === id);
          return [id, new Set(el?.type === 'group' ? descendantIds(children, id) : [])] as const;
        }));
        // A cyclic parentId chain makes a group its own descendant; only a
        // strict ancestor takes the id with it.
        const insideSelectedGroup = new Set(selected.filter((id) => selected.some((groupId) =>
          groupId !== id && subtrees.get(groupId)?.has(id) && !subtrees.get(id)?.has(groupId))));
        const copied = new Set<string>();
        const selectedIds: string[] = [];
        const copiedIds = new Map<string, string>();
        const copies = selected.flatMap((id) => {
          if (insideSelectedGroup.has(id) || copied.has(id)) return [];
          const el = children.find((e) => e.id === id);
          if (!el) return [];

          // Duplicating a group takes its contents with it.
          const subtree = el.type === 'group' ? descendantIds(children, id) : [];
          const sourceIds = [id, ...subtree];
          sourceIds.forEach((sourceId) => copied.add(sourceId));
          const idMap = new Map(sourceIds.map((sid) => [sid, genId()]));
          idMap.forEach((copyId, sourceId) => copiedIds.set(sourceId, copyId));
          selectedIds.push(idMap.get(id) as string);

          return children
            .filter((c) => idMap.has(c.id))
            .map((c) => {
              const clone = JSON.parse(JSON.stringify(c)) as DesignerElement;
              // Remap groupId rather than copying it verbatim — the old code
              // silently joined every duplicate to the ORIGINAL's reflow group.
              if (clone.groupId) {
                groupRemap[clone.groupId] = groupRemap[clone.groupId] || genId();
                clone.groupId = groupRemap[clone.groupId];
              }
              return {
                ...clone,
                id: idMap.get(c.id) as string,
                originId: genId(),
                // Re-point at the copied parent when it came along; otherwise
                // keep the original parent so a duplicate stays in its folder.
                parentId: clone.parentId && idMap.has(clone.parentId)
                  ? idMap.get(clone.parentId)
                  : clone.parentId,
                x: c.x + 20,
                y: c.y + 20,
              };
            });
        }).map((copy) => copy.productSceneProductId
          ? { ...copy, productSceneProductId: copiedIds.get(copy.productSceneProductId) }
          : copy
        );
        if (!copies.length) return;

        mutate({
          doc: { ...get().doc, outputs: withActiveChildren([...children, ...copies]) },
          isDirty: true,
          selectedIds,
        });
        get().pushHistory(copies.length === 1 ? 'duplicate_layer' : 'duplicate_layers');
      },

      setSelectedIds: (ids) => mutate({ selectedIds: ids }),
      setAssistantSuggestions: (key, entry) => mutate((state) => ({
        assistantSuggestions: { ...state.assistantSuggestions, [key]: entry },
      })),
      requestRename: (id) => mutate({ renamingId: id }),

      setOutputBackground: (bg, commit = true) =>
        get().setOutputBackgroundAt(get().currentOutput, bg, commit),

      setOutputBackgroundAt: (outputIndex, bg, commit = true) => {
        const { doc } = get();
        const outs = [...doc.outputs];
        const out = outs[outputIndex];
        if (!out || isOutputFrozen(out)) return false;
        outs[outputIndex] = doc.mode === 'video'
          ? { ...(out as VideoOutput), bg }
          : {
              ...(out as DesignerOutput),
              background: bg.type === 'color' && bg.color
                ? bg.color
                : (out as DesignerOutput).background,
              bg,
            };
        const accepted = mutate({ doc: { ...doc, outputs: outs }, isDirty: true });
        if (accepted && commit) get().pushHistory('change_canvas_background');
        return accepted;
      },

      copySelection: () => {
        if (isVideoMode()) return;
        const { selectedIds } = get();
        const children = activePageChildren();
        const picked = new Set(selectedIds);
        for (const el of children) {
          if (el.type === 'group' && picked.has(el.id)) {
            descendantIds(children, el.id).forEach((id) => picked.add(id));
          }
        }
        const source = activeImage();
        mutate({
          clipboard: JSON.parse(JSON.stringify(children.filter((el) => picked.has(el.id)))),
          clipboardSource: { width: source.width, height: source.height, typeBudget: source.typeBudget },
        });
      },

      cutSelection: () => {
        if (isVideoMode() || isOutputFrozen(activeImage())) return;
        const { selectedIds } = get();
        const children = activePageChildren();
        const pickedIds = new Set(selectedIds);
        for (const el of children) {
          if (el.type === 'group' && pickedIds.has(el.id)) {
            descendantIds(children, el.id).forEach((id) => pickedIds.add(id));
          }
        }
        const picked = children.filter((el) => pickedIds.has(el.id));
        if (!picked.length) return;
        const source = activeImage();
        mutate({
          clipboard: JSON.parse(JSON.stringify(picked)),
          clipboardSource: { width: source.width, height: source.height, typeBudget: source.typeBudget },
          doc: { ...get().doc, outputs: withActiveChildren(children.filter((el) => !pickedIds.has(el.id))) },
          selectedIds: [], isDirty: true,
        });
        get().pushHistory('cut_layers');
        picked.forEach((el) => disposeElementBuffers(el.id));
      },

      paste: (at) => {
        if (isVideoMode() || isOutputFrozen(activeImage())) return;
        const { clipboard, clipboardSource } = get();
        if (!clipboard.length) return;
        const target = activeImage();
        const source = clipboardSource || target;
        const sameSize = source.width === target.width && source.height === target.height;
        const groupRemap = new Map<string, string>();
        let pasted: DesignerElement[];
        if (sameSize) {
          const idMap = new Map(clipboard.map((el) => [el.id, genId()]));
          pasted = clipboard.map((sourceElement) => {
            const el = JSON.parse(JSON.stringify(sourceElement)) as DesignerElement;
            return {
              ...el,
              id: idMap.get(sourceElement.id)!,
              originId: genId(),
              parentId: el.parentId ? idMap.get(el.parentId) ?? el.parentId : el.parentId,
              // Re-point a background at the pasted product, dropping the link
              // when the product isn't part of the paste, like duplicate.
              ...(el.productSceneProductId ? { productSceneProductId: idMap.get(el.productSceneProductId) } : {}),
            };
          });
        } else {
          pasted = seedChildren(clipboard, source, target, () => genId());
        }
        pasted = pasted.map((el) => {
          if (!el.groupId) return el;
          if (!groupRemap.has(el.groupId)) groupRemap.set(el.groupId, genId());
          return { ...el, groupId: groupRemap.get(el.groupId)! };
        });

        const leaves = pasted.filter((el) => el.type !== 'group');
        let dx = 20;
        let dy = 20;
        if (at && leaves.length) {
          const left = Math.min(...leaves.map((el) => el.x));
          const right = Math.max(...leaves.map((el) => el.x + el.width));
          const top = Math.min(...leaves.map((el) => el.y));
          const bottom = Math.max(...leaves.map((el) => el.y + el.height));
          dx = at.x - (left + right) / 2;
          dy = at.y - (top + bottom) / 2;
          if (right - left <= target.width) dx = Math.min(Math.max(dx, -left), target.width - right);
          if (bottom - top <= target.height) dy = Math.min(Math.max(dy, -top), target.height - bottom);
        }
        pasted = pasted.map((el) => ({ ...el, x: el.x + dx, y: el.y + dy }));
        mutate({ doc: { ...get().doc, outputs: withActiveChildren([...activePageChildren(), ...pasted]) }, selectedIds: pasted.map((el) => el.id), isDirty: true });
        get().pushHistory('paste_layers');
      },

      /**
       * Create a real layer group: a `group` element plus `parentId` on each
       * member.
       *
       * `groupId` is set too — deliberately. It is a DIFFERENT concept (the
       * cross-format reflow move-unit), and a Photoshop folder should also
       * travel as one when the design is re-fitted to another format.
       */
      createSymbol: (name) => {
        const { doc, currentOutput, currentPage, selectedIds } = get();
        const out = doc.outputs[currentOutput] as DesignerOutput;
        if (!('children' in out) || isOutputFrozen(out) || selectedIds.length === 0) return;

        const pageEls = pageChildren(out, currentPage);
        const members = pageEls.filter((c) => selectedIds.includes(c.id));
        if (!members.length) return;

        // The definition is authored in its own coordinate space, so an
        // instance can be moved and resized without touching it.
        const minX = Math.min(...members.map((m) => m.x));
        const minY = Math.min(...members.map((m) => m.y));
        const maxX = Math.max(...members.map((m) => m.x + m.width));
        const maxY = Math.max(...members.map((m) => m.y + m.height));

        const symbolId = `sym-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
        const definition = {
          id: symbolId,
          name: name || 'Symbol',
          width: Math.max(1, maxX - minX),
          height: Math.max(1, maxY - minY),
          children: members.map((m) => ({
            ...JSON.parse(JSON.stringify(m)),
            x: m.x - minX,
            y: m.y - minY,
            parentId: undefined,
          })),
        };

        const instance: DesignerElement = {
          id: `inst-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
          type: 'symbol',
          symbolId,
          name: definition.name,
          x: minX,
          y: minY,
          width: definition.width,
          height: definition.height,
          rotation: 0,
          opacity: 1,
          locked: false,
          hidden: false,
        };

        const outputs = doc.outputs.map((o, i) =>
          i === currentOutput
            ? withPageChildren(o as DesignerOutput, currentPage, [
                ...pageChildren(o as DesignerOutput, currentPage).filter((c) => !selectedIds.includes(c.id)),
                instance,
              ])
            : o
        );
        mutate({
          doc: { ...doc, outputs, symbols: [...(doc.symbols || []), definition] },
          selectedIds: [instance.id],
          isDirty: true,
        });
        get().pushHistory('create_symbol');
      },

      placeSymbol: (symbolId) => {
        const { doc, currentOutput } = get();
        const definition = (doc.symbols || []).find((s) => s.id === symbolId);
        const out = doc.outputs[currentOutput] as DesignerOutput;
        if (!definition || !('children' in out)) return;

        const instance: DesignerElement = {
          id: `inst-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
          type: 'symbol',
          symbolId,
          name: definition.name,
          // Centred, like every other insert.
          x: Math.round((out.width - definition.width) / 2),
          y: Math.round((out.height - definition.height) / 2),
          width: definition.width,
          height: definition.height,
          rotation: 0,
          opacity: 1,
          locked: false,
          hidden: false,
        };
        get().addElement(instance);
      },

      updateSymbolDefinition: (symbolId, children) => {
        const { doc } = get();
        if (!(doc.symbols || []).some((s) => s.id === symbolId)) return;
        const accepted = mutate({
          doc: {
            ...doc,
            symbols: (doc.symbols || []).map((s) =>
              s.id === symbolId ? { ...s, children } : s
            ),
          },
          isDirty: true,
        });
        if (!accepted) return;
        get().pushHistory('edit_symbol');
      },

      groupSelection: (ids) => {
        if (isVideoMode()) {
          const { doc, currentOutput, selectedClips } = get();
          const vo = doc.outputs[currentOutput] as VideoOutput | undefined;
          if (!vo || isOutputFrozen(vo) || !selectedClips.length) return;
          const selected = new Set(
            expandClipRefs(vo, selectedClips).map((ref) => `${ref.trackId}:${ref.clipId}`)
          );
          const groupId = genId();
          const outs = [...doc.outputs];
          outs[currentOutput] = {
            ...vo,
            tracks: vo.tracks.map((track) => ({
              ...track,
              clips: track.clips.map((clip) =>
                selected.has(`${track.id}:${clip.id}`) ? { ...clip, groupId } : clip
              ),
            })),
          };
          mutate({ doc: { ...doc, outputs: outs }, isDirty: true });
          get().pushHistory('group_clips');
          return;
        }
        // Explicit ids let a caller (the canvas context menu) group without a
        // selection round-trip; the default is the live selection.
        if (isOutputFrozen(activeImage())) return;
        const selectedIds = ids ?? get().selectedIds;
        // One layer is groupable — Photoshop's Layer ▸ Group Layers wraps a
        // single selection too. Only New ▸ Group from Layers is plural-only.
        if (selectedIds.length < 1) return;

        const children = activePageChildren();
        const gid = genId();
        const groupBase: DesignerElement = {
          id: genId(),
          type: 'group',
          // A group's box is derived from its members; it has none of its own.
          x: 0, y: 0, width: 0, height: 0,
          rotation: 0, opacity: 1, locked: false, hidden: false,
        };
        const groupEl = {
          ...groupBase,
          name: generatedLayerName(children, groupBase),
        };

        // Insert the container just below the lowest member so z-order holds.
        const firstIndex = children.findIndex((el) => selectedIds.includes(el.id));
        const next = children.map((el) =>
          selectedIds.includes(el.id)
            ? { ...el, parentId: groupEl.id, groupId: gid }
            : el
        );
        next.splice(Math.max(0, firstIndex), 0, groupEl);

        mutate({
          doc: { ...get().doc, outputs: withActiveChildren(next) },
          isDirty: true,
          selectedIds: [groupEl.id],
        });
        get().pushHistory('group_layers');
      },

      /** Dissolve the selected groups, promoting members to the group's level. */
      ungroupSelection: (ids) => {
        if (isVideoMode()) {
          const { doc, currentOutput, selectedClips } = get();
          const vo = doc.outputs[currentOutput] as VideoOutput | undefined;
          if (!vo || isOutputFrozen(vo) || !selectedClips.length) return;
          const groupIds = new Set(
            selectedClips.flatMap((ref) => {
              const clip = vo.tracks
                .find((track) => track.id === ref.trackId)
                ?.clips.find((item) => item.id === ref.clipId);
              return clip?.groupId ? [clip.groupId] : [];
            })
          );
          if (!groupIds.size) return;
          const outs = [...doc.outputs];
          outs[currentOutput] = {
            ...vo,
            tracks: vo.tracks.map((track) => ({
              ...track,
              clips: track.clips.map((clip) =>
                clip.groupId && groupIds.has(clip.groupId)
                  ? { ...clip, groupId: undefined }
                  : clip
              ),
            })),
          };
          mutate({ doc: { ...doc, outputs: outs }, isDirty: true });
          get().pushHistory('ungroup_clips');
          return;
        }
        if (isOutputFrozen(activeImage())) return;
        const selectedIds = ids ?? get().selectedIds;
        const children = activePageChildren();

        // Accept either the group itself or any member being selected.
        const targets = new Set<string>();
        for (const el of children) {
          if (!selectedIds.includes(el.id)) continue;
          if (el.type === 'group') targets.add(el.id);
          else if (el.parentId) targets.add(el.parentId);
        }
        if (!targets.size) return;

        const parentOfGroup = new Map<string, string | undefined>();
        for (const el of children) {
          if (targets.has(el.id)) parentOfGroup.set(el.id, el.parentId);
        }

        const next = children
          // Drop the group containers themselves.
          .filter((el) => !(el.type === 'group' && targets.has(el.id)))
          .map((el) =>
            el.parentId && targets.has(el.parentId)
              // Promote to whatever the group's own parent was, so ungrouping
              // an inner group leaves its members in the outer one.
              ? { ...el, parentId: parentOfGroup.get(el.parentId), groupId: undefined }
              : el
          );

        mutate({ doc: { ...get().doc, outputs: withActiveChildren(next) }, isDirty: true });
        get().pushHistory('ungroup_layers');
      },

      moveLayersTo: (ids, targetIndex, parentId) => {
        if (isVideoMode() || isOutputFrozen(activeImage())) return;
        const next = moveLayers(activePageChildren(), ids, targetIndex, parentId);
        if (next === activePageChildren()) return;
        mutate({ doc: { ...get().doc, outputs: withActiveChildren(next) }, isDirty: true });
        get().pushHistory('reorder_layers');
      },

      addLayer: (kind, init) => {
        if (isVideoMode() || isOutputFrozen(activeImage())) return;
        const out = activeImage();
        const el: DesignerElement = {
          id: '',
          type: kind,
          x: 0,
          y: 0,
          // Fill and adjustment layers cover the whole artboard by default,
          // like Photoshop's. A group derives its box from its members.
          width: kind === 'group' ? 0 : out.width,
          height: kind === 'group' ? 0 : out.height,
          rotation: 0,
          opacity: 1,
          locked: false,
          hidden: false,
          ...init,
        };
        get().addElement(el);
      },

      toggleClipped: (ids) => {
        if (isVideoMode() || isOutputFrozen(activeImage()) || !ids.length) return;
        const children = activePageChildren();
        const allClipped = children
          .filter((el) => ids.includes(el.id))
          .every((el) => el.clipped);
        mutate({ doc: { ...get().doc, outputs: withActiveChildren(
          children.map((el) => (ids.includes(el.id) ? { ...el, clipped: !allClipped } : el))
        ) }, isDirty: true });
        get().pushHistory('change_layer_clipping');
      },

      setLayerBlend: (ids, blendMode) => {
        if (isVideoMode() || isOutputFrozen(activeImage()) || !ids.length) return;
        mutate({ doc: { ...get().doc, outputs: withActiveChildren(
          activePageChildren().map((el) => (ids.includes(el.id) ? { ...el, blendMode } : el))
        ) }, isDirty: true });
        get().pushHistory('change_blend_mode');
      },

      toggleGroupCollapsed: (id) => {
        if (isVideoMode() || isOutputFrozen(activeImage())) return;
        // Panel-only state, so no history entry — collapsing a folder is not an
        // edit anyone wants to undo.
        mutate({ doc: { ...get().doc, outputs: withActiveChildren(
          activePageChildren().map((el) => (el.id === id ? { ...el, collapsed: !el.collapsed } : el))
        ) } });
      },

      reorder: (ids, dir) => {
        if (isVideoMode() || isOutputFrozen(activeImage())) return;
        const children = [...activePageChildren()];
        const picked = children.filter((el) => ids.includes(el.id));
        if (!picked.length) return;
        const rest = children.filter((el) => !ids.includes(el.id));
        let next: DesignerElement[];
        if (dir === 'front') next = [...rest, ...picked];
        else if (dir === 'back') next = [...picked, ...rest];
        else {
          next = [...children];
          const indices = ids.map((id) => next.findIndex((el) => el.id === id)).filter((i) => i >= 0).sort((a, b) => (dir === 'forward' ? b - a : a - b));
          indices.forEach((i) => { const swap = dir === 'forward' ? i + 1 : i - 1; if (swap < 0 || swap >= next.length) return; [next[i], next[swap]] = [next[swap], next[i]]; });
        }
        mutate({ doc: { ...get().doc, outputs: withActiveChildren(next) }, isDirty: true });
        get().pushHistory('reorder_layers');
      },

      setCurrentOutput: (index) => {
        const { doc } = get();
        if (index < 0 || index >= doc.outputs.length) return;
        // Pages belong to an output; switching outputs always lands on page 1.
        mutate({
          currentOutput: index,
          currentPage: 0,
          selectedIds: [],
          selectedClip: null,
          selectedClips: [],
        });
      },

      setCurrentPage: (pageNumber) => {
        const { doc, currentOutput } = get();
        if (doc.mode !== 'image') return;
        const out = doc.outputs[currentOutput] as DesignerOutput | undefined;
        if (!out || !('children' in out)) return;
        if (pageNumber < 0 || pageNumber >= pageCount(out)) return;
        mutate({ currentPage: pageNumber, selectedIds: [] });
      },

      addPage: (name, afterPageNumber) => {
        if (isVideoMode() || isOutputFrozen(activeImage())) return;
        const { doc, currentOutput } = get();
        const out = doc.outputs[currentOutput] as DesignerOutput;
        const next = appendPage(out, { id: genId(), name, children: [] }, afterPageNumber);
        if (!next) return;
        const outs = [...doc.outputs];
        outs[currentOutput] = next;
        mutate({
          doc: { ...doc, outputs: outs },
          currentPage: afterPageNumber === undefined ? pageCount(next) - 1 : afterPageNumber + 1,
          selectedIds: [],
          isDirty: true,
        });
        get().pushHistory('add_page');
      },

      duplicatePage: (pageNumber) => {
        if (isVideoMode() || isOutputFrozen(activeImage())) return;
        const { doc, currentOutput } = get();
        const out = doc.outputs[currentOutput] as DesignerOutput;
        const next = duplicatePageAt(out, pageNumber);
        if (!next) return;
        const outs = [...doc.outputs];
        outs[currentOutput] = next;
        mutate({
          doc: { ...doc, outputs: outs },
          currentPage: pageNumber + 1,
          selectedIds: [],
          isDirty: true,
        });
        get().pushHistory('duplicate_page');
      },

      removePage: (pageNumber, allowFirst = false) => {
        if (isVideoMode() || isOutputFrozen(activeImage())) return;
        const { doc, currentOutput, currentPage } = get();
        const out = doc.outputs[currentOutput] as DesignerOutput;
        const next = removePageAt(out, pageNumber, allowFirst);
        if (!next) return;
        const outs = [...doc.outputs];
        outs[currentOutput] = next;
        const selectedPage = currentPage === pageNumber
          ? Math.min(pageNumber, pageCount(next) - 1)
          : currentPage > pageNumber
            ? currentPage - 1
            : currentPage;
        mutate({
          doc: { ...doc, outputs: outs },
          currentPage: selectedPage,
          selectedIds: [],
          isDirty: true,
        });
        get().pushHistory('delete_page');
      },

      renamePage: (pageNumber, name) => {
        if (isVideoMode() || isOutputFrozen(activeImage())) return;
        const { doc, currentOutput } = get();
        const out = doc.outputs[currentOutput] as DesignerOutput;
        // Page 1's name slot is the output's own name — it already has a
        // rename flow (output-tabs), so only extras are renamed here.
        if (pageNumber <= 0 || !out.pages?.[pageNumber - 1]) return;
        const trimmed = name.trim().slice(0, 200);
        if ((out.pages[pageNumber - 1].name ?? '') === trimmed) return;
        const outs = [...doc.outputs];
        outs[currentOutput] = {
          ...out,
          pages: out.pages.map((p, i) =>
            i === pageNumber - 1 ? { ...p, name: trimmed || undefined } : p
          ),
        };
        mutate({ doc: { ...doc, outputs: outs }, isDirty: true });
        get().pushHistory('rename_page');
      },

      reorderPage: (from, to) => {
        if (isVideoMode() || isOutputFrozen(activeImage())) return;
        const { doc, currentOutput, currentPage } = get();
        const out = doc.outputs[currentOutput] as DesignerOutput;
        const next = movePage(out, from, to);
        if (!next) return;
        const outs = [...doc.outputs];
        outs[currentOutput] = next;
        mutate({
          doc: { ...doc, outputs: outs },
          currentPage: currentPageAfterReorder(currentPage, from, to),
          selectedIds: [],
          isDirty: true,
        });
        get().pushHistory('reorder_pages');
      },

      addOutput: (preset, opts) => {
        const { doc, currentOutput } = get();
        if (doc.outputs.length >= MAX_OUTPUTS) return false;
        const linkContent = opts?.linkContent ?? true;
        const name = uniqueOutputName(doc.outputs, preset.name);
        const namedPreset = { ...preset, name };
        const sourceIndex = opts?.sourceIndex ?? currentOutput;
        if (isVideoMode()) {
          const source = doc.outputs[sourceIndex] as VideoOutput;
          if (!source || !('tracks' in source)) return false;
          if (
            linkContent && isOutputFrozen(source) &&
            source.tracks.some((track) => track.clips.some((clip) => !clip.originId))
          ) return false;
          const { output, sourceTracks } = seedVideoOutput(source, namedPreset);
          if (!linkContent) {
            output.tracks = output.tracks.map((track) => ({
              ...track,
              clips: track.clips.map((clip) => ({ ...clip, originId: undefined })),
            }));
          }
          const outs = doc.outputs.map((o, i) =>
            i === sourceIndex
              ? { ...(o as VideoOutput), tracks: linkContent ? sourceTracks : source.tracks }
              : o
          );
          outs.push(output);
          const accepted = mutate({
            doc: { ...doc, outputs: outs },
            currentOutput: outs.length - 1,
            currentPage: 0,
            selectedIds: [],
            selectedClip: null,
            selectedClips: [],
            isDirty: true,
          });
          if (!accepted) return false;
          get().pushHistory('add_format');
          return true;
        }
        const source = doc.outputs[sourceIndex] as DesignerOutput;
        if (!source || !('children' in source)) return false;
        if (linkContent && isOutputFrozen(source) && source.children.some((el) => !el.originId)) {
          return false;
        }
        const sourceChildren = source.children.map((el) =>
          linkContent && !el.originId ? { ...el, originId: genId() } : el
        );
        const targetBasis = { ...namedPreset, id: '', background: '#fff', children: [] } as DesignerOutput;
        const children = seedChildren(
          sourceChildren,
          source,
          targetBasis,
          (el) => linkContent ? el.originId : undefined
        );
        const pages = source.pages?.map((page) => ({
          ...page,
          id: genId(),
          children: seedChildren(
            page.children,
            source,
            targetBasis,
            () => linkContent ? genId() : undefined
          ),
        }));
        const legacyLinkedIndexes = new Set<number>();
        let contentLinkGroup = linkContent ? source.contentLinkGroup : undefined;
        if (linkContent && !contentLinkGroup) {
          if (!isOutputFrozen(source)) legacyLinkedIndexes.add(sourceIndex);
          for (let index = 0; index < doc.outputs.length; index++) {
            const output = doc.outputs[index] as DesignerOutput;
            if (outputsLinkedForInsertion(source, output)) {
              contentLinkGroup ??= output.contentLinkGroup;
              if (!output.contentLinkGroup && !isOutputFrozen(output)) legacyLinkedIndexes.add(index);
            }
          }
        }
        contentLinkGroup ??= genId();
        const newOutput: DesignerOutput = {
          id: genId(), formatId: namedPreset.formatId, name: namedPreset.name,
          width: namedPreset.width, height: namedPreset.height,
          background: source.background, bg: reflowBackground(source.bg, namedPreset), contentLinkGroup,
          typeBudget: source.typeBudget, children,
          ...(pages?.length ? { pages } : {}),
        };
        const outs = doc.outputs.map((o, i) => ({
          ...o,
          ...(legacyLinkedIndexes.has(i) ? { contentLinkGroup } : {}),
          ...(i === sourceIndex ? { children: sourceChildren } : {}),
        })) as DesignerOutput[];
        outs.push(newOutput);
        const accepted = mutate({ doc: { ...doc, outputs: outs }, currentOutput: outs.length - 1, selectedIds: [], isDirty: true });
        if (!accepted) return false;
        get().pushHistory('add_format');
        return true;
      },

      addOutputFromGroup: (groupId) => {
        const { doc, currentOutput, currentPage } = get();
        if (doc.outputs.length >= MAX_OUTPUTS || isVideoMode()) return false;
        const source = doc.outputs[currentOutput] as DesignerOutput | undefined;
        if (!source || !('children' in source)) return false;
        const sourceChildren = pageChildren(source, currentPage);
        const group = sourceChildren.find((element) => element.id === groupId && element.type === 'group');
        const bounds = group ? groupBounds(sourceChildren, groupId) : null;
        if (!group || !bounds || bounds.width > MAX_DIMENSION || bounds.height > MAX_DIMENSION) return false;
        const ids = new Set([groupId, ...descendantIds(sourceChildren, groupId)]);
        const children = cloneElementsForDuplication(
          sourceChildren.filter((element) => ids.has(element.id)).map((element) => ({
            ...element,
            x: element.x - bounds.x,
            y: element.y - bounds.y,
          })),
          'remove'
        );
        const preset = {
          formatId: 'custom',
          name: uniqueOutputName(doc.outputs, 'Artboard'),
          width: bounds.width,
          height: bounds.height,
        };
        const output: DesignerOutput = {
          id: genId(),
          ...preset,
          background: source.background,
          bg: reflowBackground(source.bg, preset),
          contentLinkGroup: genId(),
          typeBudget: source.typeBudget,
          children,
        };
        const accepted = mutate({
          doc: { ...doc, outputs: [...doc.outputs, output] },
          currentOutput: doc.outputs.length,
          currentPage: 0,
          selectedIds: [],
          isDirty: true,
        });
        if (!accepted) return false;
        get().pushHistory('add_format');
        return true;
      },

      duplicateOutput: (index, opts) => {
        const { doc } = get();
        const source = doc.outputs[index];
        if (!source || doc.outputs.length >= MAX_OUTPUTS) return false;
        const linkContent = opts?.linkContent ?? true;
        // Legacy documents may omit an output name; fall back to the preset
        // label so the copy still gets a non-empty, unique name.
        const requestedName = source.name?.trim() || matchPreset(source.width, source.height).name;
        const name = uniqueOutputName(doc.outputs, requestedName);
        if ('tracks' in source) {
          const cloned = duplicateVideoOutput(source, name, linkContent);
          if (!cloned) return false;
          const outs = doc.outputs.map((output, i) =>
            i === index ? cloned.sourceOutput : output
          );
          outs.splice(index + 1, 0, cloned.output);
          const accepted = mutate({
            doc: { ...doc, outputs: outs },
            currentOutput: index + 1,
            currentPage: 0,
            selectedIds: [],
            selectedClip: null,
            selectedClips: [],
            isDirty: true,
          });
          if (!accepted) return false;
          get().pushHistory('duplicate_format');
          return true;
        }
        const legacyLinkedIndexes = new Set<number>();
        let contentLinkGroup = linkContent ? source.contentLinkGroup : undefined;
        if (linkContent && !contentLinkGroup) {
          if (!isOutputFrozen(source)) legacyLinkedIndexes.add(index);
          for (let siblingIndex = 0; siblingIndex < doc.outputs.length; siblingIndex++) {
            const output = doc.outputs[siblingIndex] as DesignerOutput;
            if (outputsLinkedForInsertion(source, output)) {
              contentLinkGroup ??= output.contentLinkGroup;
              if (!output.contentLinkGroup && !isOutputFrozen(output)) {
                legacyLinkedIndexes.add(siblingIndex);
              }
            }
          }
        }
        contentLinkGroup ??= genId();
        const cloned = duplicateImageOutput(
          source,
          name,
          linkContent,
          contentLinkGroup
        );
        if (!cloned) return false;
        const outs = doc.outputs.map((output, i) => ({
          ...output,
          ...(legacyLinkedIndexes.has(i) ? { contentLinkGroup } : {}),
          ...(i === index ? { children: cloned.sourceOutput.children } : {}),
        })) as DesignerOutput[];
        outs.splice(index + 1, 0, cloned.output);
        const accepted = mutate({
          doc: { ...doc, outputs: outs },
          currentOutput: index + 1,
          currentPage: 0,
          selectedIds: [],
          isDirty: true,
        });
        if (!accepted) return false;
        get().pushHistory('duplicate_format');
        return true;
      },

      removeOutput: (index) => {
        const { doc, currentOutput } = get();
        if (doc.outputs.length <= 1 || isOutputFrozen(doc.outputs[index])) return;
        const outs = doc.outputs.filter((_, i) => i !== index);
        const nextOutput = index < currentOutput
          ? currentOutput - 1
          : Math.min(currentOutput, outs.length - 1);
        mutate({
          doc: { ...doc, outputs: outs },
          currentOutput: nextOutput,
          currentPage: clampPage({ ...doc, outputs: outs } as DesignerDoc, nextOutput, get().currentPage),
          selectedIds: [],
          selectedClip: null,
          selectedClips: [],
          isDirty: true,
        });
        get().pushHistory('remove_format');
      },

      renameOutput: (index, name) => {
        const { doc } = get();
        const output = doc.outputs[index];
        if (!output || isOutputFrozen(output)) return;
        const trimmed = uniqueOutputName(doc.outputs, name, index);
        if (!trimmed || output.name === trimmed) return;
        const outputs = [...doc.outputs];
        outputs[index] = { ...output, name: trimmed };
        mutate({ doc: { ...doc, outputs }, isDirty: true });
        get().pushHistory('rename_format');
      },

      resizeOutput: (index, width, height, formatId, name) => {
        const { doc } = get();
        const out = doc.outputs[index];
        if (!out || isOutputFrozen(out)) return;
        const resolvedName = name === undefined
          ? undefined
          : uniqueOutputName(doc.outputs, name, index);
        if ('tracks' in out) {
          // Video outputs resize in place: ids stay, every clip's geometry
          // smart-reflows onto the new canvas (timing/fps/duration untouched).
          const resized = reflowVideoOutputInPlace(out as VideoOutput, width, height, formatId, resolvedName);
          const outs = [...doc.outputs]; outs[index] = resized;
          mutate({ doc: { ...doc, outputs: outs }, isDirty: true });
          get().pushHistory('resize_format');
          return;
        }
        if (isVideoMode()) return;
        const imgOut = out as DesignerOutput;
        const resized = resizeImageOutput(imgOut, width, height, formatId, resolvedName);
        const outs = [...doc.outputs]; outs[index] = resized;
        mutate({ doc: { ...doc, outputs: outs }, isDirty: true });
        get().pushHistory();
      },

      setOutputFrozen: (index, frozen) => {
        const { doc } = get();
        const out = doc.outputs[index];
        if (!out || isOutputFrozen(out) === frozen) return;
        const outs = doc.outputs.map((output, i) =>
          i === index ? withOutputFrozen(output, frozen) : output
        ) as DesignerDoc['outputs'];
        mutate({ doc: { ...doc, outputs: outs }, isDirty: true });
        get().pushHistory(frozen ? 'freeze_format' : 'unfreeze_format');
      },

      setEditFormatOnly: (v) => mutate({ editFormatOnly: v }),

      setBrandProfileId: (brandProfileId) => {
        if (get().doc.brandProfileId === brandProfileId) return;
        mutate({ doc: { ...get().doc, brandProfileId }, isDirty: true });
        get().pushHistory(brandProfileId ? 'switch_brand_kit' : 'switch_to_general_mode');
      },

      setBrandEnforcement: (v) => mutate({ brandEnforcement: v }),

      setBrandAdminOverride: (v) => mutate({ brandAdminOverride: v }),

      unlinkElement: (id) => {
        if (isVideoMode() || isOutputFrozen(activeImage())) return;
        mutate({ doc: { ...get().doc, outputs: withActiveChildren(
          activePageChildren().map((el) => (el.id === id ? { ...el, originId: undefined } : el))
        ) }, isDirty: true });
        get().pushHistory();
      },

      relinkElement: (id, originId) => {
        if (isVideoMode() || isOutputFrozen(activeImage())) return;
        const { doc, currentOutput } = get();
        const el = (doc.outputs[currentOutput] as DesignerOutput).children.find((e) => e.id === id);
        if (!el) return;
        const style = sharedUpdates(el);
        delete (style as any).id;
        delete (style as any).originId;
        delete (style as any).groupId;
        const outs = doc.outputs.map((out, i) =>
          i !== currentOutput && isOutputFrozen(out)
            ? out
            : {
                ...out,
                children: (out as DesignerOutput).children.map((c) =>
                  i === currentOutput && c.id === id
                    ? { ...c, originId }
                    : c.originId === originId
                    ? { ...c, ...style }
                    : c
                ),
              }
        );
        mutate({ doc: { ...doc, outputs: outs }, isDirty: true });
        get().pushHistory();
      },

      setZoom: (zoom) => mutate({ zoom: Math.max(0.1, Math.min(5, zoom)) }),
      setViewport: (x, y) => mutate({ viewportX: x, viewportY: y }),
      setSnapEnabled: (v) => mutate({ snapEnabled: v }),
      setTimelineSnap: (v) => mutate({ timelineSnap: v }),
      setTimelineHeight: (px) => mutate({ timelineHeight: Math.max(120, Math.min(600, Math.round(px))) }),
      setTimelineDensity: (density) => mutate({ timelineDensity: density }),
      setCollapsedTimelineTrackIds: (trackIds) => mutate({
        collapsedTimelineTrackIds: [...new Set(trackIds)],
      }),
      setTimelineCollapsed: (collapsed) => mutate({ timelineCollapsed: collapsed }),
      setShowGrid: (v) => mutate({ showGrid: v }),
      setGridSize: (n) => mutate({ gridSize: Math.max(2, Math.min(500, Math.round(n))) }),
      setSnapToGrid: (v) => mutate({ snapToGrid: v }),

      // Guides live on the OUTPUT, so they follow the design rather than the
      // session — but nothing in any renderer reads them.
      addGuide: (axis, position) =>
        mutate((state) => {
          const doc = structuredClone(state.doc);
          const out = doc.outputs[state.currentOutput] as any;
          if (!out) return {};
          const guides = out.guides || { x: [], y: [] };
          out.guides = { ...guides, [axis]: [...guides[axis], position] };
          return { doc, isDirty: true };
        }),

      moveGuide: (axis, index, position) =>
        mutate((state) => {
          const doc = structuredClone(state.doc);
          const out = doc.outputs[state.currentOutput] as any;
          const guides = out?.guides;
          if (!guides?.[axis] || index < 0 || index >= guides[axis].length) return {};
          out.guides = {
            ...guides,
            [axis]:
              position === null
                ? guides[axis].filter((_: number, i: number) => i !== index)
                : guides[axis].map((g: number, i: number) => (i === index ? position : g)),
          };
          return { doc, isDirty: true };
        }),

      clearGuides: () =>
        mutate((state) => {
          const doc = structuredClone(state.doc);
          const out = doc.outputs[state.currentOutput] as any;
          if (!out) return {};
          out.guides = { x: [], y: [] };
          return { doc, isDirty: true };
        }),
      requestFit: () => mutate({ fitNonce: get().fitNonce + 1 }),
      setActiveTool: (toolId) => {
        const t = getTool(toolId);
        if (!t || t.pending) return;
        const railGroup = railGroupOfTool(toolId);
        mutate({
          activeTool: toolId,
          lastToolPerGroup: {
            ...get().lastToolPerGroup,
            [t.group]: toolId,
            ...(railGroup ? { [railMemoryKey(railGroup.id)]: toolId } : {}),
          },
        });
      },
      setToolOption: (toolId, key, value) =>
        mutate({
          toolOptions: {
            ...get().toolOptions,
            [toolId]: { ...(get().toolOptions[toolId] || {}), [key]: value },
          },
        }),

      requestGenerate: (kind) => mutate({ generateRequest: kind }),

      setMaskTarget: (id) => mutate({ maskTargetId: id }),

      setSelection: (mask) => {
        const previous = get().selection;
        mutate({
          selection: mask,
          // Only a real selection is worth restoring; clearing an already-empty
          // one must not wipe what Reselect had to offer.
          lastSelection: previous ?? get().lastSelection,
        });
      },

      beginGesture: () => {
        if (get().gestureDepth === 0) set({ gestureDepth: 1 });
      },
      endGesture: () => {
        if (get().gestureDepth !== 0) set({ gestureDepth: 0 });
      },

      pushHistory: (label) => {
        get().clearElementPreview();
        const { doc, history, historyLabels, historyIndex, savedHistoryIndex, isDirty } = get();
        // Documents are immutable snapshots: every store edit replaces the
        // affected doc/output/element objects, so unchanged branches are shared.
        //
        // A continuous control can end a gesture back at the value the cursor
        // already holds — a stop dragged away and released at its original
        // offset, or the already-active gradient type clicked again. The write
        // itself is accepted (it is a real document object with identical
        // values), but the snapshot matches `history[historyIndex]`, so pushing
        // it would leave an Undo that changes nothing. Shared branches keep this
        // comparison proportional to what the gesture replaced, not to the
        // document, and it never serializes (history stays reference-based).
        //
        // Adopt the live doc as the cursor snapshot in place instead of
        // returning silently: `doc === history[historyIndex]` is the invariant
        // `markSaved` and the remove-format Undo rely on, and the values are
        // already identical. This keeps the history ARRAY identity (paid async
        // result guards depend on it) and adds no entry.
        if (structurallyEqual(history[historyIndex], doc)) {
          if (history[historyIndex] !== doc) {
            history[historyIndex] = doc;
            set({ history });
          }
          return;
        }
        const newHistory = history.slice(0, historyIndex + 1);
        const newLabels = historyLabels.slice(0, historyIndex + 1);
        newHistory.push(doc);
        newLabels.push(label || 'edit');
        let savedIdx = savedHistoryIndex > historyIndex ? -1 : savedHistoryIndex;
        if (newHistory.length > 50) {
          newHistory.shift();
          newLabels.shift();
          savedIdx = savedIdx >= 0 ? savedIdx - 1 : -1;
        }
        if (!isDirty && history[historyIndex] !== doc) savedIdx = newHistory.length - 1;
        set({
          history: newHistory,
          historyLabels: newLabels,
          historyIndex: newHistory.length - 1,
          savedHistoryIndex: savedIdx,
        });
      },

      jumpToHistory: (index) => {
        const {
          history, historyIndex, savedHistoryIndex, currentOutput, currentPage, doc,
          selectedClip, selectedClips,
        } = get();
        if (index < 0 || index >= history.length || index === historyIndex) return;
        get().clearElementPreview();
        const nextDoc = history[index];
        const clampedOutput = Math.max(0, Math.min(currentOutput, (nextDoc.outputs?.length ?? 1) - 1));
        rawSet({
          doc: nextDoc,
          historyIndex: index,
          selectedIds: [],
          ...reconcileClipSelection(nextDoc, clampedOutput, selectedClip, selectedClips),
          isDirty: index !== savedHistoryIndex,
          currentOutput: clampedOutput,
          currentPage: currentPageAfterHistory(
            doc.outputs[currentOutput],
            currentPage,
            nextDoc.outputs[clampedOutput]
          ),
        });
        // The restored `src` is now the truth for every raster layer — the
        // live paint buffers have to catch up or the canvas keeps showing the
        // pixels undo just reverted.
        reconcileBuffersWithDoc(nextDoc);
      },

      undo: () => {
        const {
          historyIndex, history, savedHistoryIndex, currentOutput, currentPage, doc,
          selectedClip, selectedClips,
        } = get();
        if (historyIndex <= 0) return;
        get().clearElementPreview();
        const newIndex = historyIndex - 1;
        const nextDoc = history[newIndex];
        const clampedOutput = Math.max(0, Math.min(currentOutput, (nextDoc.outputs?.length ?? 1) - 1));
        rawSet({
          doc: nextDoc,
          historyIndex: newIndex,
          selectedIds: [],
          ...reconcileClipSelection(nextDoc, clampedOutput, selectedClip, selectedClips),
          isDirty: newIndex !== savedHistoryIndex,
          currentOutput: clampedOutput,
          currentPage: currentPageAfterHistory(
            doc.outputs[currentOutput],
            currentPage,
            nextDoc.outputs[clampedOutput]
          ),
        });
        reconcileBuffersWithDoc(nextDoc);
      },

      redo: () => {
        const {
          historyIndex, history, savedHistoryIndex, currentOutput, currentPage, doc,
          selectedClip, selectedClips,
        } = get();
        if (historyIndex >= history.length - 1) return;
        get().clearElementPreview();
        const newIndex = historyIndex + 1;
        const nextDoc = history[newIndex];
        const clampedOutput = Math.max(0, Math.min(currentOutput, (nextDoc.outputs?.length ?? 1) - 1));
        rawSet({
          doc: nextDoc,
          historyIndex: newIndex,
          selectedIds: [],
          ...reconcileClipSelection(nextDoc, clampedOutput, selectedClip, selectedClips),
          isDirty: newIndex !== savedHistoryIndex,
          currentOutput: clampedOutput,
          currentPage: currentPageAfterHistory(
            doc.outputs[currentOutput],
            currentPage,
            nextDoc.outputs[clampedOutput]
          ),
        });
        reconcileBuffersWithDoc(nextDoc);
      },

      markSaved: (updatedAt) => {
        const { doc, history, historyIndex } = get();
        set({
          isDirty: false,
          isSaving: false,
          saveFailed: false,
          saveRetryPaused: false,
          lastSaved: updatedAt ? new Date(updatedAt) : new Date(),
          designUpdatedAt: updatedAt ?? get().designUpdatedAt,
          savedHistoryIndex: history[historyIndex] === doc ? historyIndex : -1,
        });
      },
      setDesignUpdatedAt: (updatedAt) => set({
        designUpdatedAt: updatedAt,
        lastSaved: updatedAt ? new Date(updatedAt) : null,
      }),
      setSaving: (saving) => set({ isSaving: saving }),
      setSaveFailed: (failed) => set({ saveFailed: failed }),
      setSaveRetryPaused: (paused) => set({ saveRetryPaused: paused }),

      reset: (w, h) => {
        get().clearElementPreview();
        const newDoc = createEmptyDoc(w, h);
        // Every live paint buffer belongs to the document being discarded.
        disposeAllBuffers();
        rawSet({
          doc: newDoc, selectedIds: [], currentOutput: 0, currentPage: 0, zoom: 1, viewportX: 0, viewportY: 0,
          // Ask the canvas to fit. Bumped here rather than at the call sites so
          // every route into a new document gets it — there are four.
          fitNonce: get().fitNonce + 1,
          history: [newDoc], historyLabels: ['new'], historyIndex: 0, savedHistoryIndex: 0,
          designId: null, designSession: get().designSession + 1, designTemplateId: null, templateId: null,
          batchId: null, batchName: null,
          designName: defaultDesignName(newDoc.outputs[0]?.name || ''), designFolder: null, isUserNamed: false, isDirty: false, isSaving: false, lastSaved: null, designUpdatedAt: null, saveFailed: false, saveRetryPaused: false,
          editFormatOnly: false,
          brandEnforcement: false,
          brandAdminOverride: false,
          playheadMs: 0,
          gestureDepth: 0,
          selectedClip: null,
          motionPathRecording: null,
          motionPathPointIndex: null,
          selectedClips: [],
          linkedUpdateFlash: {},
          elementMutationNotice: null,
          assistantSuggestions: {},
        });
      },

      loadDesign: (doc, id, name, templateId = null, batch = null, metadata) => {
        get().clearElementPreview();
        const migrated = migrateDoc(doc);
        // Buffers from the previously open design would otherwise live (and
        // paint over matching ids) for the tab's lifetime.
        disposeAllBuffers();
        rawSet({
          doc: migrated, designId: id, designSession: get().designSession + 1, designName: name,
          templateId, designTemplateId: templateId,
          batchId: batch?.id || null, batchName: batch?.name || null,
          designFolder: metadata?.folder || null,
          isUserNamed: metadata?.isUserNamed ?? false,
          lastSaved: metadata?.updatedAt ? new Date(metadata.updatedAt) : null,
          designUpdatedAt: metadata?.updatedAt ?? null,
          selectedIds: [], currentOutput: 0, currentPage: 0,
          // The zoom and viewport belonged to whatever was open before. Reset
          // them and ask for a fit: leaving a stale zoom on screen for a frame
          // before the fit lands reads as a flash.
          zoom: 1, viewportX: 0, viewportY: 0,
          fitNonce: get().fitNonce + 1,
          history: [migrated], historyLabels: ['open'], historyIndex: 0, savedHistoryIndex: 0, isDirty: false,
          // A paused/failed autosave belonged to the previous design.
          saveFailed: false, saveRetryPaused: false,
          playheadMs: 0,
          gestureDepth: 0,
          selectedClip: null,
          motionPathRecording: null,
          motionPathPointIndex: null,
          selectedClips: [],
          linkedUpdateFlash: {},
          elementMutationNotice: null,
          brandAdminOverride: false,
          assistantSuggestions: {},
        });
      },

      // --- Video mode actions ---

      addTrack: (outputIndex, type) => {
        const { doc } = get();
        const vo = doc.outputs[outputIndex] as VideoOutput | undefined;
        if (!vo || doc.mode !== 'video' || isOutputFrozen(vo)) return;
        if (vo.tracks.length >= MAX_TRACKS) return;
        const updated: VideoOutput = {
          ...vo,
          tracks: [...vo.tracks, { id: genId(), type, clips: [] }],
        };
        const outs = [...doc.outputs];
        outs[outputIndex] = updated;
        mutate({ doc: { ...doc, outputs: outs }, isDirty: true });
        get().pushHistory('add_track');
      },

      removeTrack: (outputIndex, trackId) => {
        const { doc } = get();
        const vo = doc.outputs[outputIndex] as VideoOutput | undefined;
        if (!vo || doc.mode !== 'video' || isOutputFrozen(vo)) return;
        const updated: VideoOutput = {
          ...vo,
          tracks: vo.tracks.filter((t) => t.id !== trackId),
        };
        const outs = [...doc.outputs];
        outs[outputIndex] = updated;
        mutate({ doc: { ...doc, outputs: outs }, isDirty: true });
        get().pushHistory('delete_track');
      },

      applyMagicGrabClip: (target, background, subject) => {
        const { doc } = get();
        const vo = doc.outputs[target.outputIndex] as VideoOutput | undefined;
        if (!vo || doc.mode !== 'video' || isOutputFrozen(vo)) return false;
        const trackIndex = vo.tracks.findIndex((track) => track.id === target.trackId);
        if (trackIndex < 0 || vo.tracks.length >= MAX_TRACKS) return false;
        const track = vo.tracks[trackIndex];
        if (track.locked) return false;
        const clipIndex = track.clips.findIndex((clip) => clip.id === target.clipId);
        if (clipIndex < 0) return false;
        const subjectId = subject.id || genId();
        const subjectTrackId = genId();
        const clips = [...track.clips];
        clips.splice(clipIndex, 1, background);
        const tracks = [...vo.tracks];
        tracks[trackIndex] = { ...track, clips };
        tracks.splice(trackIndex + 1, 0, {
          id: subjectTrackId,
          type: 'image',
          clips: [{ ...subject, id: subjectId, originId: subject.originId || genId() }],
        });
        const outs = [...doc.outputs];
        outs[target.outputIndex] = { ...vo, tracks };
        mutate({
          doc: { ...doc, outputs: outs },
          isDirty: true,
          selectedClip: { outputIndex: target.outputIndex, trackId: subjectTrackId, clipId: subjectId },
          selectedClips: [{ trackId: subjectTrackId, clipId: subjectId }],
          selectedIds: [],
        });
        get().pushHistory('magic_grab');
        return true;
      },

      addClip: (outputIndex, trackId, clip) => {
        const { doc } = get();
        const vo = doc.outputs[outputIndex] as VideoOutput | undefined;
        if (!vo || doc.mode !== 'video' || isOutputFrozen(vo)) return;
        // Explicit duration cap: reject clips that would exceed the output duration.
        const startMs = Math.max(0, clip.startMs ?? 0);
        const endMs = Math.max(startMs + 100, clip.endMs ?? startMs + 1000);
        if (endMs > vo.durationMs || startMs >= vo.durationMs) {
          return;
        }
        const newClip = { ...clip, id: clip.id || genId(), startMs, endMs };
        const trackType = vo.tracks.find((track) => track.id === trackId)?.type;
        const updated: VideoOutput = {
          ...vo,
          tracks: vo.tracks.map((t) =>
            t.id === trackId ? { ...t, clips: [...t.clips, newClip] } : t
          ),
        };
        const outs = [...doc.outputs];
        outs[outputIndex] = updated;
        mutate({ doc: withLoopAnimationVersion(withTextStrokeVersion({ ...doc, outputs: outs }, newClip), newClip), isDirty: true });
        get().pushHistory(clipCreationHistoryLabel(trackType));
      },

      removeClip: (outputIndex, trackId, clipId) => {
        get().removeClips(outputIndex, [{ trackId, clipId }]);
      },

      moveClips: (outputIndex, moves, opts) => {
        const { doc, selectedClip, selectedClips } = get();
        const vo = doc.outputs[outputIndex] as VideoOutput | undefined;
        if (!vo || doc.mode !== 'video' || isOutputFrozen(vo) || !moves.length) return false;

        let tracks = vo.tracks;
        let newTrackId: string | null = null;
        if (opts?.newTrackType) {
          if (tracks.length >= MAX_TRACKS) return false;
          newTrackId = genId();
          tracks = [...tracks, { id: newTrackId, type: opts.newTrackType, clips: [] }];
        }

        const byId = new Map(tracks.map((t) => [t.id, t] as const));
        const pending: { clip: VideoClip; from: VideoTrack; to: VideoTrack; startMs: number; endMs: number }[] = [];
        for (const m of moves) {
          const from = byId.get(m.trackId);
          const to = byId.get(m.toTrackId ?? newTrackId ?? '');
          const clip = from?.clips.find((c) => c.id === m.clipId);
          if (!from || !to || !clip || to.locked) return false;
          // Same-type only — canDropClipOnTrack lives in clip-geometry.ts and
          // is inlined here to keep the store free of a module cycle.
          if (from.type !== to.type) return false;
          const freezeAtMs = Math.max(0, clip.freezeAtMs ?? 0);
          if (
            m.startMs < 0 ||
            m.endMs <= m.startMs ||
            m.endMs + freezeAtMs > vo.durationMs
          ) {
            return false;
          }
          pending.push({ clip, from, to, startMs: m.startMs, endMs: m.endMs });
        }

        const moving = new Set(moves.map((m) => `${m.trackId}:${m.clipId}`));
        const updated: VideoOutput = {
          ...vo,
          tracks: tracks.map((t) => {
            const kept = t.clips.filter((c) => !moving.has(`${t.id}:${c.id}`));
            const incoming = pending
              .filter((p) => p.to.id === t.id)
              .map((p) => ({ ...p.clip, startMs: p.startMs, endMs: p.endMs }));
            return kept.length === t.clips.length && !incoming.length
              ? t
              : { ...t, clips: [...kept, ...incoming] };
          }),
        };
        const outs = [...doc.outputs];
        outs[outputIndex] = updated;

        // Selection refs follow each clip to its new track.
        const retarget = (r: { trackId: string; clipId: string }) => {
          const mv = moves.find((m) => m.trackId === r.trackId && m.clipId === r.clipId);
          return mv ? { ...r, trackId: mv.toTrackId ?? newTrackId! } : r;
        };
        mutate({
          doc: { ...doc, outputs: outs },
          isDirty: true,
          selectedClips: selectedClips.map(retarget),
          selectedClip:
            selectedClip && selectedClip.outputIndex === outputIndex
              ? { ...selectedClip, ...retarget(selectedClip) }
              : selectedClip,
        });
        get().pushHistory('move_clip');
        return true;
      },

      arrangeVideoClips: (outputIndex, refs, direction) => {
        const { doc, selectedClip } = get();
        const vo = doc.outputs[outputIndex] as VideoOutput | undefined;
        if (!vo || doc.mode !== 'video') return 'unknown-clip';
        if (isOutputFrozen(vo)) return 'frozen';

        // Groups and transition pairs can pull each other in, so expand both until stable.
        let expanded = expandClipRefs(vo, refs);
        for (;;) {
          const next = expandClipRefs(vo, expandClipArrangementRefs(vo, expanded));
          if (next.length === expanded.length) break;
          expanded = next;
        }
        const planned = planClipArrangement(vo, expanded, direction, genId);
        if (planned.status !== 'ok') return planned.status;

        const destinations = new Map(
          planned.moves.map((move) => [`${move.trackId}:${move.clipId}`, move.toTrackId] as const)
        );
        const retarget = (ref: { trackId: string; clipId: string }) => ({
          ...ref,
          trackId: destinations.get(`${ref.trackId}:${ref.clipId}`) ?? ref.trackId,
        });
        const outputs = [...doc.outputs];
        outputs[outputIndex] = { ...vo, tracks: planned.tracks };
        const accepted = mutate({
          doc: { ...doc, outputs },
          isDirty: true,
          selectedClips: expanded.map(retarget),
          selectedClip: selectedClip && selectedClip.outputIndex === outputIndex
            ? { ...selectedClip, ...retarget(selectedClip) }
            : selectedClip,
        });
        if (!accepted) return 'frozen';

        const labels: Record<ClipArrangementDirection, string> = {
          front: 'bring_clip_to_front',
          forward: 'bring_clip_forward',
          backward: 'send_clip_backward',
          back: 'send_clip_to_back',
        };
        get().pushHistory(labels[direction]);
        return 'ok';
      },

      removeClips: (outputIndex, refs) => {
        const { doc, selectedClip, selectedClips } = get();
        const vo = doc.outputs[outputIndex] as VideoOutput | undefined;
        if (!vo || doc.mode !== 'video' || isOutputFrozen(vo) || !refs.length) return;
        // Clips on locked tracks refuse deletion — filter them out before the
        // doomed-set is built (drag/trim are blocked at the gesture level).
        const lockedTracks = new Set(vo.tracks.filter((t) => t.locked).map((t) => t.id));
        const editable = refs.filter((r) => !lockedTracks.has(r.trackId));
        if (!editable.length) return;
        const doomed = new Set(editable.map((r) => `${r.trackId}:${r.clipId}`));
        const isDoomed = (trackId: string, clipId: string) => doomed.has(`${trackId}:${clipId}`);
        const updated: VideoOutput = {
          ...vo,
          tracks: vo.tracks.map((t) => ({
            ...t,
            clips: t.clips.filter((c) => !isDoomed(t.id, c.id)),
          })),
        };
        const outs = [...doc.outputs];
        outs[outputIndex] = updated;
        const nextSelected = selectedClips.filter((c) => !isDoomed(c.trackId, c.clipId));
        const wasPrimary = selectedClip && isDoomed(selectedClip.trackId, selectedClip.clipId);
        mutate({
          doc: { ...doc, outputs: outs },
          isDirty: true,
          selectedClips: nextSelected,
          selectedClip: wasPrimary
            ? nextSelected.length
              ? { outputIndex, trackId: nextSelected[nextSelected.length - 1].trackId, clipId: nextSelected[nextSelected.length - 1].clipId }
              : null
            : selectedClip,
        });
        get().pushHistory(editable.length === 1 ? 'delete_clip' : 'delete_clips');
      },

      updateClip: (outputIndex, trackId, clipId, updates) => {
        if (get().updateClipSilent(outputIndex, trackId, clipId, updates)) {
          get().pushHistory(clipPatchHistoryLabel(updates));
        }
      },

      canWriteClip: (outputIndex, trackId, clipId) =>
        !!resolveClipWriteTarget(get().doc, outputIndex, trackId, clipId),

      // Returns whether the write landed — a rejected update (unknown clip,
      // locked track, degenerate timing) must not become an empty undo step.
      updateClipSilent: (outputIndex, trackId, clipId, updates) => {
        const { doc, editFormatOnly, linkedUpdateFlash } = get();
        // A locked track protects its clips from every mutation path, not just
        // the timeline drag/trim gesture. The Inspector keeps rendering values
        // but its writes funnel through here, so reject them without touching
        // the doc (and therefore without history or autosave).
        const target = resolveClipWriteTarget(doc, outputIndex, trackId, clipId);
        if (!target) return false;
        const { output: vo, track, clip } = target;
        let patched = updates.src !== undefined && updates.qr === undefined
          ? { ...updates, qr: undefined }
          : updates;
        // The range check applies only when timing is actually being edited —
        // a clip left out of bounds by a duration shrink must stay editable
        // (filters, scale, position…), or the whole inspector goes dead.
        // In-range edits clamp rather than reject, so a drag past the end
        // lands at the boundary instead of doing nothing.
        const timingEdited = updates.startMs !== undefined || updates.endMs !== undefined;
        const freezeEdited = Object.prototype.hasOwnProperty.call(updates, 'freezeAtMs');
        if (timingEdited) {
          // A freeze written in the same update is the value the timing must
          // reserve room for; otherwise the clip's current freeze still applies.
          // An explicit `freezeAtMs: undefined` clears it before the base end is
          // clamped, so clearing a freeze can also extend the clip in one edit.
          const freezeAtMs = freezeEdited
            ? Math.max(0, updates.freezeAtMs ?? 0)
            : Math.max(0, clip.freezeAtMs ?? 0);
          // The freeze tail is visible content: the BASE end must leave room
          // for it inside the composition. A move that would overflow is
          // shifted back as a whole (keeping its duration); an edge trim is
          // clamped at the last base position the tail still fits.
          const maxBaseEnd = vo.durationMs - freezeAtMs;
          let nextStart = Math.max(0, Math.min(vo.durationMs, updates.startMs ?? clip.startMs));
          let nextEnd = Math.max(0, Math.min(vo.durationMs, updates.endMs ?? clip.endMs));
          if (nextEnd > maxBaseEnd) {
            const movesBaseInterval =
              updates.startMs !== undefined &&
              updates.endMs !== undefined &&
              updates.endMs - updates.startMs === clip.endMs - clip.startMs;
            if (movesBaseInterval) {
              const baseDuration = clip.endMs - clip.startMs;
              nextStart = Math.max(0, Math.min(nextStart, maxBaseEnd - baseDuration));
              nextEnd = Math.min(nextStart + baseDuration, maxBaseEnd);
            } else {
              nextEnd = maxBaseEnd;
            }
          }
          // A zero/negative-length clip is the one timing state still rejected.
          if (nextEnd <= nextStart) return false;
          // Both ends are written back clamped: editing the timing of a clip
          // whose other end was left out of bounds (duration shrink) heals it
          // instead of failing on the stale value forever.
          patched = { ...patched, startMs: nextStart, endMs: nextEnd };
          const previousDuration = clip.endMs - clip.startMs;
          const nextDuration = nextEnd - nextStart;
          if (
            previousDuration !== nextDuration && clip.motionPath &&
            patched.motionPath === undefined
          ) {
            patched = {
              ...patched,
              motionPath: rescaleMotionPathTimes(clip.motionPath, previousDuration, nextDuration),
            };
          }
          if (previousDuration !== nextDuration && clip.keyframes?.length) {
            const textClip = track.type === 'text' || track.type === 'caption';
            const presetName = matchTextAnimationPreset(
              clip.keyframes,
              clip.x ?? 0,
              clip.y ?? 0,
              clip.rotation ?? 0,
              clip.textReveal,
              clip.width ?? 1,
              clip.height ?? 1,
              previousDuration,
              clip.fontSize ?? 16,
              textClip,
              'exit'
            );
            const preset = TEXT_ANIMATION_PRESETS.find(
              (candidate) => candidate.name === presetName && candidate.category === 'exit'
            );
            if (preset) {
              patched = {
                ...patched,
                keyframes: buildTextAnimationUpdate(
                  preset,
                  { ...clip, startMs: nextStart, endMs: nextEnd },
                  textClip,
                  previousDuration
                ).keyframes,
              };
            }
          }
        }
        // Clamp only when the update writes the freeze field. Timeline drags
        // edit start/end on every pointer move and resolve collisions at the
        // drop, so re-clamping an existing freeze per tick would shrink and
        // lose it mid-drag — a later position could not restore it.
        if (freezeEdited) {
          const boundedFreezeAtMs = clampFreezeAtMs(
            Math.max(0, updates.freezeAtMs ?? 0),
            { id: clip.id, endMs: patched.endMs ?? clip.endMs },
            track.clips,
            vo.durationMs
          );
          patched = {
            ...patched,
            freezeAtMs: boundedFreezeAtMs > 0 ? boundedFreezeAtMs : undefined,
          };
        }
        // Linked-by-default across video variants: content/style updates
        // propagate to same-originId clips on the other outputs; geometry and
        // timing stay local (VIDEO_CLIP_LOCAL_KEYS), like the image path.
        const { outputs, affected } = applyLinkedVideoClip(
          doc,
          outputIndex,
          trackId,
          clipId,
          patched,
          editFormatOnly
        );
        const nextDoc = withLoopAnimationVersion(
          withMotionPathVersion(
            withTextStrokeVersion({ ...doc, outputs }, patched),
            patched
          ),
          patched
        );
        if (affected.length) {
          const now = Date.now();
          const nextFlash: Record<number, number> = { ...linkedUpdateFlash };
          affected.forEach((i) => (nextFlash[i] = now));
          mutate({ doc: nextDoc, isDirty: true, linkedUpdateFlash: nextFlash });
          return true;
        }
        mutate({ doc: nextDoc, isDirty: true });
        return true;
      },

      setVideoDuration: (outputIndex, durationMs) => {
        const { doc } = get();
        const vo = doc.outputs[outputIndex] as VideoOutput | undefined;
        if (!vo || doc.mode !== 'video' || isOutputFrozen(vo)) return;
        const clamped = Math.max(1000, Math.min(MAX_VIDEO_DURATION_MS, durationMs));
        const updated: VideoOutput = { ...vo, durationMs: clamped };
        const outs = [...doc.outputs];
        outs[outputIndex] = updated;
        mutate({ doc: { ...doc, outputs: outs }, isDirty: true });
        get().pushHistory('change_video_duration');
      },

      splitClip: (outputIndex, trackId, clipId, atMs) => {
        const { doc } = get();
        const vo = doc.outputs[outputIndex] as VideoOutput | undefined;
        if (!vo || doc.mode !== 'video' || isOutputFrozen(vo) || !canSplitClipAt(vo, trackId, clipId, atMs)) return;
        let resultingClipId: string | null = null;
        const updated: VideoOutput = {
          ...vo,
          tracks: vo.tracks.map((t) => {
            if (t.id !== trackId) return t;
            const idx = t.clips.findIndex((c) => c.id === clipId);
            if (idx < 0) return t;
            const original = t.clips[idx];
            const splitPoint = atMs;
            // A ramped clip also splits its CURVE at the cut: each side keeps
            // the points for the source window it plays, re-based to its own
            // start. Both ramped and constant-speed clips split their trim-in
            // through the same forward/reverse source mapping.
            const cutOffsetMs = splitPoint - original.startMs;
            const sourceSplit = splitSourceForClip(original, cutOffsetMs);
            const curveSplit = splitSpeedCurveForClip(original, cutOffsetMs);
            const motionSplit = splitMotionPath(
              original.motionPath,
              cutOffsetMs,
              original.endMs - original.startMs
            );
            // Clip-relative animation, timed text and beats must be divided at
            // the cut. Destructure the originals out so the spread cannot copy
            // them back onto each half. Transitions are partitioned separately
            // so their durations clamp to the shortened external edges.
            const {
              fadeInMs: _fadeInMs,
              fadeOutMs: _fadeOutMs,
              keyframes: _keyframes,
              transitionIn: _transitionIn,
              transitionOut: _transitionOut,
              textReveal: _textReveal,
              words: _words,
              wordsOffsetMs: _wordsOffsetMs,
              beats: _beats,
              ...baseClip
            } = original;
            const animationSplit = splitClipAnimation(original, cutOffsetMs);
            const transitions = splitClipTransitions(original, splitPoint);
            const first: VideoClip = {
              ...baseClip,
              ...animationSplit.first,
              id: genId(),
              endMs: splitPoint,
              // The freeze tail hangs off the clip's end, so it belongs to the
              // SECOND half only. Copying it onto the first half would extend
              // its effective end past the cut and overlap the two halves with
              // a duplicated hold (one authored hold becomes two).
              freezeAtMs: undefined,
              motionPath: motionSplit.first,
              trimInMs: sourceSplit.first.trimInMs,
              ...(curveSplit ? { speedCurve: curveSplit.first.speedCurve } : {}),
              ...transitions.first,
            };
            const second: VideoClip = {
              ...baseClip,
              ...animationSplit.second,
              id: genId(),
              startMs: splitPoint,
              // Only the first half keeps the generating job's id; collaboration
              // dedupes landed clips per job id, so the copy must not collide.
              jobId: undefined,
              motionPath: motionSplit.second,
              trimInMs: sourceSplit.second.trimInMs,
              ...(curveSplit ? { speedCurve: curveSplit.second.speedCurve } : {}),
              ...transitions.second,
            };
            resultingClipId = second.id;
            const clips = [...t.clips];
            clips.splice(idx, 1, first, second);
            return { ...t, clips };
          }),
        };
        if (!resultingClipId) return;
        const outs = [...doc.outputs];
        outs[outputIndex] = updated;
        mutate({
          doc: { ...doc, outputs: outs },
          isDirty: true,
          selectedClip: { outputIndex, trackId, clipId: resultingClipId },
          selectedClips: [{ trackId, clipId: resultingClipId }],
        });
        get().pushHistory('split_clip');
      },

      setMode: (mode) => {
        const { doc } = get();
        if (doc.mode === mode || doc.outputs.some(isOutputFrozen)) return;
        if (mode === 'video') {
          const source = doc.outputs[0] as DesignerOutput;
          const trackId = genId();
          const preset = CHANNEL_PRESETS.find((p) => p.id === source.formatId);
          const vo: VideoOutput = {
            id: genId(),
            formatId: source.formatId,
            name: source.name,
            width: source.width,
            height: source.height,
            fps: preset?.fps ?? 30,
            // Hard cap only — the mode flip starts the timeline at 10 s unless
            // the preset's maxDurationMs is tighter.
            durationMs: Math.min(preset?.maxDurationMs ?? 10000, 10000),
            tracks: [{ id: trackId, type: 'video', clips: [] }],
          };
          mutate({ doc: { ...doc, mode: 'video', outputs: [vo] }, selectedIds: [], selectedClip: null, selectedClips: [], currentOutput: 0, currentPage: 0, isDirty: true });
        } else {
          const source = doc.outputs[0] as VideoOutput;
          const imgOut: DesignerOutput = {
            id: genId(),
            formatId: source.formatId,
            name: source.name,
            width: source.width,
            height: source.height,
            background: '#ffffff',
            children: [],
          };
          const nextDoc = { ...doc, mode: 'image' as const, outputs: [imgOut] };
          delete nextDoc.characterReferences;
          mutate({ doc: nextDoc, selectedIds: [], selectedClip: null, selectedClips: [], currentOutput: 0, currentPage: 0, isDirty: true });
        }
        get().pushHistory(mode === 'video' ? 'convert_to_video' : 'convert_to_image');
      },

      setPlayhead: (ms) => mutate({ playheadMs: ms }),

      startMotionPathRecording: (outputIndex, trackId, clipId) => {
        const { doc } = get();
        const output = doc.outputs[outputIndex] as VideoOutput | undefined;
        const track = output?.tracks.find((item) => item.id === trackId);
        const clip = track?.clips.find((item) => item.id === clipId);
        if (
          doc.mode !== 'video' || !output || isOutputFrozen(output) ||
          !track || track.locked || track.type === 'audio' || !clip
        ) return false;
        set({
          motionPathRecording: {
            outputIndex,
            trackId,
            clipId,
            startedAtMs: Date.now(),
            originalPath: clip.motionPath,
          },
          motionPathPointIndex: 0,
        });
        get().setSelectedClip({ outputIndex, trackId, clipId });
        get().setSelectedClips([{ trackId, clipId }], { trackId, clipId });
        get().setPlayhead(clip.startMs);
        return true;
      },

      cancelMotionPathRecording: () => {
        const recording = get().motionPathRecording;
        if (!recording) return;
        const output = get().doc.outputs[recording.outputIndex] as VideoOutput | undefined;
        const clip = output?.tracks.find((track) => track.id === recording.trackId)?.clips
          .find((item) => item.id === recording.clipId);
        if (clip && clip.motionPath !== recording.originalPath) {
          get().updateClipSilent(
            recording.outputIndex,
            recording.trackId,
            recording.clipId,
            { motionPath: recording.originalPath }
          );
        }
        set({ motionPathRecording: null, motionPathPointIndex: null });
      },

      finishMotionPathRecording: () => set({ motionPathRecording: null, motionPathPointIndex: null }),

      setMotionPathPointIndex: (index) => set({ motionPathPointIndex: index }),

      setIsPlaying: (playing) => mutate({ isPlaying: playing }),

      setSelectedClip: (clip) => {
        if (!clip) {
          mutate({ selectedClip: null, selectedClips: [], selectedIds: [] });
          return;
        }
        const vo = get().doc.outputs[clip.outputIndex] as VideoOutput | undefined;
        const selectedClips = vo
          ? groupRefsForClip(vo, clip.trackId, clip.clipId)
          : [{ trackId: clip.trackId, clipId: clip.clipId }];
        mutate({ selectedClip: clip, selectedClips, selectedIds: [] });
      },

      setSelectedClips: (clips, primary) => {
        const { selectedClip, currentOutput } = get();
        const requestedPrimary = primary && clips.some(
          (clip) => clip.trackId === primary.trackId && clip.clipId === primary.clipId
        );
        const primarySurvives =
          selectedClip &&
          clips.some((c) => c.trackId === selectedClip.trackId && c.clipId === selectedClip.clipId);
        mutate({
          selectedClips: clips,
          selectedClip: requestedPrimary
            ? { outputIndex: currentOutput, ...primary }
            : primarySurvives
            ? selectedClip
            : clips.length
            ? { outputIndex: currentOutput, trackId: clips[0].trackId, clipId: clips[0].clipId }
            : null,
        });
      },

      toggleClipSelection: (trackId, clipId) => {
        const { doc, selectedClips, currentOutput } = get();
        const vo = doc.outputs[currentOutput] as VideoOutput | undefined;
        if (!vo) return;
        const members = groupRefsForClip(vo, trackId, clipId);
        const adding = !members.every((member) =>
          selectedClips.some(
            (ref) => ref.trackId === member.trackId && ref.clipId === member.clipId
          )
        );
        get().setSelectedClips(
          toggleClipRefs(selectedClips, members),
          adding ? { trackId, clipId } : undefined
        );
      },

      setTrackGain: (outputIndex, trackId, gain, commit = true) => {
        const { doc } = get();
        const vo = doc.outputs[outputIndex] as VideoOutput | undefined;
        if (!vo || doc.mode !== 'video' || isOutputFrozen(vo)) return;
        const updated: VideoOutput = {
          ...vo,
          tracks: vo.tracks.map((t) => t.id === trackId ? { ...t, gain: Math.max(0, Math.min(2, gain)) } : t),
        };
        const outs = [...doc.outputs];
        outs[outputIndex] = updated;
        mutate({ doc: { ...doc, outputs: outs }, isDirty: true });
        // Gain rides a range slider: the caller passes commit:false per tick
        // and pushes one history entry on release.
        if (commit) get().pushHistory();
      },

      setTrackAutoDuck: (outputIndex, trackId, autoDuck) => {
        const { doc } = get();
        const vo = doc.outputs[outputIndex] as VideoOutput | undefined;
        if (!vo || doc.mode !== 'video' || isOutputFrozen(vo)) return;
        const updated: VideoOutput = {
          ...vo,
          tracks: vo.tracks.map((t) => t.id === trackId ? { ...t, autoDuck } : t),
        };
        const outs = [...doc.outputs];
        outs[outputIndex] = updated;
        mutate({ doc: { ...doc, outputs: outs }, isDirty: true });
        get().pushHistory();
      },

      renameTrack: (outputIndex, trackId, name) => {
        const { doc } = get();
        const vo = doc.outputs[outputIndex] as VideoOutput | undefined;
        if (!vo || doc.mode !== 'video' || isOutputFrozen(vo)) return;
        const track = vo.tracks.find((t) => t.id === trackId);
        if (!track) return;
        const trimmed = name.trim();
        const nextName = trimmed || undefined;
        if ((track.name ?? undefined) === nextName) return;
        const updated: VideoOutput = {
          ...vo,
          // Clearing the name stores undefined (not '') so the label falls back
          // to the track type and the field stays absent from the saved doc.
          tracks: vo.tracks.map((t) => t.id === trackId ? { ...t, name: nextName } : t),
        };
        const outs = [...doc.outputs];
        outs[outputIndex] = updated;
        mutate({ doc: { ...doc, outputs: outs }, isDirty: true });
        get().pushHistory('rename_track');
      },

      setTrackMuted: (outputIndex, trackId, muted) => {
        const { doc } = get();
        const vo = doc.outputs[outputIndex] as VideoOutput | undefined;
        if (!vo || doc.mode !== 'video' || isOutputFrozen(vo)) return;
        const updated: VideoOutput = {
          ...vo,
          tracks: vo.tracks.map((t) => t.id === trackId ? { ...t, muted } : t),
        };
        const outs = [...doc.outputs];
        outs[outputIndex] = updated;
        mutate({ doc: { ...doc, outputs: outs }, isDirty: true });
        get().pushHistory(muted ? 'mute_track' : 'unmute_track');
      },

      setTrackLocked: (outputIndex, trackId, locked) => {
        const { doc } = get();
        const vo = doc.outputs[outputIndex] as VideoOutput | undefined;
        if (!vo || doc.mode !== 'video' || isOutputFrozen(vo)) return;
        const updated: VideoOutput = {
          ...vo,
          tracks: vo.tracks.map((t) => t.id === trackId ? { ...t, locked } : t),
        };
        const outs = [...doc.outputs];
        outs[outputIndex] = updated;
        mutate({ doc: { ...doc, outputs: outs }, isDirty: true });
        get().pushHistory(locked ? 'lock_track' : 'unlock_track');
      },

      setTrackHidden: (outputIndex, trackId, hidden) => {
        const { doc } = get();
        const vo = doc.outputs[outputIndex] as VideoOutput | undefined;
        if (!vo || doc.mode !== 'video' || isOutputFrozen(vo)) return;
        const updated: VideoOutput = {
          ...vo,
          tracks: vo.tracks.map((t) => t.id === trackId ? { ...t, hidden } : t),
        };
        const outs = [...doc.outputs];
        outs[outputIndex] = updated;
        mutate({ doc: { ...doc, outputs: outs }, isDirty: true });
        get().pushHistory(hidden ? 'hide_track' : 'show_track');
      },

      addMarker: (outputIndex, tMs, name) => {
        const { doc } = get();
        const vo = doc.outputs[outputIndex] as VideoOutput | undefined;
        if (!vo || doc.mode !== 'video' || isOutputFrozen(vo)) return null;
        const marker = {
          id: genId(),
          tMs: Math.max(0, Math.min(vo.durationMs, Math.round(tMs))),
          ...(name?.trim() ? { name: name.trim() } : {}),
        };
        const markers = [...(vo.markers || []), marker].sort((a, b) => a.tMs - b.tMs);
        const outs = [...doc.outputs];
        outs[outputIndex] = { ...vo, markers };
        mutate({ doc: { ...doc, outputs: outs }, isDirty: true });
        get().pushHistory('add_marker');
        return marker.id;
      },

      renameMarker: (outputIndex, markerId, name) => {
        const { doc } = get();
        const vo = doc.outputs[outputIndex] as VideoOutput | undefined;
        if (!vo || doc.mode !== 'video' || isOutputFrozen(vo)) return;
        const marker = vo.markers?.find((m) => m.id === markerId);
        if (!marker) return;
        const trimmed = name.trim();
        const nextName = trimmed || undefined;
        if ((marker.name ?? undefined) === nextName) return;
        const markers = (vo.markers ?? []).map((m) =>
          m.id === markerId ? { ...m, name: nextName } : m
        );
        const outs = [...doc.outputs];
        outs[outputIndex] = { ...vo, markers };
        mutate({ doc: { ...doc, outputs: outs }, isDirty: true });
        get().pushHistory('rename_marker');
      },

      removeMarker: (outputIndex, markerId) => {
        const { doc } = get();
        const vo = doc.outputs[outputIndex] as VideoOutput | undefined;
        if (!vo || doc.mode !== 'video' || isOutputFrozen(vo) || !vo.markers?.some((m) => m.id === markerId)) return;
        const markers = vo.markers.filter((m) => m.id !== markerId);
        const outs = [...doc.outputs];
        outs[outputIndex] = { ...vo, markers: markers.length ? markers : undefined };
        mutate({ doc: { ...doc, outputs: outs }, isDirty: true });
        get().pushHistory('delete_marker');
      },

      duplicateClip: (outputIndex, trackId, clipId) => {
        const { doc } = get();
        const vo = doc.outputs[outputIndex] as VideoOutput | undefined;
        if (!vo || doc.mode !== 'video' || isOutputFrozen(vo)) return null;
        const track = vo.tracks.find((t) => t.id === trackId);
        const source = track?.clips.find((c) => c.id === clipId);
        if (!track || !source || track.locked) return null;

        // Start at the source's VISUAL end (freeze extension included) so the
        // copy never overlaps the original's held frame.
        const duration = source.endMs - source.startMs;
        const startMs = source.endMs + (source.freezeAtMs || 0);
        // Extend the output when the copy would overflow, the way insert flows
        // do — but the MAX_VIDEO_DURATION_MS ceiling still applies; past it there is no room.
        const durationMs = Math.max(vo.durationMs, startMs + duration);
        if (durationMs > MAX_VIDEO_DURATION_MS || startMs >= durationMs) return null;
        const newClip: VideoClip = {
          ...source,
          id: genId(),
          groupId: source.groupId ? genId() : undefined,
          // A copy is a new clip, not another landing of the source's job:
          // keep it out of the per-job collaboration dedupe.
          jobId: undefined,
          startMs,
          endMs: startMs + duration,
          // A frozen hold is not part of the copy: duplicating a half-frozen
          // clip would otherwise paste a clip whose tail sits inside the new
          // duration bounds but reads as a longer freeze.
          freezeAtMs: undefined,
        };
        const updated: VideoOutput = {
          ...vo,
          durationMs,
          tracks: vo.tracks.map((t) =>
            t.id === trackId ? { ...t, clips: [...t.clips, newClip] } : t
          ),
        };
        const outs = [...doc.outputs];
        outs[outputIndex] = updated;
        // One history entry for the whole operation (duration extension +
        // insert) — a split setVideoDuration/addClip pair would undo in two
        // steps for a single user gesture.
        mutate({ doc: { ...doc, outputs: outs }, isDirty: true, selectedClip: { outputIndex, trackId, clipId: newClip.id }, selectedClips: [{ trackId, clipId: newClip.id }], selectedIds: [] });
        get().pushHistory('duplicate_clip');
        return newClip.id;
      },

      rippleDeleteClip: (outputIndex, trackId, clipId) => {
        const { doc, selectedClip, selectedClips } = get();
        const vo = doc.outputs[outputIndex] as VideoOutput | undefined;
        if (!vo || doc.mode !== 'video' || isOutputFrozen(vo)) return;
        const track = vo.tracks.find((t) => t.id === trackId);
        const clip = track?.clips.find((c) => c.id === clipId);
        // A locked track refuses deletion, same as removeClips/splitClip.
        if (!track || !clip || track.locked) return;

        // The gap a ripple closes is the clip's VISUAL length — a freeze hold
        // occupies timeline space past endMs and must collapse with the clip.
        const shift = clip.endMs + (clip.freezeAtMs || 0) - clip.startMs;
        const updated: VideoOutput = {
          ...vo,
          tracks: vo.tracks.map((t) => {
            if (t.id !== trackId) return t;
            return {
              ...t,
              clips: t.clips
                .filter((c) => c.id !== clipId)
                .map((c) => {
                  if (c.startMs < clip.startMs) return c;
                  // Clamped at 0: a successor parked near the head stops there
                  // rather than going negative; duration is preserved.
                  const startMs = Math.max(0, c.startMs - shift);
                  return { ...c, startMs, endMs: startMs + (c.endMs - c.startMs) };
                }),
            };
          }),
        };
        const outs = [...doc.outputs];
        outs[outputIndex] = updated;
        const nextSelected = selectedClips.filter((c) => !(c.trackId === trackId && c.clipId === clipId));
        const wasPrimary = selectedClip?.trackId === trackId && selectedClip?.clipId === clipId;
        mutate({
          doc: { ...doc, outputs: outs },
          isDirty: true,
          selectedClips: nextSelected,
          selectedClip: wasPrimary
            ? nextSelected.length
              ? { outputIndex, trackId: nextSelected[nextSelected.length - 1].trackId, clipId: nextSelected[nextSelected.length - 1].clipId }
              : null
            : selectedClip,
        });
        get().pushHistory('ripple_delete');
      },

      rippleDeleteClips: (outputIndex, refs) => {
        const { doc, selectedClip, selectedClips } = get();
        const vo = doc.outputs[outputIndex] as VideoOutput | undefined;
        if (!vo || doc.mode !== 'video' || isOutputFrozen(vo) || !refs.length) return;
        // Locked tracks refuse deletion, same as removeClips.
        const lockedTracks = new Set(vo.tracks.filter((t) => t.locked).map((t) => t.id));
        const editable = refs.filter((r) => !lockedTracks.has(r.trackId));
        if (!editable.length) return;
        const doomed = new Set(editable.map((r) => `${r.trackId}:${r.clipId}`));
        const isDoomed = (trackId: string, clipId: string) => doomed.has(`${trackId}:${clipId}`);
        const updated: VideoOutput = {
          ...vo,
          tracks: vo.tracks.map((t) => {
            const removed = t.clips
              .filter((c) => isDoomed(t.id, c.id))
              .sort((a, b) => a.startMs - b.startMs);
            if (!removed.length) return t;
            // A later clip closes the gap of every removed clip before it —
            // the same visual-length rule the single-clip ripple applies.
            const span = (c: VideoClip) => c.endMs + (c.freezeAtMs || 0) - c.startMs;
            return {
              ...t,
              clips: t.clips
                .filter((c) => !isDoomed(t.id, c.id))
                .map((c) => {
                  const shift = removed
                    .filter((r) => r.startMs <= c.startMs)
                    .reduce((sum, r) => sum + span(r), 0);
                  if (!shift) return c;
                  const startMs = Math.max(0, c.startMs - shift);
                  return { ...c, startMs, endMs: startMs + (c.endMs - c.startMs) };
                }),
            };
          }),
        };
        const outs = [...doc.outputs];
        outs[outputIndex] = updated;
        const nextSelected = selectedClips.filter((c) => !isDoomed(c.trackId, c.clipId));
        const wasPrimary = selectedClip && isDoomed(selectedClip.trackId, selectedClip.clipId);
        mutate({
          doc: { ...doc, outputs: outs },
          isDirty: true,
          selectedClips: nextSelected,
          selectedClip: wasPrimary
            ? nextSelected.length
              ? { outputIndex, trackId: nextSelected[nextSelected.length - 1].trackId, clipId: nextSelected[nextSelected.length - 1].clipId }
              : null
            : selectedClip,
        });
        get().pushHistory('ripple_delete');
      },

      copySelectedClips: () => {
        const { doc, currentOutput, selectedClips, selectedClip } = get();
        const vo = doc.outputs[currentOutput] as VideoOutput | undefined;
        if (!vo || doc.mode !== 'video') return;
        const refs = selectedClips.length
          ? selectedClips
          : selectedClip && selectedClip.outputIndex === currentOutput
          ? [{ trackId: selectedClip.trackId, clipId: selectedClip.clipId }]
          : [];
        const entries: { clip: VideoClip; trackId: string; trackType: VideoTrack['type'] }[] = [];
        for (const ref of refs) {
          const track = vo.tracks.find((t) => t.id === ref.trackId);
          const clip = track?.clips.find((c) => c.id === ref.clipId);
          if (track && clip) {
            entries.push({ clip: JSON.parse(JSON.stringify(clip)), trackId: track.id, trackType: track.type });
          }
        }
        if (entries.length) mutate({ clipClipboard: entries });
      },

      pasteClips: (atMs) => {
        const { doc, currentOutput, clipClipboard } = get();
        const vo = doc.outputs[currentOutput] as VideoOutput | undefined;
        if (!vo || doc.mode !== 'video' || isOutputFrozen(vo) || !clipClipboard.length) return;

        const anchor = Math.max(0, atMs);
        const earliest = Math.min(...clipClipboard.map((e) => e.clip.startMs));
        const offset = anchor - earliest;
        const placed = clipClipboard.map((e) => {
          const duration = e.clip.endMs - e.clip.startMs;
          const startMs = e.clip.startMs + offset;
          return { entry: e, startMs, endMs: startMs + duration, effectiveEnd: startMs + duration + (e.clip.freezeAtMs || 0) };
        });

        // Extend the output when the paste overflows, the way duplicateClip
        // does — the MAX_VIDEO_DURATION_MS ceiling still applies; clips past it are skipped.
        const durationMs = Math.min(MAX_VIDEO_DURATION_MS, Math.max(vo.durationMs, ...placed.map((p) => p.effectiveEnd)));
        const fits = placed.filter((p) => p.startMs < durationMs && p.effectiveEnd <= durationMs);
        if (!fits.length) return;

        const tracks = vo.tracks.map((t) => ({ ...t, clips: [...t.clips] }));
        const pastedRefs: { trackId: string; clipId: string }[] = [];
        const groupRemap = new Map<string, string>();
        for (const p of fits) {
          const track =
            tracks.find((t) => t.id === p.entry.trackId && !t.locked) ??
            tracks.find((t) => t.type === p.entry.trackType && !t.locked) ??
            (() => {
              if (tracks.length >= MAX_TRACKS) return undefined;
              const created = { id: genId(), type: p.entry.trackType, clips: [] as VideoClip[] };
              tracks.push(created);
              return created;
            })();
          if (!track) continue;
          const sourceGroupId = p.entry.clip.groupId;
          if (sourceGroupId && !groupRemap.has(sourceGroupId)) {
            groupRemap.set(sourceGroupId, genId());
          }
          const clip: VideoClip = {
            ...JSON.parse(JSON.stringify(p.entry.clip)),
            id: genId(),
            groupId: sourceGroupId ? groupRemap.get(sourceGroupId) : undefined,
            // A pasted clip is a new clip, not another landing of the source's
            // job: keep it out of the per-job collaboration dedupe.
            jobId: undefined,
            startMs: p.startMs,
            endMs: p.endMs,
          };
          track.clips.push(clip);
          pastedRefs.push({ trackId: track.id, clipId: clip.id });
        }
        if (!pastedRefs.length) return;

        const updated: VideoOutput = { ...vo, durationMs, tracks };
        const outs = [...doc.outputs];
        outs[currentOutput] = updated;
        // One history entry for the whole paste (track creation + duration
        // extension + inserts), like duplicateClip.
        mutate({
          doc: { ...doc, outputs: outs },
          isDirty: true,
          selectedClips: pastedRefs,
          selectedClip: { outputIndex: currentOutput, trackId: pastedRefs[0].trackId, clipId: pastedRefs[0].clipId },
          selectedIds: [],
        });
        get().pushHistory('paste_clips');
      },

      copyClipKeyframes: (outputIndex, trackId, clipId) => {
        const { doc } = get();
        const vo = doc.outputs[outputIndex] as VideoOutput | undefined;
        if (!vo || doc.mode !== 'video') return;
        const clip = vo.tracks
          .find((t) => t.id === trackId)
          ?.clips.find((c) => c.id === clipId);
        if (!clip?.keyframes?.length) return;
        mutate({ keyframeClipboard: JSON.parse(JSON.stringify(clip.keyframes)) });
      },

      pasteClipKeyframes: (atMs) => {
        const { doc, keyframeClipboard, selectedClip } = get();
        if (!keyframeClipboard?.length || !selectedClip || doc.mode !== 'video') return;
        const vo = doc.outputs[selectedClip.outputIndex] as VideoOutput | undefined;
        const track = vo?.tracks.find((t) => t.id === selectedClip.trackId);
        const clip = track?.clips.find((c) => c.id === selectedClip.clipId);
        if (!vo || !clip) return;

        let incoming = JSON.parse(JSON.stringify(keyframeClipboard)) as NonNullable<VideoClip['keyframes']>;
        if (atMs !== undefined) {
          const earliest = Math.min(...incoming.map((kf) => kf.tMs));
          const offset = atMs - earliest;
          incoming = incoming.map((kf) => ({ ...kf, tMs: kf.tMs + offset }));
        }
        const clipDurationMs = clip.endMs + (clip.freezeAtMs || 0) - clip.startMs;
        incoming = incoming.map((kf) => ({
          ...kf,
          tMs: Math.max(0, Math.min(clipDurationMs, Math.round(kf.tMs))),
        }));

        const merged = mergeKeyframes(clip.keyframes || [], incoming);
        if (
          get().updateClipSilent(selectedClip.outputIndex, selectedClip.trackId, selectedClip.clipId, {
            keyframes: merged,
          })
        ) {
          get().pushHistory('paste_keyframes');
        }
      },

      copyAnimation: (outputIndex, trackId, clipId, orgId) => {
        if (!orgId) {
          mutate({ animationClipboard: null });
          return { status: 'org-required', skipped: [] };
        }
        const { doc } = get();
        const vo = doc.outputs[outputIndex] as VideoOutput | undefined;
        const track = vo?.tracks.find((item) => item.id === trackId);
        const clip = track?.clips.find((item) => item.id === clipId);
        if (doc.mode !== 'video' || !vo || !track || !clip) {
          mutate({ animationClipboard: null });
          return { status: 'unknown', skipped: ['unknown'] };
        }
        const { snapshot, skipped } = snapshotAnimation(track, clip);
        mutate({ animationClipboard: snapshot ? { orgId, snapshot } : null });
        return { status: snapshot ? 'copied' : 'empty', skipped };
      },

      pasteAnimation: (outputIndex, refs, orgId) => {
        const { doc, animationClipboard } = get();
        if (!animationClipboard) return { status: 'empty', targetCount: 0, skipped: [] };
        if (!orgId || animationClipboard.orgId !== orgId) {
          return { status: 'org-mismatch', targetCount: 0, skipped: [] };
        }
        const vo = doc.outputs[outputIndex] as VideoOutput | undefined;
        if (doc.mode !== 'video' || !vo) return { status: 'no-targets', targetCount: 0, skipped: [] };
        if (isOutputFrozen(vo)) return { status: 'frozen', targetCount: 0, skipped: [] };

        const skipped: AnimationSkipDetail[] = animationClipboard.snapshot.skipped.length
          ? [{ reasons: [...animationClipboard.snapshot.skipped] }]
          : [];
        const resolved = expandClipRefs(vo, refs);
        const eligible: {
          ref: { trackId: string; clipId: string };
          track: VideoTrack;
          clip: VideoClip;
        }[] = [];
        for (const ref of resolved) {
          const track = vo.tracks.find((item) => item.id === ref.trackId);
          const clip = track?.clips.find((item) => item.id === ref.clipId);
          if (!track || !clip) {
            skipped.push({ clipId: ref.clipId, reasons: ['unknown'] });
          } else if (track.locked) {
            skipped.push({ clipId: ref.clipId, reasons: ['locked'] });
          } else {
            eligible.push({ ref, track, clip });
          }
        }

        const plans = planAnimationPaste(
          animationClipboard.snapshot,
          eligible.map(({ track, clip }) => ({ track, clip }))
        );
        const patches = new Map<string, AnimationPatch>();
        plans.forEach((plan, index) => {
          if (plan.skipped.length) {
            skipped.push({ clipId: plan.clipId, reasons: plan.skipped });
          }
          if (!plan.patch) return;
          const { clip } = eligible[index];
          const unchanged =
            JSON.stringify(clip.keyframes) === JSON.stringify(plan.patch.keyframes) &&
            JSON.stringify(clip.motionPath) === JSON.stringify(plan.patch.motionPath) &&
            JSON.stringify(clip.textReveal) === JSON.stringify(plan.patch.textReveal);
          if (unchanged) {
            skipped.push({ clipId: plan.clipId, reasons: ['unchanged'] });
            return;
          }
          const { ref } = eligible[index];
          patches.set(`${ref.trackId}:${ref.clipId}`, plan.patch);
        });
        if (!patches.size) return { status: 'no-targets', targetCount: 0, skipped };

        const updated: VideoOutput = {
          ...vo,
          tracks: vo.tracks.map((track) => ({
            ...track,
            clips: track.clips.map((clip) => {
              const patch = patches.get(`${track.id}:${clip.id}`);
              return patch ? { ...clip, ...patch } : clip;
            }),
          })),
        };
        const outputs = [...doc.outputs];
        outputs[outputIndex] = updated;
        const nextDoc = withLoopAnimationVersion(
          withMotionPathVersion(
            { ...doc, outputs },
            Array.from(patches.values())
          ),
          Array.from(patches.values())
        );
        if (!mutate({ doc: nextDoc, isDirty: true })) {
          return { status: 'frozen', targetCount: 0, skipped };
        }
        get().pushHistory('paste_animation');
        return { status: 'pasted', targetCount: patches.size, skipped };
      },

    };
  });
