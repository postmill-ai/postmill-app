'use client';

import React, { FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createDesignerStore, migrateDoc, type DesignerStore, type DesignerDoc, type DesignerAttribution, type VideoOutput, type VideoClip, type DesignerOutput, type DesignerElement } from './designer.store';
import { createAutosaveSubscription, createDesignAutosave, type DesignConflictResolution } from './designer-autosave';
import { manualSaveToastKind, runManualSave } from './manual-save';
import { isDesignerHomeClick, saveAndResetForDesignerHome } from './designer-home';
import { moveDesignToFolder } from './designer-move';
import { applyRemoteDoc, useCollaboration } from './collaboration';
import { subscribeToBaseDocument } from './collaboration-doc';
import type { TimelineAwareness, ImageAwareness, CollaborationUnavailableReason } from './collaboration';
import { createCollaborationStatusStore, useCollaborationStatus } from './collaboration-status';
import { CollaborationCursors, type PeerTimelineState } from './collaboration-cursors';
import { DesignerCanvas } from './canvas';
import { setImageFetch, clearImageCache, probeImageNaturalSize } from './elements';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import {
  useDecisionModal,
  useModals,
} from '@postmill-ai/frontend/components/layout/new-modal';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useAiActive } from '@postmill-ai/frontend/components/layout/use-ai-active';
import { useMediaToolsStatus } from '@postmill-ai/frontend/components/layout/use-media-tools-status';
import { getStorage } from '@postmill-ai/frontend/lib/safe-storage';
import { TemplatesPanel } from './panels/templates-panel';
import { MyDesignsPanel } from './panels/my-designs-panel';
import { LayersPanel } from './panels/layers-panel';
import { HistoryPanel } from './panels/history-panel';
import { VersionsPanel, SaveVersionDialog } from './panels/versions-panel';
import { TemplateFillPanel } from './panels/template-fill-panel';
import { LayersActions } from './panels/layers-actions';
import { usePixelOps } from './use-pixel-ops';
import { FloatingPanel } from './floating-panel';
import { useFloatingPanelState } from './use-floating-panel-state';
import { ToolRail } from './tool-rail';
import { ToolOptionsBar, defaultToolOptions } from './tool-options-bar';
import { AiPanel } from './panels/ai-panel';
import { BrandPanel } from './panels/brand-panel';
import { IconsPanel } from './panels/icons-panel';
import { InspectorPanel } from './panels/inspector-panel';
import { SelectionToolbar } from './selection-toolbar';
import { OutputTabs } from './output-tabs';
import { PagesPanel } from './panels/pages-panel';
import { ShortcutsOverlay } from './shortcuts';
import { CommandPalette } from './command-palette';
import { ExportDialog } from './export-dialog';
import { renderDesignLibraryPreview } from './output-thumbnail';
import { VideoTimeline } from './video-timeline';
import { fitWithin } from './panels/fit-within';
import { MenuBar } from './menu-bar';
import { MAX_VIDEO_DURATION_MS } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.limits';
import { pageChildren } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.pages';
import { useDesignerActions, type DesignerActionCtx } from './actions';
import { NewDesignDialog } from './new-design-dialog';
import { CanvasInspector } from './panels/canvas-inspector';
import {
  DesktopWorkspacePanel,
  isMobileDesignerViewport,
  readDesktopWorkspacePreference,
  writeDesktopWorkspacePreference,
  type WorkspaceTab,
} from './workspace-panel';
import { HistoryIcon, VersionsIcon } from '@postmill-ai/frontend/components/ui/icons/designer-tools';
import { useMediaPicker } from '../use-media-picker';
import { StartDialog } from './start-dialog';
import { beginDesignImport, settleDesignImport } from './design-import-guard';
import { useGuidedTourRegistration } from '@postmill-ai/frontend/components/guided-tour/registration';
import { DESIGNER_START_TOUR } from '@postmill-ai/frontend/components/guided-tour/definitions';
import { aiRemoveBackground, applyAiRemoveBackground, aiUpscale, aiDetectSubject } from './ai-image-actions';
import { discardBackgroundRemovalAsset } from './background-removal-asset';
import { OutpaintDialog } from './outpaint-dialog';
import { applyAiOutpaint, applyWholePageOutpaint, cleanupOutpaintCandidate, prepareAiOutpaint, prepareWholePageOutpaint } from './outpaint';
import { BackgroundRemovalDialog } from './background-removal-dialog';
import { saveStickerToBrand } from './sticker-export';
import { QrCodeDialog } from './qr-code-dialog';
import { ShareDialog } from './share-dialog';
import { fetchDesignForEditor } from './load-design';
import { downloadPdesignArtifact, replaceDesignerDesignId } from './pdesign-file';
import { pdesignExportBlocker } from './pdesign-export';
import { runPdesignExport } from './pdesign-export-flow';
import { readErrorMessage } from './read-error-message';
import { BulkCreateDialog, type BulkCreateSource } from './bulk-create-dialog';
import { EditAsVideoDialog, loadConvertedDesign } from './edit-as-video-dialog';
import { MobileQuickActions, MobileToolsDialog, MobileWorkspaceSheet, type MobileSheetSnap } from './mobile-designer-tools';
import { addMediaToTimeline } from './add-media-to-timeline';
import { writeDesignerMediaDrag } from './stock-media-drag';
import { useDesignerMediaInsertion, type DesignerMediaKind } from './use-designer-media-insertion';
import { Logo } from '@postmill-ai/frontend/components/new-layout/logo';
import { FullscreenButton } from '@postmill-ai/frontend/components/media-tools/fullscreen-button';
import { useFullscreenSurface } from '@postmill-ai/frontend/components/media-tools/use-fullscreen';
import { getBrandViolations } from './brand-compliance';
import { useBrandColors } from './panels/use-brand-colors';
import { BrandKitModalProvider, BrandKitProvider } from './brand-kit-context';
import { useBrandFonts } from './panels/use-brand-fonts';
import { captureStageThumbnail } from './stage-thumbnail';
import { useUser } from '@postmill-ai/frontend/components/layout/user.context';
import { KebabMenu } from '@postmill-ai/frontend/components/ui/kebab-menu';
import { DropdownArrowIcon, PanelRightOpenIcon } from '@postmill-ai/frontend/components/ui/icons';
import { useMediaQuery } from '@mantine/hooks';
import { SellDesignDialog } from './sell-design/sell-design-dialog';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { DesignerTitle } from './designer-title';
import { SaveConflictDialog } from './save-conflict-dialog';

// 4.4: hoisted so the memoized onPeerTimeline callback has no changing closure dep.
const PEER_COLORS = ['#f43f5e', '#8b5cf6', '#06b6d4', '#f59e0b', '#22c55e', '#ec4899'];

interface DesignerProps {
  setMedia?: (media: { id: string; path: string }[]) => void;
  closeModal?: () => void;
  width?: number;
  height?: number;
  initialTool?: 'crop';
  initialAsset?: {
    url: string;
    thumbUrl?: string;
    type: 'photo' | 'video';
    author?: string;
    authorUrl?: string;
    downloadLocation?: string;
    source?: string;
    // The chosen CANVAS size (drives the doc).
    width?: number;
    height?: number;
    // The image's NATURAL pixel size — used to place it aspect-correct inside
    // the doc (same as adding a photo from a panel). Falls back to filling the
    // canvas when absent.
    naturalWidth?: number;
    naturalHeight?: number;
  };
  // Multiple assets opened together as elements (e.g. "Open all in Designer"
  // from the Files library). Each is placed as a cascaded image element.
  initialAssets?: Array<{
    url: string;
    type?: 'photo' | 'video';
    thumbUrl?: string;
    naturalWidth?: number;
    naturalHeight?: number;
    source?: string;
  }>;
  // Caption handoff (from the Deepgram studio): open a video project with this clip on
  // the timeline and a caption track pre-built from the word timings (start/end in
  // seconds), so the user never re-transcribes.
  initialCaptionVideo?: {
    url: string;
    fileId?: string;
    width?: number;
    height?: number;
    words: { word: string; start: number; end: number }[];
  };
  // Timeline handoff: land a video/audio artifact directly on the timeline.
  initialTimelineMedia?: {
    type: 'video' | 'audio';
    url: string;
    fileId?: string;
    width?: number;
    height?: number;
    durationMs?: number;
  };
  designId?: string;
  batchId?: string;
}

// Phrase-group word timings into caption clips — mirrors the video-timeline's
// auto-caption grouping so a Deepgram handoff yields the same caption shape.
function buildCaptionClips(
  words: { word: string; start: number; end: number }[],
  width: number,
  height: number,
  durationMs: number
): VideoClip[] {
  const phrases: { word: string; start: number; end: number }[][] = [];
  let current: { word: string; start: number; end: number }[] = [];
  const maxWordsPerCaption = 6;
  for (const w of words) {
    current.push(w);
    if (/[.!?]$/.test(w.word) || current.length >= maxWordsPerCaption) {
      phrases.push(current);
      current = [];
    }
  }
  if (current.length) phrases.push(current);

  const clips: VideoClip[] = [];
  for (const phrase of phrases) {
    const startMs = Math.round(phrase[0].start * 1000);
    const endMs = Math.min(Math.round(phrase[phrase.length - 1].end * 1000), durationMs);
    if (startMs >= durationMs) break;
    clips.push({
      id: `clip-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      startMs,
      endMs,
      text: phrase.map((w) => w.word).join(' '),
      words: phrase.map((w) => ({
        word: w.word,
        startMs: Math.round(w.start * 1000) - startMs,
        endMs: Math.round(w.end * 1000) - startMs,
      })),
      fontFamily: 'Arial',
      fontSize: 28,
      fontWeight: 700,
      fill: '#ffffff',
      x: (width - 300) / 2,
      y: height - 120,
      width: 300,
      height: 70,
    });
  }
  return clips;
}

// Decode a data: URL to a Blob directly. The designer's `useFetch` prefixes the
// backend baseUrl onto any URL, so `fetch(dataUrl)` there throws — the thumbnail
// upload silently died and every save shipped the full base64 in the JSON.
export const dataUrlToBlob = (dataUrl: string): Blob | null => {
  const match = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/.exec(dataUrl);
  if (!match) return null;
  const mime = match[1] || 'application/octet-stream';
  const isBase64 = !!match[2];
  const data = match[3];
  if (isBase64) {
    const binary = atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }
  return new Blob([decodeURIComponent(data)], { type: mime });
};

// Re-exported so existing importers (export-dialog, templates-panel) keep working.
export { getThumbnailDataUrl } from './stage-thumbnail';

const DesignerContent: FC<
  DesignerProps & { store: ReturnType<typeof createDesignerStore> }
> = ({
  store,
  setMedia,
  closeModal,
  width,
  height,
  initialTool,
  initialAsset,
  initialAssets,
  initialCaptionVideo,
  initialTimelineMedia,
  designId,
  batchId: initialBatchId,
}) => {
  const fetch = useFetch();
  const toaster = useToaster();
  const translate = useT();
  const modals = useModals();
  const decision = useDecisionModal();
  const permissions = usePermissions();
  const [showSafeZones, setShowSafeZones] = useState(false);
  const [showRulers, setShowRulers] = useState(true);
  const [touchpadMode, setTouchpadMode] = useState(false);
  // Pages-bar visibility override: null = never toggled (auto — hidden for
  // single-page designs, shown for multi-page), true/false = the user's
  // explicit choice, persisted per org and adopted in the effect below.
  const [pagesBarOverride, setPagesBarOverride] = useState<boolean | null>(null);
  // Start mobile with the full canvas visible; the overlay Inspector opens at
  // half height on demand. Desktop stays expanded and docked.
  const [inspectorCollapsed, setInspectorCollapsed] = useState(isMobileDesignerViewport);
  const [inspectorSnap, setInspectorSnap] = useState<MobileSheetSnap>('half');
  const [mobileToolsOpen, setMobileToolsOpen] = useState(false);
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>('inspector');
  const [workspacePreferenceReady, setWorkspacePreferenceReady] = useState(false);
  const mobileLayout = useMediaQuery('(max-width: 1025px)');
  // Required startup picker on a fresh editor (no deep-linked asset/design and
  // no caller-supplied size) — forces an explicit format choice instead of the
  // silent 1080² "Instagram Post" default.
  const [showStart, setShowStart] = useState(
    () =>
      !initialAsset &&
      !initialAssets?.length &&
      !initialCaptionVideo &&
      !initialTimelineMedia &&
      !designId &&
      !(width && height)
  );
  const [startReview, setStartReview] = useState(false);
  const closeStartAfterReview = useRef(false);
  const prepareDesignerTourReplay = useCallback(() => {
    closeStartAfterReview.current = !showStart;
    setStartReview(true);
    setShowStart(true);
  }, [showStart]);
  const closeDesignerTourReplay = useCallback(() => {
    if (closeStartAfterReview.current) setShowStart(false);
    closeStartAfterReview.current = false;
    setStartReview(false);
  }, []);
  useGuidedTourRegistration({
    definition: DESIGNER_START_TOUR,
    enabled: showStart && !startReview,
    prepareReplay: prepareDesignerTourReplay,
    onReplayClose: closeDesignerTourReplay,
  });
  const [designLoadError, setDesignLoadError] = useState(false);
  const aiActive = useAiActive();
  // Per-operation media-tool availability gates the AI generation actions (remove-bg,
  // upscale, inpaint, generate). `status` is a stable SWR ref so the accessor (and the
  // action ctx) stay memo-stable; optimistic while loading, fail-open on error.
  const { status: mediaToolsStatus } = useMediaToolsStatus();
  const mediaOperationAvailable = useCallback(
    (operation: string): boolean =>
      mediaToolsStatus ? !!mediaToolsStatus.operations?.[operation]?.available : true,
    [mediaToolsStatus]
  );
  // Video/audio generation is described under `tools`, not `operations` — the
  // two halves of the payload are keyed differently.
  const mediaToolAvailable = useCallback(
    (category: string): boolean =>
      mediaToolsStatus ? !!mediaToolsStatus.tools?.[category]?.available : true,
    [mediaToolsStatus]
  );
  const user = useUser();
  // Layers and Brand retain their per-org open preferences on mobile.
  const layersPanel = useFloatingPanelState('layers', user?.orgId, {
    x: 72,
    y: 16,
    height: 360,
    open: false,
  });
  const brandPanel = useFloatingPanelState('brand', user?.orgId, {
    x: 360,
    y: 16,
    height: 420,
    open: false,
  });
  const closeMobileSheets = useCallback(() => {
    setInspectorCollapsed(true);
    setMobileToolsOpen(false);
    layersPanel.setOpen(false);
    brandPanel.setOpen(false);
  }, [brandPanel, layersPanel]);
  useEffect(() => {
    setWorkspacePreferenceReady(false);
    if (mobileLayout || isMobileDesignerViewport()) return;
    const preference = readDesktopWorkspacePreference(getStorage('local'), user?.orgId);
    setWorkspaceTab(preference.activeTab);
    setInspectorCollapsed(preference.collapsed);
    setWorkspacePreferenceReady(true);
  }, [mobileLayout, user?.orgId]);
  useEffect(() => {
    if (!workspacePreferenceReady || mobileLayout) return;
    writeDesktopWorkspacePreference(getStorage('local'), user?.orgId, {
      activeTab: workspaceTab,
      collapsed: inspectorCollapsed,
    });
  }, [inspectorCollapsed, mobileLayout, user?.orgId, workspacePreferenceReady, workspaceTab]);
  // History floats as well: it is a navigation surface you keep open while
  // experimenting, and it needs the room a rail cannot give it.
  const historyPanel = useFloatingPanelState('history', user?.orgId, {
    x: 360,
    y: 16,
    height: 360,
    open: false,
  });
  // Versions (server-side snapshots) floats like History — same "keep open
  // while experimenting" surface, backed by the DB rather than the undo stack.
  const versionsPanel = useFloatingPanelState('versions', user?.orgId, {
    x: 660,
    y: 16,
    height: 400,
    open: false,
  });
  // The fill-in-the-blanks form for a slotted template. Floats like the rest,
  // and stays closed until a template actually has slots.
  const templatePanel = useFloatingPanelState('template', user?.orgId, {
    x: 660,
    y: 16,
    height: 320,
    open: false,
  });
  const openWorkspaceTab = useCallback((tab: WorkspaceTab) => {
    if (mobileLayout) {
      if (tab === 'inspector') {
        closeMobileSheets();
        setInspectorCollapsed(false);
      } else if (tab === 'layers') {
        const open = !layersPanel.state.open;
        closeMobileSheets();
        layersPanel.setOpen(open);
      } else if (tab === 'brand') {
        closeMobileSheets();
        brandPanel.setOpen(true);
      } else {
        closeMobileSheets();
        modals.openModal({
          title: translate('ai', 'AI'),
          children: (close: () => void) => <AiPanel store={store as any} onClose={close} />,
        });
      }
      return;
    }
    setWorkspaceTab(tab);
    setInspectorCollapsed(false);
    setMobileToolsOpen(false);
  }, [mobileLayout, brandPanel, closeMobileSheets, layersPanel, modals, store, translate]);
  const brandColors = useBrandColors();
  const brandFonts = useBrandFonts();
  const {
    url: initialAssetUrl,
    source: initialAssetSource,
    downloadLocation: initialAssetDownloadLocation,
    author: initialAssetAuthor,
    authorUrl: initialAssetAuthorUrl,
    width: initialAssetWidth,
    height: initialAssetHeight,
  } = initialAsset || {};
  const {
    width: captionWidth,
    height: captionHeight,
  } = initialCaptionVideo || {};

  // Select / Fill / Stroke / Filter — they need the stage and the modals, which
  // the action layer can't reach, so they are built here and passed in.
  const pixelOps = usePixelOps({ store, fetchFn: fetch });

  const currentDesignId = store((s) => s.designId);
  const currentBatchId = store((s) => s.batchId);
  const isDirty = store((s) => s.isDirty);
  const isSaving = store((s) => s.isSaving);
  // Narrow slices instead of the whole doc: a root-level `doc` subscription
  // re-rendered the entire app chrome on every edit. Anything that needs the
  // full doc reads it imperatively (store.getState()) or subscribes outside
  // React below.
  const docMode = store((s) => s.doc.mode);
  // Best-matching channel preset for safe-zone overlays (E7).
  const safeZonePreset = store(
    (s) => (s.doc.outputs[s.currentOutput] as any)?.formatId || null
  );
  const currentOutputDurationMs = store((s) =>
    s.doc.mode === 'video'
      ? (s.doc.outputs[s.currentOutput] as any)?.durationMs
      : undefined
  );
  const currentOutputSizeKey = store((s) => {
    const o = s.doc.outputs[s.currentOutput] as any;
    return o ? `${o.width}x${o.height}` : '';
  });
  const activeTool = store((s) => s.activeTool);
  const lastToolPerGroup = store((s) => s.lastToolPerGroup);
  const toolOptions = store((s) => s.toolOptions);
  const setActiveTool = store((s) => s.setActiveTool);
  const setToolOption = store((s) => s.setToolOption);
  const currentOutput = store((s) => s.currentOutput);
  const currentOutputFrozen = store(
    (s) => s.doc.outputs[s.currentOutput]?.frozen === true
  );
  // Extra pages on the active image output drive the Pages bar's auto-visibility.
  const activeOutputPageCount = store((s) => {
    const out = s.doc.outputs[s.currentOutput] as any;
    return out && 'children' in out ? (out.pages?.length ?? 0) : 0;
  });

  // Adopt the stored per-org Pages-bar override after mount — reading
  // localStorage during render would hydrate-mismatch. Guarded like
  // use-floating-panel-state: a malformed value falls back to auto (null).
  useEffect(() => {
    try {
      const raw = localStorage.getItem(`designer-pages-bar-${user?.orgId}`);
      const parsed = raw === null ? null : JSON.parse(raw);
      setPagesBarOverride(typeof parsed === 'boolean' ? parsed : null);
    } catch {
      setPagesBarOverride(null);
    }
  }, [user?.orgId]);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(`designer-touchpad-mode-${user?.orgId}`);
      const parsed = raw === null ? false : JSON.parse(raw);
      setTouchpadMode(parsed === true);
    } catch {
      setTouchpadMode(false);
    }
  }, [user?.orgId]);

  const onToggleTouchpadMode = useCallback(() => {
    setTouchpadMode((current) => {
      const next = !current;
      try {
        localStorage.setItem(`designer-touchpad-mode-${user?.orgId}`, JSON.stringify(next));
      } catch {
        // Private mode / quota exceeded — the toggle still works this session.
      }
      return next;
    });
  }, [user?.orgId]);

  // Effective Pages-bar visibility (image mode only): the explicit override
  // wins; otherwise auto-visible only for multi-page designs.
  const showPagesBar = docMode === 'image' && (pagesBarOverride ?? activeOutputPageCount > 0);
  const onTogglePagesBar = useCallback(() => {
    setPagesBarOverride(() => {
      const next = !showPagesBar;
      try {
        localStorage.setItem(`designer-pages-bar-${user?.orgId}`, JSON.stringify(next));
      } catch {
        // Private mode / quota exceeded — the toggle still works this session.
      }
      return next;
    });
  }, [showPagesBar, user?.orgId]);
  const onPagesContentAdded = useCallback(() => {
    // Only a saved hide stops the automatic rule; a saved "show" already shows the strip.
    if (pagesBarOverride !== false) return;
    setPagesBarOverride(null);
    try {
      localStorage.removeItem(`designer-pages-bar-${user?.orgId}`);
    } catch {
      // The automatic content rule still opens the strip when storage is unavailable.
    }
  }, [pagesBarOverride, user?.orgId]);
  const selectedIds = store((s) => s.selectedIds);
  const selectedClip = store((s) => s.selectedClip);
  const brandEnforcement = store((s) => s.brandEnforcement);
  const brandAdminOverride = store((s) => s.brandAdminOverride);
  const undo = store((s) => s.undo);
  const redo = store((s) => s.redo);
  const maskTargetId = store((s) => s.maskTargetId);

  // Memoized so the memo'd ToolOptionsBar re-renders only when the tool or
  // its options actually change.
  const activeToolOptions = useMemo(
    () => ({
      ...defaultToolOptions(activeTool),
      ...(activeTool === 'eraser' && maskTargetId && toolOptions.eraser?.hardness === undefined
        ? { hardness: 80 }
        : {}),
      ...(toolOptions[activeTool] || {}),
    }),
    [activeTool, toolOptions, maskTargetId]
  );
  const onToolOptionChange = useCallback(
    (key: string, value: unknown) => setToolOption(activeTool, key, value),
    [activeTool, setToolOption]
  );

  // Shared with the Share modal so an already-open dialog follows live socket
  // refusals and peer counts instead of a snapshot from when it opened.
  const collaborationStatus = useMemo(() => createCollaborationStatusStore(), []);
  const {
    collabEnabled,
    collaborationUnavailable: collabUnavailable,
    connectedCount,
  } = useCollaborationStatus(collaborationStatus);
  const setCollabEnabled = useCallback(
    (enabled: boolean) => {
      collaborationStatus.update(
        enabled
          ? { collabEnabled: enabled, collaborationUnavailable: null }
          : { collabEnabled: enabled },
      );
    },
    [collaborationStatus],
  );
  // Read the live collaboration flag through a ref: putting it in the autosave
  // `useMemo` deps would rebuild the instance on toggle, and its subscription
  // cleanup drops a pending debounce while the new instance starts empty.
  const collabEnabledRef = useRef(collabEnabled);
  useEffect(() => {
    collabEnabledRef.current = collabEnabled;
  }, [collabEnabled]);
  const [peerTimelines, setPeerTimelines] = useState<PeerTimelineState[]>([]);
  const [peerImages, setPeerImages] = useState<ImageAwareness[]>([]);

  // 4.4: memoize the collaboration callbacks so `useCollaboration`'s effect
  // deps are stable. Inline arrows here got a new identity on every doc/selection
  // render, tearing down and rebuilding the socket + Y.Doc on every keystroke/drag.
  const onRemoteDoc = useCallback((remoteDoc: any) => {
    applyRemoteDoc(store, migrateDoc(remoteDoc));
  }, [store]);
  const onConnectedChange = useCallback((count: number) => {
    collaborationStatus.update({ connectedCount: count });
  }, [collaborationStatus]);
  const onCollaborationUnavailableChange = useCallback(
    (reason: CollaborationUnavailableReason | null) => {
      collaborationStatus.update({ collaborationUnavailable: reason });
    },
    [collaborationStatus],
  );
  const onPeerTimeline = useCallback((peers: TimelineAwareness[]) => {
    setPeerTimelines(
      peers.map((p, i) => ({
        playheadMs: p.playheadMs,
        selectedClipId: p.selectedClipId,
        color: PEER_COLORS[i % PEER_COLORS.length],
      })),
    );
  }, []);
  const onPeerImage = useCallback((peers: ImageAwareness[]) => {
    setPeerImages(peers);
  }, []);

  const collabData = useCollaboration({
    designId: currentDesignId,
    enabled: collabEnabled,
    onRemoteDoc,
    onConnectedChange,
    onUnavailableChange: onCollaborationUnavailableChange,
    onPeerTimeline,
    onPeerImage,
  });
  const { sendUpdate } = collabData;
  const handleShare = useCallback(() => {
    const id = store.getState().designId;
    if (!id) return;
    modals.openModal({
      title: translate('designer_share_design', 'Share design'),
      size: 640,
      children: (
        <ShareDialog
          designId={id}
          collaborationStatus={collaborationStatus}
          onToggleCollaboration={setCollabEnabled}
        />
      ),
    });
  }, [collaborationStatus, modals, setCollabEnabled, store, translate]);

  useEffect(() => {
    if (!collabEnabled || !currentDesignId) return;
    return subscribeToBaseDocument(store, sendUpdate);
  }, [collabEnabled, currentDesignId, sendUpdate, store]);

  // Let the canvas image loader use the authenticated proxy for cross-origin
  // hosts (stock images) that don't send CORS headers (otherwise blank canvas).
  useEffect(() => {
    setImageFetch(fetch);
    return () => setImageFetch(null);
  }, [fetch]);

  // Brand violations are read only by the save/export flows, so compute them
  // on demand against the live doc rather than subscribing the root to it.
  const getBrandViolationsNow = useCallback(
    () =>
      getBrandViolations(store.getState().doc, {
        enforcement: brandEnforcement,
        adminOverride: brandAdminOverride,
        brandColors,
        brandFonts,
      }),
    [store, brandEnforcement, brandAdminOverride, brandColors, brandFonts]
  );
  const canAdminOverride = permissions.isAdmin;

  // Warn on tab-close while there are unsaved changes. Re-subscribes when
  // `isDirty` changes — but must NOT reset the doc here (that cleanup would run
  // on every isDirty change and wipe the canvas the moment anything is added).
  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (isDirty) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isDirty]);

  useEffect(() => {
    if (!designId || store.getState().designId === designId) return;
    let cancelled = false;
    setDesignLoadError(false);
    setShowStart(false);
    fetchDesignForEditor(fetch, designId)
      .then((design) => {
        if (!design) throw new Error('Design unavailable');
        if (!cancelled) store.getState().loadDesign(design.doc, design.id, design.name, null, design.batch, {
          folder: design.folder,
          updatedAt: design.updatedAt,
          isUserNamed: design.isUserNamed,
        });
      })
      .catch(() => {
        if (!cancelled) setDesignLoadError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [designId, fetch, store]);

  // Snapshot the stage canvas to a small JPEG and upload it as a File. Falls
  // back to the raw data URL when the upload fails so a preview is never lost.
  // ANY failure here (incl. a SecurityError from a tainted cross-origin canvas)
  // must degrade to "no preview" — the doc save is never gated on a thumbnail.
  const uploadPreview = useCallback(async (doc: DesignerDoc): Promise<{
    previewFileId?: string;
    previewDataUrl?: string;
  }> => {
    if (doc.mode === 'video') return {};
    try {
      const previewDataUrl = await renderDesignLibraryPreview(doc);
      const previewBlob = previewDataUrl ? dataUrlToBlob(previewDataUrl) : null;
      if (previewBlob) {
        try {
          const form = new FormData();
          form.append('file', previewBlob, 'thumbnail.jpg');
          // System artifact: the design references the row by FK, but it must
          // not appear in the user's Files library.
          form.append('internal', 'design-preview');
          const uploadRes = await fetch('/files/upload-simple', { method: 'POST', body: form });
          if (uploadRes.ok) {
            const uploadData = await uploadRes.json();
            return { previewFileId: uploadData.id };
          }
        } catch {
          // Fall back to the data URL below.
        }
      }
      return previewDataUrl ? { previewDataUrl } : {};
    } catch {
      return {};
    }
  }, [fetch]);

  // `useModals()` returns a new object on every render, and the translator spot
  // in React can change with the language. Read both through refs so
  // `resolveSaveConflict` — and therefore the autosave instance and its
  // subscription below — stays stable across renders. A rebuilt subscription
  // clears the trailing debounce timer, so an edit made just before any
  // unrelated re-render would never be autosaved.
  const modalsRef = useRef(modals);
  useEffect(() => {
    modalsRef.current = modals;
  }, [modals]);
  const translateRef = useRef(translate);
  useEffect(() => {
    translateRef.current = translate;
  }, [translate]);

  const resolveSaveConflict = useCallback(() => new Promise<DesignConflictResolution>((resolve) => {
    modalsRef.current.openModal({
      id: 'design-save-conflict',
      title: translateRef.current('design_save_conflict_title', 'This design changed elsewhere'),
      center: true,
      closeOnEscape: false,
      closeOnClickOutside: false,
      withCloseButton: false,
      children: (close) => (
        <SaveConflictDialog
          onResolve={(choice) => {
            close();
            resolve({
              choice,
              versionName: translateRef.current('design_save_conflict_version_name', 'Before conflict save'),
            });
          }}
        />
      ),
    });
  }), []);

  // Autosave pipeline (create-on-first-edit, then PUT) — hoisted so both the
  // debounced-doc effect and manual Save share the same in-flight create guard.
  const designAutosave = useMemo(
    () => createDesignAutosave({
      store,
      fetchFn: fetch,
      uploadPreview,
      resolveConflict: resolveSaveConflict,
      isCollabEnabled: () => collabEnabledRef.current,
    }),
    [store, fetch, uploadPreview, resolveSaveConflict]
  );

  // Autosave runs on a store subscription, not on render (see
  // createAutosaveSubscription): moving it out of React is what lets the root
  // stop subscribing to `doc`.
  useEffect(
    () => createAutosaveSubscription(store, designAutosave),
    [store, designAutosave]
  );

  // Declared after autosave so its pending-write flush runs before this reset.
  useEffect(() => {
    return () => {
      store.getState().reset();
      clearImageCache();
    };
  }, [store]);

  const openExportDialog = useCallback(
    (initialAction?: 'save' | 'create-post') => {
      const s = store.getState();
      if (s.brandEnforcement && !s.brandAdminOverride && getBrandViolationsNow().length > 0) {
        toaster.show(translate('export_blocked_off_brand', 'Export blocked: off-brand elements detected. Fix them or use admin override.'), 'warning');
        return;
      }
      modals.openModal({
        children: (
          <BrandKitModalProvider store={store}>
            <ExportDialog store={store} initialAction={initialAction} onClose={() => modals.closeAll()} />
          </BrandKitModalProvider>
        ),
      });
    },
    [modals, store, getBrandViolationsNow, toaster, translate]
  );

  // Legacy entry (composer-embedded "Use in post"): current output, opt-in
  // export-all. The dropdown actions always export every variant.
  const handleExport = useCallback(() => openExportDialog(), [openExportDialog]);
  const handleSaveToFiles = useCallback(() => openExportDialog('save'), [openExportDialog]);
  const handleCreatePost = useCallback(() => openExportDialog('create-post'), [openExportDialog]);
  const openBulkCreate = useCallback((source?: BulkCreateSource) => {
    const current = store.getState();
    if ((source?.doc?.mode || current.doc.mode) !== 'image') {
      toaster.show(translate('designer_bulk_static_only', 'Bulk Create is available for image designs.'), 'warning');
      return;
    }
    const resolvedSource: BulkCreateSource = source || (current.designId
      ? { kind: 'design', id: current.designId, name: current.designName }
      : current.templateId
        ? { kind: 'template', id: current.templateId, name: current.designName }
        : { kind: 'draft', name: current.designName });
    const dialogStore = source?.doc ? createDesignerStore() : store;
    if (source?.doc) dialogStore.getState().loadDesign(source.doc, null, source.name, source.id);
    modals.openModal({
      title: translate('designer_bulk_title', 'Bulk Create'),
      size: 800,
      children: (close: () => void) => (
        <BulkCreateDialog store={dialogStore} source={resolvedSource} onClose={close} />
      ),
    });
  }, [modals, store, toaster, translate]);

  const handleSave = useCallback(async (): Promise<boolean> => {
    const s = store.getState();
    if (s.brandEnforcement && !s.brandAdminOverride && getBrandViolationsNow().length > 0) {
      toaster.show(translate('save_blocked_off_brand', 'Save blocked: off-brand elements detected. Fix them or use admin override.'), 'warning');
      return false;
    }
    try {
      const result = await runManualSave(store, designAutosave);
      const toastKind = manualSaveToastKind(result);
      if (toastKind === 'warning') {
        toaster.show(translate('save_failed', 'Failed to save'), 'warning');
        return false;
      }
      if (toastKind === 'neutral') {
        toaster.show(translate('designer_saving_ellipsis', 'Saving…'), 'warning');
        return false;
      }
      toaster.show(translate('design_saved', 'Design saved'), 'success');
      return true;
    } catch {
      toaster.show(translate('save_failed', 'Failed to save'), 'warning');
      return false;
    }
  }, [toaster, store, getBrandViolationsNow, translate, designAutosave]);

  const handleMoveFolder = useCallback(async (folder: { id: string; name: string } | null) => {
    try {
      await moveDesignToFolder({
        store,
        designAutosave,
        fetchFn: fetch,
        folder,
        moveFailedMessage: translate('designer_move_failed', 'Failed to move design'),
      });
      toaster.show(translate('designer_moved_to_folder', 'Design moved'), 'success');
      return true;
    } catch (error) {
      toaster.show((error as Error)?.message || translate('designer_move_failed', 'Failed to move design'), 'warning');
      return false;
    }
  }, [designAutosave, fetch, store, toaster, translate]);

  const sellDesignDirtyRef = useRef(false);
  const onSellDesignDirtyChange = useCallback((dirty: boolean) => {
    sellDesignDirtyRef.current = dirty;
  }, []);
  const openSellDesign = useCallback(() => {
    const preview = captureStageThumbnail(900);
    sellDesignDirtyRef.current = false;
    modals.openModal({
      removeLayout: true,
      askClose: () => sellDesignDirtyRef.current,
      children: (close: () => void) => (
        <SellDesignDialog
          store={store}
          initialPreview={preview}
          onClose={close}
          onDirtyChange={onSellDesignDirtyChange}
          saveDesign={async () => {
            await handleSave();
            const current = store.getState();
            return !!current.designId && !current.isDirty;
          }}
        />
      ),
    });
  }, [handleSave, modals, onSellDesignDirtyChange, store]);

  const handleSaveAsTemplate = useCallback(async () => {
    const s = store.getState();
    if (s.brandEnforcement && !s.brandAdminOverride && getBrandViolationsNow().length > 0) {
      toaster.show(translate('save_blocked_off_brand', 'Save blocked: off-brand elements detected. Fix them or use admin override.'), 'warning');
      return;
    }
    s.setSaving(true);
    let thumbnailFileId: string | undefined;
    try {
      const { previewFileId } = await uploadPreview(s.doc);
      thumbnailFileId = previewFileId;
      const payload: Record<string, unknown> = {
        name: s.designName,
        category: s.doc.mode === 'video' ? 'Video' : s.doc.outputs[0]?.formatId || 'custom',
        doc: s.doc,
      };
      if (thumbnailFileId) payload.thumbnailFileId = thumbnailFileId;
      const createTemplate = async () => {
        const res = await fetch('/media/design-templates', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        if (!res.ok) throw new Error('Save as template failed');
        const data = await res.json();
        s.setTemplateId(data.id);
      };
      let createdAfterDelete = false;
      if (s.templateId) {
        const res = await fetch(`/media/design-templates/${s.templateId}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        if (res.status === 404) {
          s.setTemplateId(null);
          await createTemplate();
          createdAfterDelete = true;
        } else if (!res.ok) {
          throw new Error('Save as template failed');
        }
      } else {
        await createTemplate();
      }
      if (createdAfterDelete) {
        toaster.show(translate('new_template_created_original_unavailable', 'The original template is no longer available, so a new template was created.'), 'success');
      } else {
        toaster.show(translate('saved_as_template', 'Saved as template'), 'success');
      }
    } catch {
      if (thumbnailFileId) {
        fetch(`/files/${thumbnailFileId}/trash`, { method: 'POST' }).catch(() => {});
      }
      toaster.show(translate('failed_to_save_as_template', 'Failed to save as template'), 'warning');
    } finally {
      s.setSaving(false);
    }
  }, [fetch, toaster, store, getBrandViolationsNow, translate, uploadPreview]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 's') {
        e.preventDefault();
        handleSave();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [handleSave]);

  useEffect(() => {
    if (initialAssets && initialAssets.length) {
      const state = store.getState();
      const active = state.doc.outputs[state.currentOutput];
      initialAssets.forEach((asset, i) => {
        if (!asset.url) return;
        const imgUrl = asset.type === 'video' ? (asset.thumbUrl || asset.url) : asset.url;
        const place = (natW?: number, natH?: number) => {
          const { width: w, height: h } = fitWithin(
            natW || active.width * 0.5,
            natH || active.height * 0.5,
            active.width,
            active.height
          );
          // Cascade each element from the top-left so they don't fully overlap.
          const off = i * 32;
          store.getState().addElement({
            id: '',
            type: 'image',
            x: Math.min(40 + off, Math.max(0, active.width - w)),
            y: Math.min(40 + off, Math.max(0, active.height - h)),
            width: w,
            height: h,
            rotation: 0,
            opacity: 1,
            locked: false,
            hidden: false,
            src: imgUrl,
            naturalWidth: natW,
            naturalHeight: natH,
          });
        };
        if (asset.naturalWidth && asset.naturalHeight) {
          place(asset.naturalWidth, asset.naturalHeight);
        } else {
          // The half-canvas guess distorted anything whose aspect differed.
          probeImageNaturalSize(imgUrl).then((dims) =>
            place(dims?.width, dims?.height)
          );
        }
      });
      return;
    }
    if (initialAsset && initialAsset.url) {
      const imgUrl = initialAsset.type === 'video'
        ? (initialAsset.thumbUrl || initialAsset.url)
        : initialAsset.url;
      const state = store.getState();
      const active = state.doc.outputs[state.currentOutput];
      // Place the asset aspect-correct and centred — identical to adding a
      // photo from a panel. Only fills the canvas when natural dims are unknown
      // or the image already matches the canvas (e.g. "Original size").
      const { width: w, height: h } = fitWithin(
        initialAsset.naturalWidth || active.width,
        initialAsset.naturalHeight || active.height,
        active.width,
        active.height
      );
      store.getState().addElement({
        id: '',
        type: 'image',
        x: (active.width - w) / 2,
        y: (active.height - h) / 2,
        width: w,
        height: h,
        rotation: 0,
        opacity: 1,
        locked: false,
        hidden: false,
        src: imgUrl,
      });
      if (initialTool === 'crop') {
        store.getState().setActiveTool('crop');
      }
    }
  }, [initialAssets, initialAsset, initialTool, store]);

  // Caption handoff (Deepgram studio): open a video project — the source clip on a video
  // track + a caption track pre-built from the word timings. Loads the video's metadata
  // for duration/natural size; falls back to 10s if metadata can't load (e.g. CORS).
  const captionInitRef = useRef(false);
  useEffect(() => {
    if (!initialCaptionVideo || captionInitRef.current) return;
    captionInitRef.current = true;
    const { url, fileId, words } = initialCaptionVideo;

    const build = (rawDurationMs: number) => {
      store.getState().setMode('video');
      const out = store.getState().currentOutput;
      // Cap + extend the output duration BEFORE adding the clip: addClip silently
      // drops any clip whose endMs exceeds the current (seeded ~10 s) duration, and
      // setVideoDuration hard-clamps to MAX_VIDEO_DURATION_MS — so the clip's endMs must be capped too.
      const durationMs = Math.min(rawDurationMs, MAX_VIDEO_DURATION_MS);
      store.getState().setVideoDuration(out, durationMs);
      let s = store.getState();
      const vo = () => s.doc.outputs[out] as VideoOutput;
      const videoTrack = vo().tracks.find((t) => t.type === 'video');
      if (videoTrack) {
        s.addClip(out, videoTrack.id, {
          id: `clip-${Date.now()}-v`,
          startMs: 0,
          endMs: durationMs,
          src: url,
          fileId,
          // Known video (caption handoff) — pin it so an extensionless src is
          // never mis-sniffed as an image by the canvas overlay.
          mediaType: 'video',
        });
      }

      if (words?.length) {
        store.getState().addTrack(out, 'caption');
        s = store.getState();
        const v = s.doc.outputs[out] as VideoOutput;
        const captionTrack = v.tracks.find((t) => t.type === 'caption');
        if (captionTrack) {
          for (const clip of buildCaptionClips(words, v.width, v.height, durationMs)) {
            store.getState().addClip(out, captionTrack.id, clip);
          }
        }
      }
      store.getState().pushHistory('add_captions');
    };

    // Build once, from whichever fires first: metadata (real duration), error (10s
    // fallback), or a timeout guard so a hanging/slow source can't block the project.
    let built = false;
    const finish = (durationMs: number) => {
      if (built) return;
      built = true;
      build(durationMs);
    };
    const probe = document.createElement('video');
    probe.preload = 'metadata';
    probe.onloadedmetadata = () => finish(Math.max(1000, Math.round((probe.duration || 10) * 1000)));
    probe.onerror = () => finish(10000);
    probe.src = url;
    const guard = window.setTimeout(() => finish(10000), 5000);
    return () => {
      window.clearTimeout(guard);
      // Detach handlers and release the probe so a slow metadata load can't fire
      // after unmount (and the element can be GC'd).
      probe.onloadedmetadata = null;
      probe.onerror = null;
      probe.removeAttribute('src');
      probe.load();
    };
  }, [initialCaptionVideo, store]);

  // Timeline handoff: land a video/audio artifact directly on the timeline.
  const timelineInitRef = useRef(false);
  useEffect(() => {
    if (!initialTimelineMedia || timelineInitRef.current) return;
    timelineInitRef.current = true;
    addMediaToTimeline(store, initialTimelineMedia)
      .then((landed) => {
        if (landed?.probeFailed) {
          toaster.show(
            translate('couldnt_read_video_metadata', "Couldn't read the video's metadata — placed with a default duration"),
            'warning'
          );
        }
      })
      .catch(() => {
        toaster.show(translate('could_not_add_media_to_timeline', 'Could not add media to timeline'), 'warning');
      });
  }, [initialTimelineMedia, store, toaster, translate]);

  // --- Unsaved-changes guard shared by New / Open / Templates (D-7b) ---
  const confirmDiscardIfDirty = useCallback(async () => {
    if (store.getState().isDirty) {
      // Title/labels are left at the decision modal's defaults so the copy the
      // user sees is exactly what the native confirm() showed (message only).
      return decision.open({
        description: translate('discard_unsaved_changes_confirm', 'Discard unsaved changes? Your current design will be replaced.'),
        approveLabel: translate('discard_changes', 'Discard changes'),
        cancelLabel: translate('cancel', 'Cancel'),
        approveDanger: true,
      });
    }
    return true;
  }, [store, translate, decision]);

  const [returningToDesigns, setReturningToDesigns] = useState(false);
  const returningToDesignsRef = useRef(false);
  const returnToDesigns = useCallback(async () => {
    if (showStart || setMedia || closeModal || returningToDesignsRef.current) return;
    returningToDesignsRef.current = true;
    setReturningToDesigns(true);
    try {
      if (designLoadError) store.getState().reset();
      const shouldShowStart = designLoadError || await saveAndResetForDesignerHome({
        store,
        designAutosave,
        confirmDiscardIfDirty,
        onSaveFailed: () => toaster.show(translate('save_failed', 'Failed to save'), 'warning'),
      });
      if (!shouldShowStart) return;
      setDesignLoadError(false);
      window.history.replaceState(null, '', '/media/designer');
      setShowStart(true);
    } finally {
      returningToDesignsRef.current = false;
      setReturningToDesigns(false);
    }
  }, [
    showStart,
    setMedia,
    closeModal,
    designLoadError,
    store,
    designAutosave,
    confirmDiscardIfDirty,
    toaster,
    translate,
  ]);

  useEffect(() => {
    if (setMedia || closeModal) return;
    const onClick = (event: MouseEvent) => {
      if (!isDesignerHomeClick(event)) return;
      event.preventDefault();
      event.stopPropagation();
      void returnToDesigns();
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [setMedia, closeModal, returnToDesigns]);

  // --- .pdesign import/export (stage 2: bundled interchange file) ---
  const importInputRef = useRef<HTMLInputElement>(null);
  // Newer file selections supersede responses from imports still in flight.
  const importSequenceRef = useRef(0);
  const [pdesignExporting, setPdesignExporting] = useState(false);
  const syncDesignLocation = useCallback((id: string) => {
    if (setMedia || closeModal) return;
    replaceDesignerDesignId(id);
  }, [setMedia, closeModal]);

  // Export is an async job bundling the SAVED design + all its assets (the
  // server zips the stored doc), so an unsaved canvas has nothing to export —
  // point the user at Save first. An existing design can still be dirty
  // (autosave debounce/retry), and exporting then would silently ship the
  // previous revision, so the dirty check applies to it too.
  const handleExportPostmill = useCallback(async () => {
    if (pdesignExporting) return;
    const state = store.getState();
    const blocker = pdesignExportBlocker(state);
    if (blocker) {
      toaster.show(
        blocker === 'no-design'
          ? translate('designer_export_pdesign_save_first', 'Save the design first, then export it as .pdesign')
          : translate(
              'designer_export_pdesign_unsaved',
              'Save your changes first, then export the design file'
            ),
        'warning'
      );
      return;
    }
    const designId = state.designId;
    if (!designId) return;
    setPdesignExporting(true);

    try {
      const outcome = await runPdesignExport({
        designId,
        revision: state.designUpdatedAt ?? state.lastSaved?.toISOString() ?? null,
        fetchImpl: fetch,
        download: (artifactUrl) => downloadPdesignArtifact(artifactUrl, state.designName || 'design'),
      });
      if (outcome === 'background') {
        toaster.show(
          translate(
            'designer_export_pdesign_background',
            "Export is still running in the background. We'll notify you when it finishes."
          ),
          'warning'
        );
      } else {
        toaster.show(translate('designer_export_pdesign_ready', 'Design file download started'), 'success');
      }
    } catch (err) {
      toaster.show(
        (err as Error)?.message || translate('designer_export_pdesign_failed', 'Failed to export the design file'),
        'warning'
      );
    } finally {
      setPdesignExporting(false);
    }
  }, [store, fetch, toaster, translate, pdesignExporting]);

  const handleImportDesignFile = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      // Reset so picking the SAME file twice still fires onChange.
      e.target.value = '';
      if (!file) return;
      if (file.size > 1024 * 1024 * 1024) {
        toaster.show(
          translate('designer_import_too_large', 'Design file is too large (max 1 GB)'),
          'warning'
        );
        return;
      }
      const importSequence = ++importSequenceRef.current;
      if (!(await confirmDiscardIfDirty())) return;
      // A newer selection may have started while the discard dialog was open.
      if (importSequence !== importSequenceRef.current) return;
      const importToken = beginDesignImport(store, importSequence);
      try {
        const form = new FormData();
        form.append('file', file, file.name);
        const res = await fetch('/media/designs/import', { method: 'POST', body: form });
        if (!res.ok) {
          throw new Error(await readErrorMessage(
            res,
            translate('designer_import_failed', 'Failed to import the design file')
          ));
        }
        const data = await res.json().catch(() => null);
        const outcome = await settleDesignImport(
          store,
          importToken,
          () => importSequenceRef.current,
          confirmDiscardIfDirty
        );
        if (outcome !== 'adopt') {
          if (outcome === 'session-changed' || outcome === 'document-changed') {
            toaster.show(
              translate(
                'designer_import_stale',
                'Import finished, but the editor moved on. The imported design was not opened.'
              ),
              'warning'
            );
          }
          return;
        }
        store.getState().loadDesign(data.doc, data.id, data.name, null, null, {
          folder: data.folder,
          updatedAt: data.updatedAt,
          isUserNamed: data.isUserNamed,
        });
        syncDesignLocation(data.id);
        toaster.show(translate('designer_import_success', 'Design imported'), 'success');
      } catch (err) {
        toaster.show(
          (err as Error)?.message || translate('designer_import_failed', 'Failed to import the design file'),
          'warning'
        );
      }
    },
    [confirmDiscardIfDirty, fetch, store, syncDesignLocation, toaster, translate]
  );

  // Reusable image-from-media placement (centered + aspect-correct) — shared by
  // the Insert/Import media modal and the canvas "Add Image" (D-8).
  /**
   * Convert the selected text layer to `path` outlines.
   *
   * Server-side: glyph contours live in the font file, which no canvas API
   * exposes. The text layer is replaced, so this is a one-way conversion — the
   * same as every vector editor, and undo still puts it back.
   */
  const onTextToOutlines = useCallback(async () => {
    const state = store.getState();
    const out = state.doc.outputs[state.currentOutput] as DesignerOutput | undefined;
    const el = (out ? pageChildren(out, state.currentPage) : []).find(
      (c: DesignerElement) => state.selectedIds.includes(c.id) && c.type === 'text'
    );
    if (!el) return;

    const res = await fetch('/designs/text-outlines', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ element: el, perGlyph: true }),
    }).catch(() => null);

    const data = res?.ok ? ((await res.json()) as { elements?: DesignerElement[]; reason?: string }) : null;
    if (!data?.elements?.length) {
      toaster.show(
        data?.reason === 'font-unavailable'
          ? translate('outlines_font_unavailable', "That font isn't available for outlining")
          : translate('couldnt_convert_to_outlines', "Couldn't convert that to outlines"),
        'warning'
      );
      return;
    }

    store.getState().replaceElements(
      [el.id],
      data.elements.map((outline) => ({ id: '', ...outline }) as DesignerElement),
      'convert_to_outlines',
      { scope: 'current' }
    );
  }, [store, fetch, toaster, translate]);

  /**
   * Insert ▸ Image / Sticker / Vector / Video / Audio.
   *
   * One picker instance, narrowed per call through `openWith` — which is what
   * that API exists for. In an image document, image-kind picks become elements;
   * in a video document static image picks become image clips at the playhead via
   * `addImageClipToTimeline`; in video mode, videos (including animated stickers)
   * and audio go to `addMediaToTimeline`. Image mode rejects timeline-only media
   * and uses an animated sticker's static thumbnail without changing the document mode.
   */
  const insertMedia = useDesignerMediaInsertion(store);

  // The picker owns its own dialog; wrapping it in `openModal` stacked a titled
  // modal around an untitled one. The canvas context menu's "Add Image" narrows
  // the shared picker per call so its image-only restriction (and `usageAction`)
  // never leaks into Insert ▸ Video/Audio, which reuse the same instance.
  const mediaPicker = useMediaPicker({
    title: translate('add_media', 'Add media'),
  });
  const onOpenMedia = useCallback(
    () =>
      mediaPicker.openWith({
        title: translate('add_media', 'Add media'),
        kinds: ['image'],
        usageAction: 'none',
        onSelect: (item) => insertMedia('image', item),
      }),
    [mediaPicker, translate, insertMedia]
  );

  const onInsertMedia = useCallback(
    (kind: DesignerMediaKind) => {
      const TABS = {
        image: ['My Files', 'Stock Photos'],
        sticker: ['Stock Stickers'],
        vector: ['Stock Vectors'],
        // Iconify was reachable from Replace image but not from Insert, so the
        // whole catalog was one indirection away and simply unwired.
        icon: ['Stock Icons'],
        video: ['My Files', 'Stock Videos'],
        audio: ['My Files', 'Stock Audio'],
      } as const;
      const TITLES = {
        image: translate('insert_image', 'Insert image'),
        sticker: translate('insert_sticker', 'Insert sticker'),
        vector: translate('insert_vector', 'Insert vector'),
        icon: translate('insert_stock_icon', 'Insert icon'),
        video: translate('insert_video', 'Insert video'),
        audio: translate('insert_audio', 'Insert audio'),
      };
      mediaPicker.openWith({
        title: TITLES[kind],
        tabs: TABS[kind],
        requireFile: kind === 'vector',
        usageAction: 'none',
        onMediaDragStart: (item, event) => {
          event.dataTransfer.effectAllowed = 'copyMove';
          writeDesignerMediaDrag(event.dataTransfer, kind, item);
        },
        onSelect: (item) => insertMedia(kind, item),
      });
    },
    [mediaPicker, translate, insertMedia]
  );

  const selectedImageId = useCallback(() => {
    const st = store.getState();
    const out = st.doc.outputs[st.currentOutput] as any;
    const els = (out && 'children' in out ? pageChildren(out, st.currentPage) : []).filter((c: any) => st.selectedIds.includes(c.id));
    return els.length === 1 && els[0].type === 'image' ? (els[0].id as string) : null;
  }, [store]);

  const runAi = useCallback(
    async <T,>(fn: (id: string) => Promise<T>, failMsg: string): Promise<T | undefined> => {
      const id = selectedImageId();
      if (!id) return undefined;
      try {
        return await fn(id);
      } catch (err) {
        // The shared AI actions throw the server's error message (502/409 envelope);
        // show it so an upstream failure isn't reported as a bare "failed".
        toaster.show((err as Error)?.message || failMsg, 'warning');
      }
    },
    [selectedImageId, toaster]
  );

  const openSaveVersion = useCallback(() => {
    modals.openModal({
      title: translate('designer_save_version', 'Save version'),
      children: (close: () => void) => (
        <SaveVersionDialog store={store} onClose={close} saveDesign={handleSave} />
      ),
    });
  }, [handleSave, modals, store, translate]);

  const ctx: DesignerActionCtx = useMemo(
    () => ({
      showSafeZones,
      showRulers,
      showPagesBar,
      touchpadMode,
      aiActive,
      mediaOperationAvailable,
      mediaToolAvailable,
      canShare: !!currentDesignId,
      collabEnabled,
      inModal: !!(setMedia || closeModal),
      onNew: async (mode) => {
        if (!(await confirmDiscardIfDirty())) return;
        const st = store.getState();
        st.reset(1080, 1080);
        if (mode === 'video') st.setMode('video');
      },
      onNewCustom: () =>
        modals.openModal({
          title: translate('new_design_dialog_title', 'New design'),
          children: (close: () => void) => (
            <NewDesignDialog store={store} onClose={close} guard={confirmDiscardIfDirty} />
          ),
        }),
      onBackToDesigns: () => void returnToDesigns(),
      returningToDesigns,
      onOpenDesigns: () =>
        modals.openModal({
          title: translate('open_design', 'Open design'),
          size: 1200,
          maxSize: 'calc(100vw - 24px)',
          children: (close: () => void) => (
            <MyDesignsPanel
              onOpen={async (d) => {
                if (!(await confirmDiscardIfDirty())) return;
                const res = await fetch(`/media/designs/${d.id}`);
                if (!res.ok) return;
                const full = await res.json();
                store.getState().loadDesign(full.doc, full.id, full.name, null, full.batch, {
                  folder: full.folder,
                  updatedAt: full.updatedAt,
                  isUserNamed: full.isUserNamed,
                });
                close();
              }}
            />
          ),
        }),
      onBrowseTemplates: () =>
        modals.openModal({
          title: translate('browse_templates', 'Browse templates'),
          size: 1200,
          maxSize: 'calc(100vw - 24px)',
          children: (close: () => void) => (
            <BrandKitModalProvider store={store}>
              <TemplatesPanel
                store={store as any}
                onClose={close}
                guard={confirmDiscardIfDirty}
                onBulkCreate={openBulkCreate}
              />
            </BrandKitModalProvider>
          ),
        }),
      onSave: handleSave,
      onSaveVersion: openSaveVersion,
      onSaveAsTemplate: handleSaveAsTemplate,
      onOpenMedia,
      onInsertMedia,
      onInsertQrCode: () =>
        modals.openModal({
          title: translate('designer_qr_title', 'QR code'),
          size: 560,
          children: (close: () => void) => <QrCodeDialog store={store} onClose={close} />,
        }),
      onExport: handleSaveToFiles,
      onBulkCreate: () => openBulkCreate(),
      onExportPostmill: handleExportPostmill,
      pdesignExporting,
      onImportDesign: () => importInputRef.current?.click(),
      onUseInPost: setMedia ? handleExport : undefined,
      onClose: closeModal,
      onCanvasProperties: () => {
        store.getState().setSelectedIds([]);
        openWorkspaceTab('inspector');
      },
      onTogglePanel: (id) => {
        if (id === 'layers' || id === 'brand' || id === 'ai') {
          openWorkspaceTab(id);
          return;
        }
        if (id === 'history') {
          historyPanel.toggle();
          return;
        }
        if (id === 'versions') {
          versionsPanel.toggle();
          return;
        }
        if (id === 'template') {
          templatePanel.toggle();
          return;
        }
        if (id === 'icons') {
          modals.openModal({
            title: translate('panel_icons', 'Icons'),
            children: (close: () => void) => (
              <IconsPanel store={store as any} onClose={close} />
            ),
          });
        }
      },
      onToggleInspector: () => {
        if (mobileLayout || workspaceTab !== 'inspector') {
          if (mobileLayout) setInspectorCollapsed((collapsed) => !collapsed);
          else openWorkspaceTab('inspector');
          return;
        }
        setInspectorCollapsed((collapsed) => !collapsed);
      },
      onToggleSafeZones: () => setShowSafeZones((v) => !v),
      onToggleRulers: () => setShowRulers((v) => !v),
      onTogglePagesBar,
      onToggleTouchpadMode,
      onToggleSnap: () => {
        const st = store.getState();
        st.setSnapEnabled(!st.snapEnabled);
      },
      onFitToScreen: () => store.getState().requestFit(),
      onActualSize: () => store.getState().setZoom(1),
      onShortcuts: () =>
        modals.openModal({
          children: (close: () => void) => (
            <ShortcutsOverlay
              onClose={close}
              videoMode={store.getState().doc.mode === 'video'}
              touchpadMode={touchpadMode}
            />
          ),
        }),
      onTextToOutlines,
      onConvertMode: async () => {
        const st = store.getState();
        if (st.doc.mode === 'image') {
          modals.openModal({
            title: translate('edit_as_video_title', 'Edit as Video'),
            size: 560,
            withCloseButton: false,
            closeOnEscape: false,
            closeOnClickOutside: false,
            children: (close: () => void) => (
              <EditAsVideoDialog
                store={store}
                designAutosave={designAutosave}
                fetchFn={fetch}
                onConverted={(design) => {
                  loadConvertedDesign(store, design);
                  syncDesignLocation(design.id);
                }}
                onClose={close}
              />
            ),
          });
          return;
        }
        const msg = translate('convert_to_image_mode_confirm', 'Convert to image mode? All video tracks and clips will be lost.');
        if (await decision.open({
          description: msg,
          approveLabel: translate('designer_action_convert_mode_convert_to_image_mode', 'Convert to Image Mode'),
          cancelLabel: translate('cancel', 'Cancel'),
          approveDanger: true,
        })) st.setMode('image');
      },
      onToggleShare: handleShare,
      onSelectAll: pixelOps.onSelectAll,
      onSelectInverse: pixelOps.onSelectInverse,
      canEditPixels: pixelOps.canEditPixels,
      onFill: pixelOps.onFill,
      onStroke: pixelOps.onStroke,
      onFilter: pixelOps.onFilter,
      onLastFilter: pixelOps.onLastFilter,
      hasLastFilter: pixelOps.hasLastFilter,
      lastFilterKey: pixelOps.lastFilterKey,
      lastFilterLabel: pixelOps.lastFilterLabel,
      onFlattenFilters: pixelOps.onFlattenFilters,
      hasSmartFilters: pixelOps.hasSmartFilters,
      onAiGenerate: () => openWorkspaceTab('ai'),
      onAiRemoveBg: () =>
        runAi(async (id) => {
          const candidate = await aiRemoveBackground({ fetch, store, elementId: id });
          if (!candidate) throw new Error(translate('designer_bg_result_outdated', 'The design changed while this result was being prepared. Please generate it again.'));
          let preserveAsset = false;
          let applying = false;
          let dismissed = false;
          let discardPromise: Promise<void> | undefined;
          const discard = () => {
            if (preserveAsset || applying) return Promise.resolve();
            if (!discardPromise) {
              discardPromise = discardBackgroundRemovalAsset(fetch, candidate.asset.fileId)
                .catch((err) => {
                  discardPromise = undefined;
                  throw err;
                });
            }
            return discardPromise;
          };
          const dismiss = () => {
            dismissed = true;
            void discard().catch(() => undefined);
          };
          modals.openModal({
            title: translate('designer_review_background_removal', 'Review background removal'),
            size: 720,
            onClose: dismiss,
            onDismiss: dismiss,
            children: (close: () => void) => (
              <BrandKitModalProvider store={store}>
                <BackgroundRemovalDialog
                  originalUrl={candidate.before.src!}
                  asset={candidate.asset}
                  onCancel={async () => {
                    await discard();
                    close();
                  }}
                  onApply={async (fit, sticker) => {
                    applying = true;
                    try {
                      const state = store.getState();
                      const output = state.doc.outputs[state.currentOutput];
                      const applied = await applyAiRemoveBackground({ store, candidate, output, fit, fetch, sticker, preserveAsset });
                      if (applied) {
                        preserveAsset = true;
                        close();
                      } else throw new Error(translate('designer_bg_result_outdated', 'The design changed while this result was being prepared. Please generate it again.'));
                    } finally {
                      applying = false;
                      if (dismissed && !preserveAsset) {
                        void discard().catch(() => undefined);
                      }
                    }
                  }}
                  onSaveSticker={async (settings, brand) => {
                    applying = true;
                    try {
                      await saveStickerToBrand({
                        fetch,
                        doc: store.getState().doc,
                        asset: candidate.asset,
                        settings,
                        brand,
                      });
                      preserveAsset = true;
                    } finally {
                      applying = false;
                      if (dismissed && !preserveAsset) {
                        void discard().catch(() => undefined);
                      }
                    }
                  }}
                />
              </BrandKitModalProvider>
            ),
          });
        }, translate('background_removal_failed', 'Background removal failed')),
      onAiUpscale: (scale) =>
        runAi((id) => aiUpscale({ fetch, store, elementId: id }, scale), translate('upscale_failed', 'Upscale failed')),
      onAiInpaint: () => {
        const id = selectedImageId();
        if (!id) return;
        openWorkspaceTab('inspector');
        toaster.show(translate('draw_mask_ai_tools_inpaint', 'Draw a mask in the inspector’s AI Tools, then Inpaint'), 'success');
      },
      onPathfinderFailure: () =>
        toaster.show(translate('designer_pathfinder_failed', 'Pathfinder could not combine the selected shapes. Try a different selection or operation.'), 'warning'),
    }),
    [
      showSafeZones,
      showRulers,
      showPagesBar,
      touchpadMode,
      onTogglePagesBar,
      onToggleTouchpadMode,
      aiActive,
      mediaOperationAvailable,
      mediaToolAvailable,
      currentDesignId,
      collabEnabled,
      handleShare,
      setMedia,
      closeModal,
      store,
      modals,
      decision,
      historyPanel,
      versionsPanel,
      templatePanel,
      pixelOps,
      fetch,
      toaster,
      handleSave,
      openSaveVersion,
      handleSaveAsTemplate,
      handleExport,
      handleSaveToFiles,
      openBulkCreate,
      handleExportPostmill,
      pdesignExporting,
      designAutosave,
      syncDesignLocation,
      onTextToOutlines,
      onOpenMedia,
      onInsertMedia,
      confirmDiscardIfDirty,
      returnToDesigns,
      returningToDesigns,
      selectedImageId,
      runAi,
      translate,
      openWorkspaceTab,
      mobileLayout,
      workspaceTab,
    ]
  );

  const actions = useDesignerActions(store, ctx);

  const hasInspectorTarget =
    selectedIds.length >= 1 || (docMode === 'video' && !!selectedClip);

  // Global ⌘E → Export and ? → Keyboard Shortcuts (⌘S/⌘K already handled
  // elsewhere; the rest of the shortcut map is canvas-focus-scoped). Ignore
  // while typing in a field.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const tag = t?.tagName;
      const typing = tag === 'INPUT' || tag === 'TEXTAREA' || t?.isContentEditable;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'e') {
        if (typing) return;
        e.preventDefault();
        handleSaveToFiles();
        return;
      }
      // `?` was advertised in the Help menu but never bound.
      if (e.key === '?' && !e.metaKey && !e.ctrlKey && !e.altKey && !typing) {
        e.preventDefault();
        modals.openModal({
          children: (close: () => void) => (
            <ShortcutsOverlay
              onClose={close}
              videoMode={store.getState().doc.mode === 'video'}
              touchpadMode={touchpadMode}
            />
          ),
        });
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [handleSaveToFiles, modals, store, touchpadMode]);

  const mobileWorkspaceSheetOpen = mobileLayout && (
    !inspectorCollapsed || mobileToolsOpen || brandPanel.state.open || layersPanel.state.open
  );
  const handleMobileSheetEscape = useCallback(() => {
    if (!mobileWorkspaceSheetOpen) return false;
    closeMobileSheets();
    return true;
  }, [closeMobileSheets, mobileWorkspaceSheetOpen]);
  // Full screen fills the browser window, not the display: the root goes immersive
  // (fixed inset-0) to cover the app chrome. Modals/dialogs mount at the app root
  // (z 200+) and stay above this z-100 layer.
  const surface = useFullscreenSurface('relative mobile:h-[calc(100dvh-200px)]', {
    automatic: mobileLayout && !showStart,
    onEscape: handleMobileSheetEscape,
  });
  useEffect(() => {
    if (!mobileWorkspaceSheetOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (document.querySelector('[role="dialog"], [role="menu"]')) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest?.('input, textarea, [contenteditable="true"]')) return;
      event.preventDefault();
      event.stopPropagation();
      closeMobileSheets();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [closeMobileSheets, mobileWorkspaceSheetOpen]);

  return (
    <div data-designer-surface className={`flex flex-col h-full w-full overflow-clip bg-newBgColorInner ${surface}`}>
      <div className="flex flex-wrap items-center gap-3 px-3 py-1.5 border-b border-studioBorder bg-newBgColorInner shrink-0 mobile:gap-1 mobile:px-2">
        <div className="flex min-w-[190px] flex-1 items-center gap-2 mobile:min-w-0">
          {setMedia || closeModal ? (
            <Logo size={26} className="" />
          ) : (
            <button
              type="button"
              onClick={() => void returnToDesigns()}
              disabled={returningToDesigns}
              aria-label={translate('designer_back_to_designs', 'Back to designs')}
              data-tooltip-id="tooltip"
              data-tooltip-content={translate('designer_back_to_designs', 'Back to designs')}
              className="w-[26px] h-[26px] p-0 shrink-0 rounded-md hover:bg-designerAccent/10 disabled:opacity-50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent"
            >
              <Logo size={26} className="" />
            </button>
          )}
          {currentBatchId && (
            <a
              href={`/media/designer?batchId=${encodeURIComponent(currentBatchId)}`}
              className="px-2 py-1 rounded-md text-[12px] text-btnPrimaryAccent hover:bg-designerAccent/10 whitespace-nowrap"
            >
              {translate('designer_back_to_batch', 'Back to batch')}
            </a>
          )}
          <DesignerTitle store={store} applyingFilters={!!pixelOps.baking} onMoveFolder={handleMoveFolder} />
        </div>

        <MenuBar
          actions={actions}
          visibleOnMobile={0}
          className="min-[1026px]:max-[1560px]:order-3 min-[1026px]:max-[1560px]:w-full"
        />

        <div className="flex-1 mobile:hidden" />

        <div className="flex items-center gap-1 shrink-0 min-w-0">
          {/* Secondary quick actions collapse in medium/narrow windows; Undo/Redo
              and Export remain in the single narrow top bar. */}
          <button
            onClick={() => undo()}
            className="w-8 h-8 flex items-center justify-center rounded-sm text-textColor hover:bg-studioBorder/30 text-[13px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent"
            title={translate('undo_ctrl_z', 'Undo (Ctrl+Z)')}
            aria-label={translate('undo_ctrl_z', 'Undo (Ctrl+Z)')}
          >
            ↩
          </button>
          <button
            onClick={() => redo()}
            className="w-8 h-8 flex items-center justify-center rounded-sm text-textColor hover:bg-studioBorder/30 text-[13px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent"
            title={translate('redo_ctrl_shift_z', 'Redo (Ctrl+Shift+Z)')}
            aria-label={translate('redo_ctrl_shift_z', 'Redo (Ctrl+Shift+Z)')}
          >
            ↪
          </button>
          <div className="contents maxMedia:hidden">
          <button
            onClick={historyPanel.toggle}
            aria-pressed={historyPanel.state.open}
            className="h-8 px-2 flex items-center gap-1.5 rounded-sm text-textColor hover:bg-studioBorder/30 text-[11px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent"
            title={translate('designer_history', 'History')}
            aria-label={translate('designer_history', 'History')}
          >
            <HistoryIcon size={16} />
            <span className="hidden min-[1800px]:inline">{translate('designer_history', 'History')}</span>
          </button>
          <button
            onClick={versionsPanel.toggle}
            aria-pressed={versionsPanel.state.open}
            className="h-8 px-2 flex items-center gap-1.5 rounded-sm text-textColor hover:bg-studioBorder/30 text-[11px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent"
            title={translate('designer_versions', 'Versions')}
            aria-label={translate('designer_versions', 'Versions')}
          >
            <VersionsIcon size={16} />
            <span className="hidden min-[1800px]:inline">{translate('designer_versions', 'Versions')}</span>
          </button>
          {currentDesignId && (
            <button
              className={`px-2.5 py-1 text-xs rounded border transition-colors ${
                collabEnabled && collabUnavailable
                  ? 'bg-dangerText/10 border-dangerText/30 text-dangerText'
                  : collabEnabled
                    ? 'bg-green-500/20 border-green-500/30 text-green-700 dark:text-green-400'
                    : 'border-studioBorder text-textColor/70 hover:text-textColor'
              }`}
              onClick={handleShare}
              title={collabEnabled
                ? collabUnavailable
                  ? collabUnavailable === 'too_large'
                    ? translate('designer_collaboration_too_large', 'Too large for live collaboration')
                    : translate('designer_collaboration_unavailable', 'Collaboration unavailable')
                  : translate('peers_connected_count', '{{count}} connected', { count: connectedCount })
                : translate('enable_realtime_collaboration', 'Enable real-time collaboration')}
            >
              {collabEnabled
                ? collabUnavailable
                  ? collabUnavailable === 'too_large'
                    ? translate('designer_collaboration_too_large', 'Too large for live collaboration')
                    : translate('designer_collaboration_unavailable', 'Collaboration unavailable')
                  : `👥 ${connectedCount}`
                : translate('share', 'Share')}
            </button>
          )}
          <div className="w-px h-6 bg-studioBorder mx-1" />
          <button
            onClick={ctx.onBrowseTemplates}
            className="px-3 py-1.5 rounded-md text-[12px] border border-studioBorder text-textColor hover:bg-boxHover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent"
          >
            {translate('browse_templates', 'Templates')}
          </button>
          <button
            onClick={handleSave}
            disabled={isSaving}
            className="px-3 py-1.5 rounded-md text-[12px] border border-studioBorder text-textColor hover:bg-boxHover disabled:opacity-50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent"
            aria-label={translate('save_ctrl_s', 'Save (Ctrl+S)')}
            data-tooltip-id="tooltip"
            data-tooltip-content={translate('designer_save_description', 'Save changes to this design')}
          >
            {translate('save', 'Save')}
          </button>
          </div>
          <FullscreenButton className="flex h-8 w-8 shrink-0 items-center justify-center rounded-sm border border-studioBorder text-textColor hover:bg-studioBorder/30 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent" />
          <KebabMenu
            ariaLabel={translate('export', 'Export')}
            align="right"
            width={280}
            triggerClassName={`px-3 py-1.5 rounded-md text-[12px] bg-designerAccent text-white hover:bg-designerAccent/80 font-medium focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-white gap-2 ${
              isSaving ? 'opacity-50 pointer-events-none' : ''
            }`}
            trigger={
              <>
                {translate('export', 'Export')}
                <DropdownArrowIcon size={16} className="text-white" />
              </>
            }
            items={[
              ...(docMode === 'image' ? [{
                label: translate('designer_bulk_title', 'Bulk Create'),
                onClick: () => openBulkCreate(),
              }] : []),
              {
                label: (
                  <span className="block">
                    <span className="block">{translate('designer_save_to_files', 'Save to Files')}</span>
                    <span className="mt-0.5 block text-[11px] leading-4 text-newTableText">
                      {translate('designer_save_to_files_description', 'Export images or videos to your Files library')}
                    </span>
                  </span>
                ),
                onClick: handleSaveToFiles,
              },
              {
                label: (
                  <span className="block">
                    <span className="block">{translate('designer_create_post', 'Create Post')}</span>
                    <span className="mt-0.5 block text-[11px] leading-4 text-newTableText">
                      {translate('designer_create_post_description', 'Export this design and start a new post')}
                    </span>
                  </span>
                ),
                onClick: handleCreatePost,
              },
              ...((!permissions.isResolved || permissions.hasPermission('media', 'create')) ? [
                { divider: true as const },
                {
                  label: translate('sell_design', 'Sell Design'),
                  onClick: openSellDesign,
                },
              ] : []),
            ]}
          />
          {setMedia && (
            <button
              onClick={handleExport}
              disabled={isSaving}
              className="px-4 py-1.5 rounded-md text-[12px] bg-green-600 text-white hover:bg-green-700 disabled:opacity-50 font-medium focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-white"
              aria-label={translate('use_in_post', 'Use in post')}
            >
              {translate('use_in_post', 'Use in post')}
            </button>
          )}
          {closeModal && (
            <>
              <div className="w-px h-6 bg-studioBorder mx-1" />
              <button
                onClick={closeModal}
                className="w-8 h-8 flex items-center justify-center rounded-sm text-textColor hover:bg-studioBorder/30 text-[15px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent"
                title={translate('close', 'Close')}
                aria-label={translate('close_designer', 'Close designer')}
              >
                ✕
              </button>
            </>
          )}
        </div>
      </div>

      {/* Tool options for the active tool — Photoshop's options bar. Image mode
          only: video mode drives the timeline, which owns its own bindings. */}
      <div className="contents mobile:hidden">
        <ToolOptionsBar
          activeTool={activeTool}
          options={activeToolOptions}
          onChange={onToolOptionChange}
        />
      </div>

      <div className="relative flex flex-1 min-h-0 w-full overflow-hidden">
        {/* The tools apply to video as much as to images — a clip is a canvas
            object like any other. */}
        <div className="contents mobile:hidden">
          <ToolRail
            activeTool={activeTool}
            lastToolPerGroup={lastToolPerGroup}
            onSelect={setActiveTool}
            aiAvailable={aiActive}
            onOpenBrand={() => openWorkspaceTab('brand')}
            brandOpen={!inspectorCollapsed && workspaceTab === 'brand'}
          />
        </div>

        {templatePanel.state.open && (
          <FloatingPanel
            title={translate('designer_template_fields', 'Template fields')}
            onClose={() => templatePanel.setOpen(false)}
            position={templatePanel.state}
            onPositionChange={templatePanel.setPosition}
            width={280}
          >
            <TemplateFillPanel store={store as any} />
          </FloatingPanel>
        )}

        {historyPanel.state.open && (
          <FloatingPanel
            title={translate('designer_history', 'History')}
            onClose={() => historyPanel.setOpen(false)}
            position={historyPanel.state}
            onPositionChange={historyPanel.setPosition}
            width={260}
          >
            <HistoryPanel store={store as any} />
          </FloatingPanel>
        )}

        {versionsPanel.state.open && (
          <FloatingPanel
            title={translate('designer_versions', 'Versions')}
            onClose={() => versionsPanel.setOpen(false)}
            position={versionsPanel.state}
            onPositionChange={versionsPanel.setPosition}
            width={320}
          >
            <VersionsPanel store={store as any} onSaveVersion={openSaveVersion} designAutosave={designAutosave} />
          </FloatingPanel>
        )}

        <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-y-auto">
          <div className="relative flex-1 flex min-h-[240px] min-w-0 mobile:min-h-0 mobile:flex-[1_0_auto]">
            <div className="relative flex flex-1 min-w-0 min-h-0" data-designer-canvas-area>
              <DesignerCanvas
                store={store}
                mobileSheetOpen={mobileWorkspaceSheetOpen}
                onMobileSheetDismiss={closeMobileSheets}
                dockedWorkspaceOpen={!mobileLayout && !inspectorCollapsed}
                showSafeZones={showSafeZones}
                showRulers={showRulers}
                safeZonePreset={safeZonePreset}
                touchpadMode={touchpadMode}
                // `useAiActive` returns undefined while loading; the rail treats
                // that as unavailable, so the shortcut gate must too — otherwise
                // W can activate a tool the rail is hiding.
                aiAvailable={aiActive === true}
                onAddImage={onOpenMedia}
                onInsertMedia={insertMedia}
                sendImageAwareness={collabEnabled ? collabData.sendImageAwareness : undefined}
              />
              <SelectionToolbar
                store={store}
                aiActive={aiActive}
                onAiRemoveBg={ctx.onAiRemoveBg}
                onAiUpscale={ctx.onAiUpscale}
                onAiInpaint={ctx.onAiInpaint}
              />
              <CollaborationCursors
                connectedCount={connectedCount}
                peers={docMode === 'video' ? peerTimelines : undefined}
                peerImages={docMode === 'image' ? peerImages : undefined}
                mode={docMode}
                durationMs={currentOutputDurationMs}
                store={store}
              />
            </div>

            {/* Desktop docks beside the canvas area; mobile sheets share its
                overlay bounds without changing the canvas size. */}
            {!mobileLayout && (
              <DesktopWorkspacePanel
                store={store}
                activeTab={workspaceTab}
                onTabChange={setWorkspaceTab}
                onClose={() => setInspectorCollapsed(true)}
                hasInspectorTarget={hasInspectorTarget}
                currentOutput={currentOutput}
                currentOutputSizeKey={currentOutputSizeKey}
                onInsertMedia={insertMedia}
                collapsed={inspectorCollapsed}
              />
            )}

            <MobileWorkspaceSheet
              open={!inspectorCollapsed && mobileLayout}
              title={hasInspectorTarget ? translate('inspector_panel_label', 'Inspector') : translate('canvas_panel_label', 'Canvas')}
              onClose={() => setInspectorCollapsed(true)}
              snap={inspectorSnap}
              onSnapChange={setInspectorSnap}
            >
              <fieldset disabled={currentOutputFrozen} className="contents" aria-disabled={currentOutputFrozen}>
                {hasInspectorTarget ? (
                  <InspectorPanel store={store} />
                ) : (
                  <CanvasInspector
                    key={`canvas-${currentOutput}-${currentOutputSizeKey}`}
                    store={store}
                  />
                )}
              </fieldset>
            </MobileWorkspaceSheet>
            <MobileToolsDialog
              open={mobileLayout && mobileToolsOpen}
              onClose={() => setMobileToolsOpen(false)}
              activeTool={activeTool}
              lastToolPerGroup={lastToolPerGroup}
              aiAvailable={aiActive}
              onSelect={setActiveTool}
              activeToolOptions={activeToolOptions}
              onToolOptionChange={onToolOptionChange}
              onOpenBrand={() => {
                closeMobileSheets();
                brandPanel.setOpen(true);
              }}
            />
            <MobileWorkspaceSheet
              open={mobileLayout && brandPanel.state.open}
              title={translate('brand_label', 'Brand')}
              onClose={() => brandPanel.setOpen(false)}
            >
              <BrandPanel store={store as any} />
            </MobileWorkspaceSheet>
            <MobileWorkspaceSheet
              open={mobileLayout && layersPanel.state.open}
              title={translate('panel_layers', 'Layers')}
              onClose={() => layersPanel.setOpen(false)}
              header={<LayersActions store={store as any} />}
            >
              <LayersPanel
                store={store as any}
                onClose={() => layersPanel.setOpen(false)}
              />
            </MobileWorkspaceSheet>

            {inspectorCollapsed && (
              <button
                onClick={() => openWorkspaceTab(workspaceTab)}
                className="absolute end-0 top-3 z-20 flex min-h-11 items-center gap-2 rounded-s-md border border-e-0 border-studioBorder bg-newBgColorInner px-3 py-2.5 text-[12px] font-medium text-textColor shadow-xl hover:bg-boxHover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-designerAccent focus-visible:ring-inset mobile:hidden"
                title={translate('show_properties', 'Show properties')}
                aria-label={translate('expand_properties_panel', 'Expand properties panel')}
                data-tooltip-id="tooltip"
                data-tooltip-content={translate('show_properties', 'Show properties')}
              >
                <PanelRightOpenIcon size={18} aria-hidden="true" className="rtl:rotate-180" />
                <span>{translate('properties', 'Properties')}</span>
              </button>
            )}
          </div>
          <MobileQuickActions
            store={store}
            onSave={handleSave}
            onOpenTools={() => {
              closeMobileSheets();
              setMobileToolsOpen(true);
            }}
            onToggleInspector={() => {
              const openInspector = inspectorCollapsed;
              closeMobileSheets();
              if (openInspector) setInspectorCollapsed(false);
            }}
          />
          {docMode === 'video' && <VideoTimeline store={store} sendTimelineAwareness={collabData.sendTimelineAwareness} />}
          <PagesPanel store={store} visible={showPagesBar} onContentAdded={onPagesContentAdded} />
          <OutputTabs store={store} onPagesContentAdded={onPagesContentAdded} />
        </div>
      </div>
      <CommandPalette actions={actions} />
      {designLoadError && (
        <div role="alert" className="absolute inset-x-0 top-0 z-40 border-b border-studioBorder bg-newBgColorInner px-4 py-3 text-center text-[13px] text-textColor">
          {translate('designer_design_unavailable', 'This design could not be found or is unavailable in this organization.')}
          <a href="/media/designer" className="ml-2 text-btnPrimaryAccent hover:underline">
            {translate('designer_open_designer_home', 'Open Designer home')}
          </a>
        </div>
      )}
      {showStart && (
        <StartDialog
          store={store}
          fetchFn={fetch}
          onImportSuccess={syncDesignLocation}
          onBulkCreate={openBulkCreate}
          initialBatchId={initialBatchId}
          onDone={() => {
            setStartReview(false);
            setShowStart(false);
          }}
        />
      )}
      {mediaPicker.element}
      <input
        ref={importInputRef}
        type="file"
        accept=".pdesign,.json,application/zip,application/json"
        className="hidden"
        aria-hidden="true"
        onChange={handleImportDesignFile}
      />
    </div>
  );
};

export const Designer: FC<DesignerProps> = (props) => {
  const fetch = useFetch();
  const {
    url: initialAssetUrl,
    source: initialAssetSource,
    downloadLocation: initialAssetDownloadLocation,
    author: initialAssetAuthor,
    authorUrl: initialAssetAuthorUrl,
    width: initialAssetWidth,
    height: initialAssetHeight,
  } = props.initialAsset || {};
  const {
    width: captionWidth,
    height: captionHeight,
  } = props.initialCaptionVideo || {};
  const store = useMemo(() => {
    let w = props.width || 1080;
    let h = props.height || 1080;
    if (initialAssetWidth && initialAssetHeight) {
      w = initialAssetWidth;
      h = initialAssetHeight;
    }
    if (captionWidth && captionHeight) {
      w = captionWidth;
      h = captionHeight;
    }
    const attribution: DesignerAttribution | undefined = initialAssetUrl
      ? {
          source: initialAssetSource,
          url: initialAssetUrl,
          downloadLocation: initialAssetDownloadLocation,
          author: initialAssetAuthor,
          authorUrl: initialAssetAuthorUrl,
        }
      : undefined;
    return createDesignerStore(w, h, attribution, fetch);
  }, [
    props.width,
    props.height,
    initialAssetUrl,
    initialAssetSource,
    initialAssetDownloadLocation,
    initialAssetAuthor,
    initialAssetAuthorUrl,
    initialAssetWidth,
    initialAssetHeight,
    captionWidth,
    captionHeight,
    fetch,
  ]);

  return (
    <BrandKitProvider store={store}>
      <DesignerContent {...props} store={store} />
    </BrandKitProvider>
  );
};

export default Designer;
