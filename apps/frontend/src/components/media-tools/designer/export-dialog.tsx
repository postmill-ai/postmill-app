'use client';

import React, { FC, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Stage, Layer, Rect, Group } from 'react-konva';
import type Konva from 'konva';
import { useRouter } from 'next/navigation';
import useSWR from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import ProviderIcon from '@postmill-ai/frontend/components/shared/provider-icon';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import type { SelectedIntegrations } from '@postmill-ai/frontend/components/composer/store';
import { PicksSocialsComponent } from '@postmill-ai/frontend/components/composer/picks.socials.component';
import { useBrandColors } from './panels/use-brand-colors';
import { useBrandFonts } from './panels/use-brand-fonts';
import { getBrandViolations } from './brand-compliance';
import type { SymbolDefinition } from '@postmill-ai/nestjs-libraries/media/designer-doc/symbols';
import { measureForElement, measureForRichText } from './measure-text';
import {
  layersNeedingRaster,
  outputToSvg,
  svgBackgroundNeedsRaster,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/svg-export';
import { CanvasElements, gradientFillProps, getImageNaturalSize } from './elements';
import { textureFillProps } from './textures';
import type { DesignerDoc, DesignerOutput } from './designer.store';
import {
  pageChildren,
  pageBackground,
  pageCount,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.pages';
import { CHANNEL_PRESETS } from '@postmill-ai/nestjs-libraries/integrations/social/channel-presets';
import type { Integrations } from '@postmill-ai/frontend/components/launches/calendar.context';
import { variantProviders, groupFilesByProvider } from './export-channels';
import { readErrorMessage } from './read-error-message';
import {
  beginNoWorkspaceBatch,
  consumeNoWorkspaceRedirectPending,
  endNoWorkspaceBatch,
  extendNoWorkspaceBatchDeferral,
  isNoWorkspaceRedirectPending,
  markNoWorkspaceRedirectPending,
  navigateToNoWorkspace,
  NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS,
  stashNoWorkspaceSavedMedia,
} from '@postmill-ai/frontend/components/layout/no.workspace';
import { ExportBackgroundImage, isRenderableImage, loadBackgroundImage } from './export-background';
import { mergePosterPoll } from './poster-selection';
import { analyzeDesignerPreflight } from './design-preflight';
import { ExportPreflight } from './export-preflight';
import { openDesignerPreflightFinding } from './preflight-navigation';
import {
  canRetryExport,
  DesignerExportError,
  emptyStaticExportBatch,
  isUncertainUpload,
  MAX_SIMPLE_UPLOAD_BYTES,
  renderOutputWithFallback,
  renderPdfWithDiagnostics,
  runStaticExportBatch,
  uploadExportBlob,
  getDefaultFormat,
  isNoWorkspaceExportFailure,
  type ExportFallbackFormat,
  type StaticExportCompleted,
  type StaticExportFailure,
  type StaticExportPendingUpload,
  type StaticExportBatchState,
  type StaticExportTask,
} from './export-format';

const makeVideoRenderIdempotencyKey = () => {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {}
  return `video-render-${Date.now()}-${Math.random().toString(36).slice(2)}`;
};

const useFocusTrap = (containerRef: React.RefObject<HTMLElement | null>) => {
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const focusable = el.querySelectorAll(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
    );
    const first = focusable[0] as HTMLElement | undefined;
    const last = focusable[focusable.length - 1] as HTMLElement | undefined;

    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Tab') {
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last?.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first?.focus();
        }
      }
    };

    el.addEventListener('keydown', handler);
    const t = setTimeout(() => first?.focus(), 100);
    return () => {
      clearTimeout(t);
      el.removeEventListener('keydown', handler);
    };
  }, [containerRef]);
};

export const outputExportFileBases = (
  outputs: Array<{ name?: string; formatId?: string; width: number; height: number }>
) => {
  const sanitized = outputs.map((output, index) =>
    (output.name || output.formatId || `output_${index + 1}`).replace(/[^a-zA-Z0-9]/g, '_')
  );
  const counts = new Map<string, number>();
  sanitized.forEach((name) => counts.set(name, (counts.get(name) || 0) + 1));
  const reserved = new Set(sanitized.filter((name) => counts.get(name) === 1));
  const emitted = new Set<string>();
  const occurrences = new Map<string, number>();
  return sanitized.map((name, index) => {
    if (counts.get(name) === 1) {
      emitted.add(name);
      return name;
    }
    let occurrence = occurrences.get(name) || 0;
    let candidate: string;
    do {
      occurrence++;
      candidate = `${name}_${outputs[index].width}x${outputs[index].height}_${occurrence}`;
    } while (reserved.has(candidate) || emitted.has(candidate));
    occurrences.set(name, occurrence);
    emitted.add(candidate);
    return candidate;
  });
};

interface ExportDialogProps {
  store: any;
  onClose: () => void;
  /**
   * Entry action from the Export dropdown. When set, ALL outputs (variants)
   * are exported — the per-output/export-all choice is not offered.
   *  - 'save':        options → folder → export → done.
   *  - 'create-post': options → folder → channels → export → one draft per
   *                   selected channel, then redirect into the composer.
   * Unset keeps the legacy behavior (current output, opt-in export-all) used
   * by the composer-embedded "Use in post" button.
   */
  initialAction?: 'save' | 'create-post';
}

type Step = 'options' | 'folder' | 'channels' | 'export' | 'done' | 'video-render' | 'video-rendering';
type FormatValue = 'png' | 'jpeg' | 'transparent' | 'webp' | 'pdf' | 'svg' | 'gif' | 'webp-animated' | 'mp4' | 'webm';

interface FormatDef {
  value: FormatValue;
  label: string;
  showQuality: boolean;
  showScale: boolean;
}

// Static image exports only. `gif`/`webp-animated` are intentionally NOT here:
// a single-frame Konva snapshot can't produce animation, so they only ever
// yielded a misleadingly-named static file. Animated output lives in VIDEO_FORMATS.
const FORMATS: FormatDef[] = [
  { value: 'png', label: 'PNG', showQuality: false, showScale: true },
  { value: 'jpeg', label: 'JPEG', showQuality: true, showScale: true },
  { value: 'transparent', label: 'Transparent PNG', showQuality: false, showScale: true },
  { value: 'webp', label: 'WebP', showQuality: true, showScale: true },
  { value: 'pdf', label: 'PDF', showQuality: false, showScale: false },
  // Vector, so scale is meaningless — an SVG is resolution-independent by
  // construction. Layers SVG cannot express are embedded as bitmaps.
  { value: 'svg', label: 'SVG', showQuality: false, showScale: false },
];

const VIDEO_FORMATS: FormatDef[] = [
  { value: 'mp4', label: 'MP4', showQuality: false, showScale: false },
  { value: 'webm', label: 'WebM', showQuality: false, showScale: false },
  { value: 'gif', label: 'GIF', showQuality: false, showScale: true },
  { value: 'webp-animated', label: 'Animated WebP', showQuality: true, showScale: true },
];

const SCALES = [
  { value: 1, label: '1x' },
  { value: 2, label: '2x' },
  { value: 3, label: '3x' },
];

const QUALITY_MIN = 0.1;
const QUALITY_MAX = 1.0;
const QUALITY_STEP = 0.05;

const mimeFor = (format: FormatValue): string => {
  const mimeMap: Record<string, string> = {
    'png': 'image/png',
    'jpeg': 'image/jpeg',
    'webp': 'image/webp',
    'transparent': 'image/png',
    'gif': 'image/gif',
    'webp-animated': 'image/webp',
    'svg': 'image/svg+xml',
  };
  return mimeMap[format] || 'image/png';
};

const extFor = (format: FormatValue): string => {
  const extMap: Record<string, string> = {
    'png': 'png',
    'jpeg': 'jpg',
    'webp': 'webp',
    'transparent': 'png',
    'gif': 'gif',
    'webp-animated': 'webp',
    'svg': 'svg',
  };
  return extMap[format] || format;
};

interface ExportedFile extends StaticExportCompleted {
  thumbnailPath?: string;
  thumbnailTimestamp?: number;
}

// --- Image preloader ---

const preloadImages = (output: DesignerOutput): Promise<void> => {
  const srcs = new Set<string>();
  if (output.bg?.type === 'image' && output.bg.src) srcs.add(output.bg.src);
  output.children.forEach((el) => {
    if (el.type === 'image' && el.src) srcs.add(el.src);
  });
  if (!srcs.size) return Promise.resolve();
  return Promise.all(
    Array.from(srcs).map(
      (src) =>
        new Promise<void>((resolve) => {
          const img = new Image();
          img.crossOrigin = 'anonymous';
          img.onload = () => resolve();
          img.onerror = () => resolve();
          img.src = src;
        })
    )
  ).then(() => undefined);
};

// --- Render a single output to blob ---

const renderOutputToBlob = async (
  output: DesignerOutput,
  format: FormatValue,
  quality: number,
  pixelRatio: number,
  // Threaded through so an exported PNG contains the symbol instances the
  // canvas shows. Without it they would silently vanish on export.
  symbols?: SymbolDefinition[]
): Promise<Blob | null> => {
  await preloadImages(output);

  const host = document.createElement('div');
  host.style.position = 'fixed';
  host.style.left = '-100000px';
  host.style.top = '0';
  host.style.width = `${output.width}px`;
  host.style.height = `${output.height}px`;
  host.style.pointerEvents = 'none';
  document.body.appendChild(host);

  const root = createRoot(host);
  const stageRef = React.createRef<Konva.Stage>();
  const transparent = format === 'transparent';
  const bg = output.bg;
  const bgGrad =
    bg?.type === 'gradient' ? gradientFillProps(bg.gradient, output.width, output.height) : {};
  const solidBg =
    bg?.type === 'gradient' ? undefined : bg?.color || output.background || '#ffffff';
  const bgImageSrc = bg?.type === 'image' ? bg.src : undefined;
  const bgImage = bgImageSrc ? await loadBackgroundImage(bgImageSrc) : null;
  // The texture is part of the background: it exports with it and is skipped
  // for a transparent export, exactly like the base fill.
  const bgTexture = !transparent && bg?.texture ? textureFillProps(bg.texture) : null;

  try {
    await new Promise<void>((resolve) => {
      root.render(
        <Stage ref={stageRef} width={output.width} height={output.height}>
          <Layer>
            {/* Passed as the backdrop rather than a sibling so an unclipped
                adjustment layer transforms it too — the server reads the whole
                page back, so a sibling background would export differently. */}
            <CanvasElements
              elements={output.children}
              symbols={symbols}
              onSelect={() => {}}
              backdrop={
                transparent ? undefined : (
                  <Group key="__backdrop" listening={false}>
                    <Rect
                      x={0}
                      y={0}
                      width={output.width}
                      height={output.height}
                      fill={solidBg}
                      {...bgGrad}
                    />
                    {bg?.type === 'image' && bgImage && isRenderableImage(bgImage.image, bgImage.failed) && (
                      <ExportBackgroundImage
                        image={bgImage.image}
                        loadFailed={bgImage.failed}
                        width={output.width}
                        height={output.height}
                        focalPoint={bg.focalPoint}
                      />
                    )}
                    {bgTexture && (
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
                )
              }
            />
          </Layer>
        </Stage>
      );
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });

    // The Konva render reads element bitmaps from the shared imageCache, which is
    // populated asynchronously (incl. the cross-origin proxy fallback). Two RAFs
    // aren't enough for a slow/proxied image, so wait until every element src is
    // actually cached (or a deadline).
    {
      const srcs: string[] = [];
      for (const el of output.children) {
        if (el.type === 'image' && el.src) srcs.push(el.src);
      }
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && srcs.some((s) => !getImageNaturalSize(s))) {
        await new Promise((r) => setTimeout(r, 50));
      }
      await new Promise<void>((r) =>
        requestAnimationFrame(() => requestAnimationFrame(() => r()))
      );
    }

    const stage = stageRef.current;
    if (!stage) return null;
    stage.draw();

    const blob = await stage.toBlob({
      pixelRatio,
      mimeType: mimeFor(format),
      ...(format === 'jpeg' || format === 'webp' || format === 'webp-animated' ? { quality } : {}),
    });
    return (blob as Blob | null) ?? null;
  } finally {
    root.unmount();
    host.remove();
  }
};

/**
 * SVG export: translate the document, and bake only what SVG cannot carry.
 *
 * `layersNeedingRaster` names those layers; each is rendered ALONE, at its own
 * box with no rotation and no flip, because the `<g>` wrapper in the SVG
 * re-applies all three. Baking them in would apply each one twice.
 */
const blobDataUrl = (blob: Blob): Promise<string> =>
  new Promise<string>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => resolve('');
    reader.readAsDataURL(blob);
  });

const renderOutputAsSvg = async (
  output: DesignerOutput,
  symbols?: SymbolDefinition[]
): Promise<string> => {
  const ids = layersNeedingRaster(output);
  const rasterized: Record<string, string> = {};

  for (const id of ids) {
    const el = output.children.find((c) => c.id === id);
    if (!el) continue;
    const solo: DesignerOutput = {
      ...output,
      width: Math.max(1, Math.round(el.width)),
      height: Math.max(1, Math.round(el.height)),
      background: '#ffffff',
      bg: undefined,
      children: [
        {
          ...el,
          x: 0,
          y: 0,
          rotation: 0,
          // Flip, like rotation, is re-applied by the `<g>` wrapper — baking it
          // in here flipped the layer twice, back to unflipped.
          flipX: false,
          flipY: false,
          opacity: 1,
          blendMode: undefined,
        },
      ],
    };
    const blob = await renderOutputToBlob(solo, 'transparent', 1, 1, symbols);
    if (!blob) continue;
    rasterized[id] = await blobDataUrl(blob);
    if (!rasterized[id]) delete rasterized[id];
  }

  let rasterizedBackground: string | undefined;
  if (svgBackgroundNeedsRaster(output)) {
    const blob = await renderOutputToBlob({ ...output, children: [] }, 'png', 1, 1, symbols);
    if (blob) rasterizedBackground = await blobDataUrl(blob);
  }

  return outputToSvg(output, {
    rasterized,
    rasterizedBackground,
    // SVG can't wrap or shrink text on its own; the exporter lays the lines out
    // with the same fitter the canvas uses, given a browser measurement.
    measure: (el) => measureForElement(el as never) ?? ((line, size) => line.length * size * 0.6),
    measureRich: (el) =>
      measureForRichText(el as never) ??
      ((text, run) => text.length * run.fontSize * 0.6),
  });
};

/**
 * One page of an output as a standalone output view (doc v8) — same canvas
 * size, the page's own background override and children. The render/export
 * helpers below all take an output, so a page IS one as far as they know.
 */
const outputPageView = (output: DesignerOutput, page: number): DesignerOutput =>
  page <= 0
    ? output
    : {
        ...output,
        bg: pageBackground(output, page),
        children: pageChildren(output, page),
      };

// --- Main component ---

// Connected org channels for the create-post channel step. One hook per
// resource; disabled (null key) unless the dialog was opened with the
// 'create-post' action.
const useOrgChannels = (enabled: boolean) => {
  const fetch = useFetch();
  return useSWR(enabled ? 'designer-export-org-channels' : null, async () => {
    const res = await fetch('/integrations/list');
    if (!res.ok) return [] as Integrations[];
    const json = await res.json().catch(() => null);
    return (Array.isArray(json?.integrations) ? json.integrations : []) as Integrations[];
  }, { revalidateOnFocus: false });
};

export const ExportDialog: FC<ExportDialogProps> = ({ store, onClose, initialAction }) => {
  const fetch = useFetch();
  const toaster = useToaster();
  const t = useT();
  const router = useRouter();
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(dialogRef);

  const forceAllOutputs = !!initialAction;
  const isCreatePost = initialAction === 'create-post';

  const [step, setStep] = useState<Step>('options');
  const stepRef = useRef(step);
  stepRef.current = step;
  const [outputFormats, setOutputFormats] = useState<Record<string, FormatValue>>({});
  const [quality, setQuality] = useState(0.92);
  const [scale, setScale] = useState(1);
  const [exportAll, setExportAll] = useState(false);
  // Page selection per output id (doc v8): absent/empty = ALL pages. PDF
  // ignores this — it flattens every page sequentially by design.
  const [pageSelection, setPageSelection] = useState<Record<string, number[]>>({});
  const [selectedFolderId, setSelectedFolderId] = useState<string | null>(null);
  const [newFolderName, setNewFolderName] = useState('');
  const [exporting, setExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState({ done: 0, total: 0 });
  const [savedFiles, setSavedFiles] = useState<ExportedFile[]>([]);
  const [staticExportFailures, setStaticExportFailures] = useState<StaticExportFailure[]>([]);
  const staticPendingUploadsRef = useRef<StaticExportPendingUpload[]>([]);
  const staticConfigurationVersionRef = useRef(0);
  const staticRenderAbortRef = useRef<AbortController | null>(null);
  const staticRequestPhaseRef = useRef<'idle' | 'render' | 'upload'>('idle');
  const staticAbortAfterUploadRef = useRef(false);
  const staticExportRunRef = useRef(0);
  const [previews, setPreviews] = useState<{ idx: number; dataUrl: string }[]>([]);
  const [loadingPreviews, setLoadingPreviews] = useState(false);
  const previewDoneRef = useRef(false);
  const previewAbortRef = useRef<AbortController | null>(null);
  // Object URLs of the just-exported blobs, keyed by saved file id, so the
  // done step can offer a real browser download alongside the /files copy.
  const downloadUrlsRef = useRef(new Map<string, string>());
  const mountedRef = useRef(true);
  const cancelStaticRender = useCallback(() => {
    if (staticRequestPhaseRef.current === 'upload') {
      staticAbortAfterUploadRef.current = true;
    } else {
      staticRenderAbortRef.current?.abort();
    }
  }, []);
  useEffect(
    () => {
      mountedRef.current = true;
      const downloadUrls = downloadUrlsRef.current;
      return () => {
        mountedRef.current = false;
        previewAbortRef.current?.abort();
        cancelStaticRender();
        downloadUrls.forEach((url) => URL.revokeObjectURL(url));
        downloadUrls.clear();
      };
    },
    [cancelStaticRender]
  );

  const [videoFormat, setVideoFormat] = useState<'mp4' | 'webm' | 'gif' | 'webp-animated'>('mp4');
  const [videoQuality, setVideoQuality] = useState<'low' | 'medium' | 'high'>('medium');
  const [videoBitrateKbps, setVideoBitrateKbps] = useState<number>(5000);
  // 0 = "canvas default" (the composition's own fps); the DTO only takes 24/30/60.
  const [videoFps, setVideoFps] = useState<0 | 24 | 30 | 60>(0);
  // Free multiplier (0.25–4): the 0.5×/1×/2× buttons, the 720p/1080p/4K
  // shorthands and the platform presets all resolve to one.
  const [videoScale, setVideoScale] = useState<number>(1);
  const [normalizeLoudness, setNormalizeLoudness] = useState(true);
  const [posterUrl, setPosterUrl] = useState<string>('');
  const [posterTimeMs, setPosterTimeMs] = useState<number | undefined>();
  const [posterUploading, setPosterUploading] = useState(false);
  const posterUploadInputRef = useRef<HTMLInputElement>(null);
  const [renderedPosterUrl, setRenderedPosterUrl] = useState<string>('');
  const [posterSource, setPosterSource] = useState<'rendered' | 'custom'>('rendered');

  interface RenderJob {
    id: string;
    fileId?: string;
    outputId: string;
    outputName: string;
    format: 'mp4' | 'webm' | 'gif' | 'webp-animated';
    status: string;
    progress: number;
    artifactUrl: string | null;
    thumbnailUrl: string | null;
    generatedThumbnailUrl?: string;
    thumbnailTimestamp?: number;
    alt?: string;
    error: string;
  }
  const [renderJobs, setRenderJobs] = useState<RenderJob[]>([]);
  const renderJobsRef = useRef(renderJobs);
  // Bumped when a fresh batch is enqueued so the poller starts on the new jobs
  // immediately (a retry happens while the rendering step is already open).
  const [pollTick, setPollTick] = useState(0);
  // Layout effect so Retry/Back handlers fired right after Render Failed
  // renders see the committed jobs, never the previous render's list.
  useLayoutEffect(() => {
    renderJobsRef.current = renderJobs;
  }, [renderJobs]);
  // Settings the enqueued batch was started with. Coming Back and starting a
  // render again may only skip outputs that already have an artifact while the
  // settings are unchanged — a format/quality/scale change makes every finished
  // render stale and must re-enqueue the whole batch.
  const renderConfigRef = useRef('');
  const posterSourceRef = useRef(posterSource);
  useEffect(() => {
    posterSourceRef.current = posterSource;
  }, [posterSource]);
  const [isEnqueuing, setIsEnqueuing] = useState(false);
  const enqueueInFlightRef = useRef(false);
  const renderAttemptKeysRef = useRef(new Map<string, string>());
  const renderStatus = useMemo(
    () => {
      if (!renderJobs.length) return '';
      if (renderJobs.some((j) => j.status === 'failed')) return 'failed';
      if (renderJobs.every((j) => j.status === 'completed')) return 'completed';
      // 'skipped' rows are outputs the video-export cap refused. A batch that
      // only has finished + skipped rows is a partial success, not a failure:
      // the dialog must let the user keep the artifacts and retry the gap.
      if (renderJobs.every((j) => j.status === 'completed' || j.status === 'skipped')) {
        return 'partial';
      }
      return 'rendering';
    },
    [renderJobs]
  );
  const renderProgress = useMemo(() => {
    // Rows the cap refused never progress; averaging them in would drag the
    // bar down while the enqueued renders are still running.
    const active = renderJobs.filter((j) => j.status !== 'skipped');
    return active.length
      ? Math.round(active.reduce((sum, j) => sum + j.progress, 0) / active.length)
      : 0;
  }, [renderJobs]);
  const renderError = useMemo(
    () => renderJobs.find((j) => j.error)?.error || '',
    [renderJobs]
  );
  const completedRenderCount = useMemo(
    () => renderJobs.filter((j) => j.status === 'completed' && j.artifactUrl).length,
    [renderJobs]
  );
  // A sibling that is still queued or rendering will finish and charge even if
  // the user leaves this screen, so Back / "Use completed renders" wait for it.
  const hasRunningRender = useMemo(
    () =>
      isEnqueuing ||
      renderJobs.some(
        (j) => j.id && j.status !== 'completed' && j.status !== 'failed' && j.status !== 'skipped'
      ),
    [isEnqueuing, renderJobs]
  );
  const skippedRenderCount = useMemo(
    () => renderJobs.filter((j) => j.status === 'skipped').length,
    [renderJobs]
  );
  const skippedRenderReason = useMemo(
    () => renderJobs.find((j) => j.status === 'skipped')?.error || '',
    [renderJobs]
  );
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const doc: DesignerDoc = store((s: any) => s.doc);
  const multiOutput = doc.outputs.length > 1;
  const isVideoMode = doc.mode === 'video';

  // Platform preset / resolution shorthand math is relative to the canvas the
  // dialog would render (the current output), the same reference the fps
  // "canvas default" label uses.
  const videoCanvasHeight = useMemo(() => {
    const out = doc.outputs[store.getState().currentOutput || 0] as { height?: number } | undefined;
    return out?.height ?? 1080;
  }, [doc.outputs, store]);
  const scaleForHeight = useCallback(
    (h: number) => Math.max(0.25, Math.min(4, Math.round((h / videoCanvasHeight) * 100) / 100)),
    [videoCanvasHeight]
  );

  const permissions = usePermissions();
  const brandColors = useBrandColors();
  const brandFonts = useBrandFonts();
  const brandEnforcement = store((s: any) => s.brandEnforcement);
  const brandAdminOverride = store((s: any) => s.brandAdminOverride);
  const brandViolations = useMemo(
    () =>
      getBrandViolations(doc, {
        enforcement: brandEnforcement,
        adminOverride: brandAdminOverride,
        brandColors,
        brandFonts,
      }),
    [doc, brandEnforcement, brandAdminOverride, brandColors, brandFonts]
  );
  const canAdminOverride = permissions.isAdmin;
  const isBrandCompliant = brandViolations.length === 0 || brandAdminOverride;

  const selectedOutputs = useMemo(() => {
    const state = store.getState();
    // The dropdown actions ('save' / 'create-post') always export every
    // variant; only the legacy entry point offers the current-output choice.
    if (forceAllOutputs || exportAll || !multiOutput) {
      return doc.outputs;
    }
    return [doc.outputs[state.currentOutput]];
  }, [doc.outputs, exportAll, multiOutput, store, forceAllOutputs]);
  const selectedOutputIds = JSON.stringify(selectedOutputs.map((output) => output.id));

  // The render settings that change the bytes a render produces. A resume may
  // only skip outputs that already completed while this is unchanged. Poster
  // and folder are deliberately excluded: polling auto-selects a generated
  // poster, and neither changes the finished video a user already has.
  const videoConfigSignature = useMemo(
    () =>
      JSON.stringify({
        outputs: selectedOutputIds,
        formats: outputFormats,
        videoFormat,
        videoQuality,
        videoBitrateKbps,
        videoFps,
        videoScale,
        normalizeLoudness,
      }),
    [
      selectedOutputIds,
      outputFormats,
      videoFormat,
      videoQuality,
      videoBitrateKbps,
      videoFps,
      videoScale,
      normalizeLoudness,
    ]
  );

  useEffect(() => {
    if (stepRef.current === 'done') return;
    staticConfigurationVersionRef.current += 1;
    cancelStaticRender();
    staticPendingUploadsRef.current = [];
    setSavedFiles([]);
    setStaticExportFailures([]);
    setExportProgress({ done: 0, total: 0 });
    downloadUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
    downloadUrlsRef.current.clear();
  }, [selectedOutputIds, outputFormats, quality, scale, pageSelection, cancelStaticRender]);

  const outputCount = selectedOutputs.length;

  /** Selected 0-based page numbers for an output (all pages when untouched). */
  const pagesForOutput = useCallback(
    (output: DesignerOutput): number[] => {
      const count = pageCount(output);
      const sel = pageSelection[output.id];
      const list = sel && sel.length ? sel : Array.from({ length: count }, (_, i) => i);
      return list.filter((p) => p >= 0 && p < count);
    },
    [pageSelection]
  );

  // Every output as PDF exports one combined PDF (see the allPdf branch below).
  const allPdfOutputs =
    selectedOutputs.length > 0 &&
    selectedOutputs.every((output) => (outputFormats[output.id] || 'png') === 'pdf');
  const exportFileCount = allPdfOutputs
    ? 1
    : selectedOutputs.reduce((total, output) => {
        const format = outputFormats[output.id] || 'png';
        return total + (format === 'pdf' || !('children' in output) ? 1 : pagesForOutput(output).length);
      }, 0);

  const preflight = useMemo(
    () => analyzeDesignerPreflight(
      doc,
      selectedOutputs.map((output) => ({
        outputIndex: doc.outputs.indexOf(output),
        pages: 'children' in output ? pagesForOutput(output) : [0],
      })),
    ),
    [doc, selectedOutputs, pagesForOutput],
  );

  const togglePageSelection = useCallback(
    (output: DesignerOutput, page: number) => {
      const count = pageCount(output);
      setPageSelection((prev) => {
        const current = prev[output.id] ?? Array.from({ length: count }, (_, i) => i);
        const next = current.includes(page)
          ? current.filter((p) => p !== page)
          : [...current, page].sort((a, b) => a - b);
        // Selecting everything again collapses back to "all" (absent key).
        return { ...prev, [output.id]: next.length === count ? [] : next };
      });
    },
    []
  );

  const activeOutputId = useMemo(() => {
    if (selectedOutputs.length === 1) return selectedOutputs[0].id;
    return '';
  }, [selectedOutputs]);

  const activeFormat = useMemo(
    () => (activeOutputId ? outputFormats[activeOutputId] || 'png' : 'png'),
    [activeOutputId, outputFormats]
  );

  const formatDefs = isVideoMode ? VIDEO_FORMATS : FORMATS;
  const activeFormatDef = formatDefs.find((f) => f.value === activeFormat);

  // Format labels are mostly universal file-format acronyms (PNG, JPEG, MP4…) left
  // untranslated; only the descriptive compound labels carry translatable English words.
  const formatLabel = (f: FormatDef): string => {
    if (f.value === 'transparent') return t('designer_format_transparent_png', 'Transparent PNG');
    if (f.value === 'webp-animated') return t('designer_format_webp_animated', 'Animated WebP');
    return f.label;
  };

  useEffect(() => {
    const map: Record<string, FormatValue> = {};
    for (const output of doc.outputs) {
      map[output.id] = isVideoMode ? 'mp4' : getDefaultFormat(output.formatId);
    }
    setOutputFormats((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const [id, fmt] of Object.entries(map)) {
        if (!(id in next)) {
          next[id] = fmt;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [doc.outputs, isVideoMode]);

  const setFormatForOutput = useCallback((outputId: string, fmt: FormatValue) => {
    setOutputFormats((prev) => ({ ...prev, [outputId]: fmt }));
  }, []);

  const setFormatForAll = useCallback((fmt: FormatValue) => {
    setOutputFormats((prev) => {
      const next = { ...prev };
      for (const id of Object.keys(next)) {
        next[id] = fmt;
      }
      return next;
    });
  }, []);

  // --- Folder tree ---

  const { data: folders, mutate: mutateFolders } = useSWR(
    'save-folders',
    async () => {
      const res = await fetch('/files/folders');
      if (!res.ok) return [];
      return res.json();
    }
  );

  const { data: providersMap } = useSWR<Record<string, { type: string; name: string }>>(
    'save-folders-storage-providers',
    async () => {
      const res = await fetch('/settings/storage');
      if (!res.ok) return {};
      const providers = await res.json();
      const map: Record<string, { type: string; name: string }> = {};
      for (const p of providers) map[p.id] = { type: p.type, name: p.name };
      return map;
    },
    { revalidateOnFocus: false, dedupingInterval: 60000 }
  );

  const handleCreateFolder = useCallback(async () => {
    if (!newFolderName.trim()) return;
    await fetch('/files/folders', {
      method: 'POST',
      body: JSON.stringify({ name: newFolderName.trim(), parentId: selectedFolderId }),
    });
    setNewFolderName('');
    mutateFolders();
  }, [newFolderName, selectedFolderId, fetch, mutateFolders]);

  const renderFolderTree = useCallback(
    (items: any[], depth: number = 0): React.ReactNode => {
      return (items || []).map((folder: any) => {
        const providerInfo =
          folder.storageProviderId && providersMap?.[folder.storageProviderId];
        return (
          <div key={folder.id}>
            <button
              type="button"
              className={`flex items-center gap-[8px] px-[8px] py-[6px] rounded-[6px] cursor-pointer text-[13px] transition-all border-0 bg-transparent text-left w-full ${
                selectedFolderId === folder.id
                  ? 'bg-designerAccent/20 text-textColor'
                  : 'text-textColor hover:bg-studioBorder/50'
              }`}
              style={{ paddingLeft: `${12 + depth * 16}px` }}
              onClick={() => setSelectedFolderId(folder.id)}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                <path
                  d="M2 4.5C2 3.39543 2.89543 2.5 4 2.5H5.93934C6.46977 2.5 6.97848 2.71071 7.35355 3.08579L8 3.73223C8.18935 3.92156 8.44705 4.02708 8.71573 4.02708H12C13.1046 4.02708 14 4.92251 14 6.02708V11.5C14 12.6046 13.1046 13.5 12 13.5H4C2.89543 13.5 2 12.6046 2 11.5V4.5Z"
                  fill={selectedFolderId === folder.id ? '#2B5CD3' : 'none'}
                  stroke="currentColor"
                  strokeWidth="1.3"
                />
              </svg>
              <span className="flex-1 truncate">{folder.name}</span>
              {providerInfo && (
                <span className="inline-flex items-center gap-[4px] bg-designerAccent/15 rounded-[4px] px-[5px] py-[2px] text-[11px] text-newTextColor/70">
                  <ProviderIcon
                    identifier={providerInfo.type}
                    name={providerInfo.name}
                    size={14}
                  />
                  {providerInfo.type}
                </span>
              )}
              <span className="text-[11px] text-newTextColor/60">
                {folder._count?.files || 0}
              </span>
            </button>
            {folder.children?.length ? renderFolderTree(folder.children, depth + 1) : null}
          </div>
        );
      });
    },
    [selectedFolderId, providersMap]
  );

  // --- Channels step (create-post action) ---
  const { data: orgChannels, isLoading: channelsLoading } = useOrgChannels(isCreatePost);

  const designProviders = useMemo(() => variantProviders(doc.outputs), [doc.outputs]);

  const matchingChannels = useMemo(
    () =>
      (orgChannels || []).filter(
        (i) => designProviders.includes(i.identifier) && !i.disabled && !i.inBetweenSteps
      ),
    [orgChannels, designProviders]
  );

  // The composer channel picker reads/writes the global launch store, which
  // the designer page never seeds — and which may be LIVE if the designer is
  // embedded in the composer. Snapshot it, seed only the matching channels,
  // and restore on unmount so the pick selection can't leak into (or wipe) a
  // composer session.
  const launchStoreSnapshotRef = useRef<{
    integrations: Integrations[];
    selectedIntegrations: SelectedIntegrations[];
  } | null>(null);

  useEffect(() => {
    if (!isCreatePost || step !== 'channels' || channelsLoading || launchStoreSnapshotRef.current) {
      return;
    }
    const st = useLaunchStore.getState();
    launchStoreSnapshotRef.current = {
      integrations: st.integrations,
      selectedIntegrations: st.selectedIntegrations,
    };
    st.setAllIntegrations(matchingChannels);
    st.setSelectedIntegrations([]);
  }, [isCreatePost, step, channelsLoading, matchingChannels]);

  useEffect(
    () => () => {
      const snapshot = launchStoreSnapshotRef.current;
      if (!snapshot) return;
      const st = useLaunchStore.getState();
      st.setAllIntegrations(snapshot.integrations);
      st.setSelectedIntegrations(
        snapshot.selectedIntegrations.map((s) => ({
          selectedIntegrations: s.integration,
          settings: s.settings,
        }))
      );
    },
    []
  );

  const pickedChannels = useLaunchStore((s) => s.selectedIntegrations);
  const pickedChannelCount = useMemo(
    () =>
      pickedChannels.filter((s) =>
        matchingChannels.some((m) => m.id === s.integration.id)
      ).length,
    [pickedChannels, matchingChannels]
  );

  const [creatingDrafts, setCreatingDrafts] = useState(false);

  const handleClose = useCallback(() => {
    previewAbortRef.current?.abort();
    cancelStaticRender();
    onClose();
  }, [onClose, cancelStaticRender]);

  // --- Step transitions ---

  const goToFolder = useCallback(() => setStep('folder'), []);
  const goToOptions = useCallback(() => setStep('options'), []);
  const goToExport = useCallback(() => {
    if (isVideoMode) {
      setStep('video-render');
    } else {
      setStep('export');
    }
  }, [isVideoMode]);

  // Folder → channels for create-post (the channel pick precedes the export);
  // the save action and the legacy flow go straight to the export step.
  const goNextFromFolder = useCallback(() => {
    if (isCreatePost) {
      setStep('channels');
      return;
    }
    goToExport();
  }, [isCreatePost, goToExport]);

  const goNextFromChannels = useCallback(() => {
    if (pickedChannelCount === 0) return;
    goToExport();
  }, [pickedChannelCount, goToExport]);

  const applyPosterSelection = useCallback(
    async (nextPosterUrl: string, source: 'rendered' | 'custom') => {
      let nextJobs = renderJobsRef.current;
      try {
        const completedJobs = nextJobs.filter((job) => job.status === 'completed' && job.fileId);
        for (const job of completedJobs) {
          const res = await fetch('/files/information', {
            method: 'POST',
            body: JSON.stringify({
              id: job.fileId,
              alt: job.alt || '',
              thumbnail: nextPosterUrl,
              thumbnailTimestamp: job.thumbnailTimestamp ?? 0,
            }),
          });
          if (!res.ok) {
            setRenderJobs(nextJobs);
            const reason = await readErrorMessage(
              res,
              t('designer_poster_save_failed', 'Failed to save poster selection'),
            );
            toaster.show(reason, 'warning');
            return false;
          }
          nextJobs = nextJobs.map((item) =>
            item.id === job.id ? { ...item, thumbnailUrl: nextPosterUrl } : item,
          );
        }
        if (completedJobs.length) setRenderJobs(nextJobs);
        setPosterSource(source);
        setPosterUrl(nextPosterUrl);
        return true;
      } catch {
        setRenderJobs(nextJobs);
        toaster.show(t('designer_poster_save_failed', 'Failed to save poster selection'), 'warning');
        return false;
      }
    },
    [fetch, t, toaster],
  );

  const handlePosterUpload = useCallback(
    async (file: File) => {
      setPosterUploading(true);
      try {
        const formData = new FormData();
        formData.append('file', file);
        if (selectedFolderId) formData.append('folderId', selectedFolderId);
        const res = await fetch('/files/upload-simple', { method: 'POST', body: formData });
        if (!res.ok) {
          const reason = await readErrorMessage(
            res,
            t('designer_poster_upload_failed', 'Poster upload failed'),
          );
          toaster.show(reason, 'warning');
          return;
        }
        const data = await res.json();
        const applied = await applyPosterSelection(data.path, 'custom');
        if (applied) {
          toaster.show(t('designer_custom_poster_selected', 'Custom thumbnail selected'), 'success');
        }
      } catch {
        toaster.show(t('designer_poster_upload_failed', 'Poster upload failed'), 'warning');
      } finally {
        setPosterUploading(false);
      }
    },
    [applyPosterSelection, fetch, selectedFolderId, t, toaster],
  );

  const useCurrentTimelineFrame = useCallback(() => {
    const state = store.getState();
    state.setIsPlaying(false);
    setPosterTimeMs(Math.max(0, Math.round(state.playheadMs || 0)));
  }, [store]);

  const outputFormatFor = useCallback(
    (composition: DesignerDoc['outputs'][number]): RenderJob['format'] => {
      const chosenFormat = outputFormats[composition.id];
      return chosenFormat === 'mp4' ||
        chosenFormat === 'webm' ||
        chosenFormat === 'gif' ||
        chosenFormat === 'webp-animated'
        ? chosenFormat
        : videoFormat;
    },
    [outputFormats, videoFormat]
  );

  const startVideoRender = useCallback(async (retryOutputs?: DesignerDoc['outputs']) => {
    // A double click can fire the handler twice before React re-renders Retry
    // as disabled; guard synchronously so each failed output is enqueued (and
    // charged) exactly once.
    if (enqueueInFlightRef.current) return;
    enqueueInFlightRef.current = true;
    // Re-rendering an accepted output would charge a second video_export
    // credit, so retry replaces only failed/skipped outputs and keeps every
    // other job — including siblings still rendering — tracked.
    const keptJobs = retryOutputs
      ? renderJobsRef.current.filter((j) => j.status !== 'failed' && j.status !== 'skipped')
      : [];
    if (!retryOutputs) setRenderJobs([]);
    renderConfigRef.current = videoConfigSignature;
    setIsEnqueuing(true);
    try {
      const outputsToRender = retryOutputs ?? (exportAll || forceAllOutputs
        ? doc.outputs.filter((o) => 'tracks' in o)
        : [doc.outputs[store.getState().currentOutput || 0]]);
      const jobs: RenderJob[] = [];
      for (let i = 0; i < outputsToRender.length; i++) {
        const composition = outputsToRender[i];
        const outputFormat = outputFormatFor(composition);
        const outputName = composition.name || composition.formatId || `output_${i + 1}`;
        const previousJob = retryOutputs
          ? renderJobsRef.current.find((job) => job.outputId === composition.id)
          : undefined;
        const idempotencyKey = !retryOutputs || previousJob?.id
          ? makeVideoRenderIdempotencyKey()
          : renderAttemptKeysRef.current.get(composition.id) || makeVideoRenderIdempotencyKey();
        renderAttemptKeysRef.current.set(composition.id, idempotencyKey);
        try {
          const res = await fetch('/media/designs/render-video', {
            method: 'POST',
            body: JSON.stringify({
              composition,
              // The DOC index, not the index in this (possibly filtered) render
              // list — a subset render used to mislabel every job after the gap.
              outputIndex: doc.outputs.indexOf(composition),
              format: outputFormat,
              quality: videoQuality === 'high' ? 1 : videoQuality === 'medium' ? 0.7 : 0.4,
              bitrateKbps: videoBitrateKbps,
              scale: videoScale !== 1 ? videoScale : undefined,
              fps: videoFps || undefined,
              normalizeLoudness: normalizeLoudness || undefined,
              posterUrl: posterUrl || undefined,
              posterTimeMs,
              folderId: selectedFolderId || undefined,
              sourceDesignName: store.getState().designName.trim().slice(0, 200) || undefined,
              idempotencyKey,
            }),
          });
          if (res.status === 402) {
            // The org is at its video-export cap. LayoutContext.afterRequest has
            // already shown the payment dialog and offered /billing; every
            // remaining output would hit the same cap and re-open the dialog per
            // output. Stop the batch instead, keeping the renders already
            // enqueued in this pass so they keep polling and land in Files.
            // Record the refused output and everything after it as skipped so
            // the dialog reports a partial batch and offers to retry only the
            // gap — otherwise it says "Render Complete" and a resume re-posts
            // (and re-charges) the renders the user already has.
            // When nothing was enqueued, stay on this step so the user can
            // resume from Start Render after upgrading.
            const reason = await readErrorMessage(
              res,
              t(
                'designer_video_export_limit_reached',
                'Your plan has reached its video export limit.'
              )
            );
            const skipped: RenderJob[] = outputsToRender
              .slice(i)
              .map((skippedComposition, offset) => ({
                // Synthetic ids must not collide with polled job ids and are
                // never polled (status 'skipped' short-circuits the poll).
                id: `skipped:${skippedComposition.id}`,
                outputId: skippedComposition.id,
                outputName:
                  skippedComposition.name ||
                  skippedComposition.formatId ||
                  `output_${i + offset + 1}`,
                format: outputFormatFor(skippedComposition),
                status: 'skipped',
                progress: 0,
                artifactUrl: null,
                thumbnailUrl: null,
                error: reason,
              }));
            if (jobs.length > 0 || keptJobs.length > 0) {
              setRenderJobs([...keptJobs, ...jobs, ...skipped]);
              setStep('video-rendering');
              if (jobs.length > 0) setPollTick((tick) => tick + 1);
            }
            return;
          }
          if (!res.ok) {
            // Surface the server's real reason (400 validation / 409 { error })
            // instead of a bare "failed to enqueue".
            const reason = await readErrorMessage(
              res,
              t('designer_failed_to_enqueue_render_for_name', 'Failed to enqueue render for {{name}}', {
                name: outputName,
              })
            );
            toaster.show(reason, 'warning');
            jobs.push({
              id: '', outputId: composition.id, outputName, format: outputFormat,
              status: 'failed', progress: 0, artifactUrl: null, thumbnailUrl: null, error: reason,
            });
            continue;
          }
          const { id } = await res.json();
          jobs.push({
            id,
            outputId: composition.id,
            outputName,
            format: outputFormat,
            status: 'rendering',
            progress: 0,
            artifactUrl: null,
            thumbnailUrl: null,
            error: '',
          });
        } catch (err) {
          jobs.push({
            id: '', outputId: composition.id, outputName, format: outputFormat,
            status: 'failed', progress: 0, artifactUrl: null, thumbnailUrl: null,
            error: (err as Error).message || t('designer_failed_to_start_render', 'Failed to start render'),
          });
        }
      }

      setRenderJobs([...keptJobs, ...jobs]);
      setStep('video-rendering');
      setPollTick((tick) => tick + 1);
    } finally {
      enqueueInFlightRef.current = false;
      setIsEnqueuing(false);
    }
  }, [doc, store, exportAll, forceAllOutputs, outputFormatFor, videoConfigSignature, videoQuality, videoBitrateKbps, videoFps, videoScale, normalizeLoudness, posterUrl, posterTimeMs, selectedFolderId, fetch, toaster, t]);

  const candidateVideoOutputs = useCallback(
    () =>
      exportAll || forceAllOutputs
        ? doc.outputs.filter((o) => 'tracks' in o)
        : [doc.outputs[store.getState().currentOutput || 0]],
    [doc.outputs, exportAll, forceAllOutputs, store]
  );

  const retryFailedRenders = useCallback(() => {
    startVideoRender(
      candidateVideoOutputs().filter((o) => {
        const job = renderJobsRef.current.find((j) => j.outputId === o.id);
        // A skipped output was refused at the export cap; it has no job yet, so
        // it must be retried after upgrading without touching completed ones.
        return !job || job.status === 'failed' || job.status === 'skipped';
      })
    );
  }, [candidateVideoOutputs, startVideoRender]);

  /**
   * Start Render on the options step. Coming Back from a partial/failed batch
   * keeps the finished renders, so starting again only resumes the outputs that
   * never produced an artifact — a fresh full re-render would charge another
   * video_export credit per completed render. Changing a render setting
   * invalidates the kept batch and starts over.
   */
  const startOrResumeVideoRender = useCallback(() => {
    const jobs = renderJobsRef.current;
    if (!jobs.length || renderConfigRef.current !== videoConfigSignature) {
      void startVideoRender();
      return;
    }
    const candidates = candidateVideoOutputs();
    const finished = new Set(
      jobs.filter((j) => j.status === 'completed').map((j) => j.outputId)
    );
    const remaining = candidates.filter((o) => !finished.has(o.id));
    if (remaining.length === 0) {
      // Everything already has an artifact; show the finished batch again.
      setRenderJobs(jobs.filter((j) => j.status === 'completed'));
      setStep('video-rendering');
      return;
    }
    if (remaining.length < candidates.length) {
      void startVideoRender(remaining);
      return;
    }
    void startVideoRender();
  }, [candidateVideoOutputs, startVideoRender, videoConfigSignature]);

  useEffect(() => {
    if (step !== 'video-rendering' || renderJobsRef.current.length === 0) {
      if (pollRef.current) {
        clearInterval(pollRef.current);
        pollRef.current = null;
      }
      return;
    }

    const poll = async () => {
      try {
        const currentJobs = renderJobsRef.current;
        const pendingJobs = currentJobs.filter((j) =>
          j.id && j.status !== 'completed' && j.status !== 'failed' && j.status !== 'skipped'
        );
        if (pendingJobs.length === 0) return;
        const nextJobs = await Promise.all(
          currentJobs.map(async (job) => {
            if (job.status === 'completed' || job.status === 'failed' || job.status === 'skipped' || !job.id) return job;
            const res = await fetch(`/media/designs/render-video/${job.id}`);
            if (!res.ok) return job;
            const data = await res.json();
            return {
              ...job,
              progress: data.progress || 0,
              status: data.status,
              fileId: data.status === 'completed' ? data.fileId || job.fileId : job.fileId,
              artifactUrl: data.status === 'completed' ? data.artifactUrl || null : job.artifactUrl,
              thumbnailUrl: data.status === 'completed' ? data.thumbnailUrl || null : job.thumbnailUrl,
              generatedThumbnailUrl: data.status === 'completed'
                ? data.generatedPosterUrl || data.thumbnailUrl || job.generatedThumbnailUrl
                : job.generatedThumbnailUrl,
              thumbnailTimestamp: data.status === 'completed'
                ? data.thumbnailTimestamp ?? job.thumbnailTimestamp ?? 0
                : job.thumbnailTimestamp,
              alt: data.status === 'completed' ? data.alt || '' : job.alt,
              error: data.status === 'failed' ? data.errorMessage || t('designer_render_failed', 'Render failed') : job.error,
            };
          })
        );
        const completedJob = nextJobs.find(
          (job) => job.status === 'completed' && job.generatedThumbnailUrl,
        );
        if (completedJob?.generatedThumbnailUrl) {
          setRenderedPosterUrl(completedJob.generatedThumbnailUrl);
          if (posterSourceRef.current === 'rendered') {
            setPosterUrl(completedJob.thumbnailUrl || completedJob.generatedThumbnailUrl);
          }
        }
        setRenderJobs((latestJobs) => mergePosterPoll(currentJobs, nextJobs, latestJobs));
      } catch {}
    };

    poll();
    pollRef.current = setInterval(poll, 2000);
    return () => {
      if (pollRef.current) {
        clearInterval(pollRef.current);
        pollRef.current = null;
      }
    };
  }, [step, fetch, t, pollTick]);

  // Pre-fill alt from the output's alt when exporting
  const getOutputAlt = useCallback(
    (outputId: string): string | undefined => {
      const output = doc.outputs.find((o) => o.id === outputId);
      if (!output || !('children' in output)) return undefined;
      return (output as DesignerOutput).children
        .filter((el) => el.type === 'image')
        .map((el) => el.alt)
        .filter(Boolean)
        .join(' | ') || undefined;
    },
    [doc.outputs]
  );

  // --- Create-post: one draft per selected channel, then composer redirect ---

  const createDraftPosts = useCallback(
    async (files: ExportedFile[]) => {
      const selected = useLaunchStore
        .getState()
        .selectedIntegrations.map((s) => s.integration)
        .filter((i) => designProviders.includes(i.identifier));
      const filesByProvider = groupFilesByProvider(files, doc.outputs);

      setCreatingDrafts(true);
      const created: { postId: string; name: string }[] = [];
      let failed = 0;

      for (const integration of selected) {
        // Every variant of this channel's provider attaches to its draft.
        const providerFiles = filesByProvider[integration.identifier] || [];
        if (!providerFiles.length) continue;
        try {
          const res = await fetch('/posts', {
            method: 'POST',
            body: JSON.stringify({
              type: 'draft',
              date: new Date().toISOString(),
              shortLink: false,
              tags: [],
              posts: [
                {
                  integration: { id: integration.id },
                  // Per-post `type: 'draft'` — create.post.dto skips per-provider
                  // settings validation only for drafts (see manage.modal).
                  type: 'draft',
                  value: [
                    {
                      content: '',
                      image: providerFiles.map((f) => ({
                        id: f.id,
                        path: f.path,
                        alt: f.alt || getOutputAlt(f.outputId) || undefined,
                        ...(f.thumbnailPath
                          ? { thumbnail: f.thumbnailPath, thumbnailTimestamp: f.thumbnailTimestamp ?? 0 }
                          : {}),
                      })),
                    },
                  ],
                },
              ],
            }),
          });
          if (!res.ok) {
            failed++;
            continue;
          }
          const json = await res.json().catch(() => null);
          const first = Array.isArray(json) ? json[0] : null;
          if (first?.postId) {
            created.push({ postId: first.postId, name: integration.name });
          } else {
            failed++;
          }
        } catch {
          failed++;
        }
      }

      if (failed > 0) {
        toaster.show(
          t('designer_failed_to_create_n_drafts', 'Failed to create {{count}} draft', {
            count: failed,
          }),
          'warning'
        );
      }

      if (!created.length) {
        toaster.show(t('designer_failed_to_create_drafts', 'Failed to create drafts'), 'warning');
        setCreatingDrafts(false);
        return;
      }

      if (created.length > 1) {
        toaster.show(
          t(
            'designer_other_drafts_in_composer',
            '{{count}} drafts created — the rest are in Composer → Drafts',
            { count: created.length }
          ),
          'success'
        );
      }

      // Redirect into the first draft's composer. Each channel got its own
      // server-side group; read it back from the created post.
      try {
        const postRes = await fetch(`/posts/${created[0].postId}`);
        const post = postRes.ok ? await postRes.json() : null;
        onClose();
        if (post?.group) {
          router.push(`/posts/post/${post.group}`);
        } else {
          router.push('/posts');
        }
      } catch {
        onClose();
        router.push('/posts');
      }
    },
    [designProviders, doc.outputs, fetch, toaster, t, router, onClose, getOutputAlt]
  );

  const handleVideoDone = useCallback(() => {
    const files: ExportedFile[] = renderJobs
      .filter((j) => j.status === 'completed' && j.artifactUrl)
      .map((j) => ({
        key: `video:${j.id}`,
        id: j.fileId || j.id,
        path: j.artifactUrl || '',
        thumbnailPath: j.thumbnailUrl || posterUrl || undefined,
        thumbnailTimestamp: j.thumbnailTimestamp ?? 0,
        name: `${j.outputName}.${extFor(j.format)}`,
        outputId: j.outputId,
        outputIndex: doc.outputs.findIndex((output) => output.id === j.outputId),
        pageNumber: 0,
      }));
    setSavedFiles(files.length ? files : []);
    if (isCreatePost) {
      // Video renders are already uploaded to the chosen folder by the server
      // pipeline — go straight to draft creation.
      createDraftPosts(files);
      return;
    }
    setStep('done');
  }, [renderJobs, posterUrl, isCreatePost, createDraftPosts, doc.outputs]);

  // --- Upload ---

  const pingDownload = useCallback(async () => {
    const attribution = store.getState().doc.attribution;
    if (attribution?.source === 'unsplash' && attribution.downloadLocation) {
      try {
        await fetch('/media/stock/download', {
          method: 'POST',
          body: JSON.stringify({ downloadLocation: attribution.downloadLocation }),
        });
      } catch {}
    }
  }, [store, fetch]);

  const uploadBlob = useCallback(
    async (blob: Blob, task: StaticExportTask): Promise<{ id: string; path: string }> => {
      const formData = new FormData();
      formData.append('file', blob, task.fileName);
      // Attribution fields are deliberately not sent: the upload DTOs don't
      // declare them, so the global validation pipe (forbidNonWhitelisted)
      // would reject the whole request. The Unsplash download obligation is
      // discharged separately by pingDownload(). Designer provenance is
      // independent metadata supported by both upload DTOs.
      if (selectedFolderId) formData.append('folderId', selectedFolderId);
      const designId = store.getState().designId;
      const output = doc.outputs.find((candidate) => candidate.id === task.outputId);
      if (designId && output?.formatId) {
        formData.append('designId', designId);
        formData.append('outputId', output.id);
        formData.append('formatId', output.formatId);
        formData.append('pageNumber', String(task.pageNumber));
      }
      const sourceDesignName = store.getState().designName.trim().slice(0, 200);
      if (sourceDesignName) formData.append('sourceDesignName', sourceDesignName);

      // Keep buffered uploads small; disk-spool larger files through the server endpoint.
      const endpoint = blob.size > MAX_SIMPLE_UPLOAD_BYTES ? '/files/upload-server' : '/files/upload-simple';
      staticRequestPhaseRef.current = 'upload';
      try {
        const saved = await uploadExportBlob(endpoint, formData, fetch, {
          outputIndex: task.outputIndex,
          pageNumber: task.pageNumber,
          format: task.format,
          scale: task.scale,
        });
        // The dialog may have closed while this upload was in flight; its
        // download URL would never be shown and the unmount cleanup already
        // ran, so creating it would leak the blob until the page reloads.
        if (mountedRef.current) {
          try {
            downloadUrlsRef.current.set(saved.id, URL.createObjectURL(blob));
          } catch {}
        }
        return saved;
      } finally {
        staticRequestPhaseRef.current = 'render';
        if (staticAbortAfterUploadRef.current) {
          staticAbortAfterUploadRef.current = false;
          staticRenderAbortRef.current?.abort();
        }
      }
    },
    [fetch, selectedFolderId, store, doc.outputs]
  );

  // --- Server-side PDF render ---

  const renderPdfOnServer = useCallback(async (outputs?: DesignerOutput[], signal?: AbortSignal): Promise<Blob> => {
    const pdfOutputs = (outputs ?? (selectedOutputs as DesignerOutput[]));
    const pdfDoc: DesignerDoc = { ...doc, outputs: pdfOutputs };
    return renderPdfWithDiagnostics(pdfDoc, fetch, {
      stage: 'render',
      outputIndex: Math.max(0, doc.outputs.findIndex((output) => output.id === pdfOutputs[0]?.id)),
      pageNumber: 0,
      signal,
    });
  }, [doc, selectedOutputs, fetch]);

  // The dialog can close while an upload is still in flight. The upload is
  // deliberately not aborted, so its file lands in Files after the dialog is
  // gone. Report it both immediately (the global toaster outlives the dialog)
  // and as a persistent in-app notice, so the user does not have to discover
  // the row in Files by hand.
  const reportExportAfterClose = useCallback(async (completed: StaticExportCompleted[]) => {
    if (!completed.length) return;
    const count = completed.length;
    // The standalone Files screen opens folders from path segments, not a
    // folderId query param, so link to the root rather than a misleading URL.
    toaster.show(
      t('designer_exported_n_files', 'Exported {{count}} file', { count }),
      'success',
      '/files',
      t('open_in_files', 'Open in Files')
    );
    try {
      await fetch('/notifications/designer-export-complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ count }),
      });
    } catch {}
  }, [fetch, t, toaster]);

  const localizeStaticExportFailure = useCallback((failure: StaticExportFailure) => {
    const diagnostic = failure.diagnostic;
    const stage = diagnostic.stage === 'preview'
      ? t('designer_export_stage_preview', 'Preview')
      : diagnostic.stage === 'upload'
        ? t('designer_export_stage_upload', 'Upload')
        : t('designer_export_stage_render', 'Render');
    const retry = canRetryExport(diagnostic)
      ? diagnostic.stage === 'preview'
        ? t('designer_export_preview_retry_hint', 'You can still try the final export.')
        : t('designer_export_retry_hint', 'Retry this output; completed exports were kept.')
      : isUncertainUpload(diagnostic)
        ? t('designer_export_upload_uncertain', 'The upload outcome is uncertain. Check Files before uploading again.')
        : '';
    let message = failure.message;
    if (diagnostic.kind === 'http') {
      message = failure.serverReason ? `${stage}: ${failure.serverReason}` : t('designer_export_http_failed', '{{stage}} failed with HTTP {{status}}. {{retry}}', {
        stage,
        status: diagnostic.status,
        retry,
      });
    } else if (diagnostic.kind === 'network') {
      message = t('designer_export_network_failed', '{{stage}} could not reach the server. Check your connection. {{retry}}', { stage, retry });
    } else if (diagnostic.kind === 'timeout') {
      message = t('designer_export_timeout_failed', '{{stage}} took too long. {{retry}}', { stage, retry });
    } else if (diagnostic.kind === 'abort') {
      message = t('designer_export_aborted', '{{stage}} was cancelled.', { stage });
    } else if (diagnostic.kind === 'unknown') {
      message = t('designer_export_unknown_failed', '{{stage}} could not be completed. {{retry}}', { stage, retry });
    } else if (diagnostic.kind === 'oversize') {
      const label = diagnostic.format === 'transparent'
        ? t('designer_format_transparent_png', 'Transparent PNG')
        : diagnostic.format.toUpperCase();
      message = t(
        'designer_export_reduce_failed',
        'Could not reduce {{label}} under 50 MB. Choose a smaller scale or JPEG.',
        { label },
      );
    }
    return { ...failure, message: message.trim() };
  }, [t]);

  // --- Thumbnail generation (for step 3) ---

  const generatePreviews = useCallback(async () => {
    if (previewDoneRef.current) return;
    previewDoneRef.current = true;
    previewAbortRef.current?.abort();
    const controller = new AbortController();
    previewAbortRef.current = controller;
    setLoadingPreviews(true);
    const result: { idx: number; dataUrl: string }[] = [];
    let previewError = '';
    try {
      for (let i = 0; i < selectedOutputs.length; i++) {
        const out = selectedOutputs[i];
        if (!('children' in out)) continue;
        try {
          const { blob } = await renderOutputWithFallback(doc, out as DesignerOutput, 'png', 1, 0.25, fetch, {
            stage: 'preview',
            outputIndex: doc.outputs.indexOf(out),
            pageNumber: 0,
            signal: controller.signal,
          });
          result.push({ idx: i, dataUrl: await blobDataUrl(blob) });
        } catch (error) {
          if (controller.signal.aborted) return;
          previewError ||= error instanceof DesignerExportError
            ? localizeStaticExportFailure({
                key: `preview:${out.id}`,
                outputId: out.id,
                outputIndex: doc.outputs.indexOf(out),
                pageNumber: 0,
                stage: 'preview',
                diagnostic: error.diagnostic,
                message: error.message,
                serverReason: error.serverReason,
              }).message
            : t('designer_preview_failed', 'Preview could not be rendered. You can still try the final export.');
        }
      }
      if (controller.signal.aborted) return;
      setPreviews(result);
      if (previewError) toaster.show(previewError, 'warning');
    } finally {
      if (previewAbortRef.current === controller) setLoadingPreviews(false);
    }
  }, [selectedOutputs, doc, fetch, toaster, t, localizeStaticExportFailure]);

  const generatePreviewsRef = useRef(generatePreviews);
  useEffect(() => {
    generatePreviewsRef.current = generatePreviews;
  }, [generatePreviews]);

  useEffect(() => {
    if (step !== 'export') return;
    previewDoneRef.current = false;
    setPreviews([]);
    void generatePreviewsRef.current();
    return () => previewAbortRef.current?.abort();
  }, [step, doc, selectedOutputs]);

  // --- Export handler ---

  const handleExport = useCallback(async (retryFailedOnly = false, retryOutputId?: string) => {
    const run = ++staticExportRunRef.current;
    const configurationVersion = staticConfigurationVersionRef.current;
    if (staticRequestPhaseRef.current !== 'upload') staticRenderAbortRef.current?.abort();
    const controller = new AbortController();
    staticRenderAbortRef.current = controller;
    staticAbortAfterUploadRef.current = false;
    staticRequestPhaseRef.current = 'render';
    // The uploads that already landed before the workspace was lost; the
    // deferred-redirect cleanup in `finally` reports this many.
    let exportedCount = retryFailedOnly ? savedFiles.length : 0;
    // How many of those were already stashed for /no-workspace. Reporting the
    // delta keeps the count right when this runs more than once (a pending
    // redirect at settle, then the `finally`) and when the layout flushes a
    // batch that overran its deferral bound.
    let reportedCount = 0;
    const reportCompletedExports = () => {
      const delta = exportedCount - reportedCount;
      if (delta <= 0) return;
      stashNoWorkspaceSavedMedia(delta);
      reportedCount = exportedCount;
    };
    // Settle the deferred redirect at most once per run. The `finally` repeats
    // the call to cover cancel/throw paths, and it must not stash twice while
    // another batch still owns the navigation.
    let workspaceRedirectSettled = false;
    /**
     * A `NO_WORKSPACE` refusal is deferred while the export batch is in flight
     * (see `components/layout/no.workspace.ts`), so the batch is the only place
     * that can leave the tab. Exports already uploaded stay in the Files
     * library; record how many before routing so /no-workspace can report them
     * instead of leaving the user to find them by hand.
     *
     * Returns true when a redirect was pending for this run.
     */
    const settleDeferredNoWorkspaceRedirect = () => {
      if (workspaceRedirectSettled) return true;
      if (!isNoWorkspaceRedirectPending()) return false;
      workspaceRedirectSettled = true;
      reportCompletedExports();
      markNoWorkspaceRedirectPending();
      if (consumeNoWorkspaceRedirectPending()) navigateToNoWorkspace();
      return true;
    };
    setExporting(true);
    setExportProgress({ done: retryFailedOnly ? savedFiles.length : 0, total: selectedOutputs.length });
    try {
      if (!retryFailedOnly) {
        downloadUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
        downloadUrlsRef.current.clear();
        staticPendingUploadsRef.current = [];
        setSavedFiles([]);
        setStaticExportFailures([]);
        await pingDownload();
      }

      const state = store.getState();
      const baseName = (state.designName || 'design').replace(/[^a-zA-Z0-9]/g, '_');
      const outputFileBases = outputExportFileBases(selectedOutputs);
      const tasks: StaticExportTask[] = [];
      const allPdf = selectedOutputs.every((o) => (outputFormats[o.id] || 'png') === 'pdf');
      const configurationIdentity = JSON.stringify({
        configurationVersion,
        outputs: selectedOutputs.map((output) => ({
          id: output.id,
          format: outputFormats[output.id] || 'png',
          pages: 'children' in output ? pagesForOutput(output as DesignerOutput) : [0],
        })),
        quality,
        scale,
      });
      const taskKey = (outputId: string, pageNumber: number) =>
        `${configurationIdentity}:${outputId}:page:${pageNumber}`;

      if (allPdf) {
        const output = selectedOutputs[0];
        const pdfName = selectedOutputs.length === 1
          ? `${baseName} - ${outputFileBases[0]}.pdf`
          : `${baseName} - Combined.pdf`;
        tasks.push({
          key: taskKey(output.id, 0),
          outputId: output.id,
          outputIndex: doc.outputs.indexOf(output),
          pageNumber: 0,
          format: 'pdf',
          scale: 1,
          fileName: pdfName,
          render: () => renderPdfOnServer(undefined, controller.signal),
        });
      } else {
        for (let i = 0; i < selectedOutputs.length; i++) {
          const output = selectedOutputs[i];
          const fmt = outputFormats[output.id] || 'png';
          const outputName = outputFileBases[i];
          if (fmt === 'pdf') {
            tasks.push({
              key: taskKey(output.id, 0),
              outputId: output.id,
              outputIndex: doc.outputs.indexOf(output),
              pageNumber: 0,
              format: 'pdf',
              scale: 1,
              fileName: `${baseName} - ${outputName}.pdf`,
              render: () => renderPdfOnServer([output as DesignerOutput], controller.signal),
            });
            continue;
          }

          const pageList = 'children' in output ? pagesForOutput(output as DesignerOutput) : [0];
          const suffixPages = 'children' in output && pageCount(output as DesignerOutput) > 1;
          for (const p of pageList) {
            const pageView = outputPageView(output as DesignerOutput, p);
            const pageSuffix = suffixPages ? ` - Page ${p + 1}` : '';
            const taskBase = {
              key: taskKey(output.id, p),
              outputId: output.id,
              outputIndex: doc.outputs.indexOf(output),
              pageNumber: p,
              format: fmt,
              scale,
              alt: getOutputAlt(output.id),
            };
            if (fmt === 'svg') {
              tasks.push({
                ...taskBase,
                fileName: `${baseName} - ${outputName}${pageSuffix}.svg`,
                render: async () => new Blob([await renderOutputAsSvg(pageView, doc.symbols)], {
                  type: 'image/svg+xml',
                }),
              });
              continue;
            }
            tasks.push({
              ...taskBase,
              fileName: `${baseName} - ${outputName}${pageSuffix}.${extFor(fmt)}`,
              render: async () => {
                const { blob, usedFormat, usedQuality, usedScale } = await renderOutputWithFallback(
                  doc,
                  pageView,
                  fmt as ExportFallbackFormat,
                  quality,
                  scale,
                  fetch,
                  {
                    stage: 'render',
                    outputIndex: doc.outputs.indexOf(output),
                    pageNumber: p,
                    signal: controller.signal,
                  },
                );
                if (usedScale !== scale || usedQuality !== quality) {
                  const reduction = [
                    usedScale !== scale ? `${usedScale}x` : '',
                    usedQuality !== quality ? `${Math.round(usedQuality * 100)}% quality` : '',
                  ].filter(Boolean).join(', ');
                  toaster.show(
                    t(
                      'designer_export_reduced_to_fit',
                      'Export reduced to {{reduction}} to stay under 50 MB; the selected format was preserved.',
                      { reduction }
                    ),
                    'warning'
                  );
                }
                return blob;
              },
            });
          }
        }
      }

      const previous = retryFailedOnly
        ? {
            completed: savedFiles,
            failures: staticExportFailures,
            pendingUploads: staticPendingUploadsRef.current,
          }
        : emptyStaticExportBatch();
      let settled = retryFailedOnly ? savedFiles.length : 0;
      setExportProgress({ done: settled, total: tasks.length });
      // Hold the layout's NO_WORKSPACE redirect for the whole batch: uploads
      // already in Files must be reported, not unloaded with the tab. The
      // export deadline is far above a save's, and each settled output re-arms
      // it so only a task that hangs can reach the cap. If a task hangs past
      // the cap, the layout still redirects; the flusher records the outputs
      // that had already uploaded before the tab unloads.
      let batch: StaticExportBatchState;
      const noWorkspaceBatch = beginNoWorkspaceBatch(
        NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS,
        reportCompletedExports,
      );
      try {
        batch = await runStaticExportBatch(tasks, uploadBlob, previous, {
          retryFailedOnly,
          outputId: retryOutputId,
          signal: controller.signal,
          onTaskSettled: (_task, completedCount) => {
            // Track uploads as they land, not only when the whole batch
            // returns: a cap-triggered redirect can interrupt a still-running
            // task after earlier outputs are already in Files.
            exportedCount = completedCount;
            settled += 1;
            setExportProgress({ done: settled, total: tasks.length });
            extendNoWorkspaceBatchDeferral(
              NO_WORKSPACE_EXPORT_BATCH_MAX_DEFERRAL_MS,
              noWorkspaceBatch,
            );
          },
          stopWhen: isNoWorkspaceExportFailure,
        });
      } finally {
        endNoWorkspaceBatch(reportCompletedExports, noWorkspaceBatch);
      }
      exportedCount = batch.completed.length;
      if (staticConfigurationVersionRef.current !== configurationVersion || staticExportRunRef.current !== run) return;
      // A poll may have been the request that noticed the lost workspace; a
      // refusal on this batch's own requests is equally terminal.
      if (batch.failures.some(isNoWorkspaceExportFailure)) {
        markNoWorkspaceRedirectPending();
      }
      if (settleDeferredNoWorkspaceRedirect()) return;
      if (controller.signal.aborted) {
        const alreadyReported = new Set(previous.completed.map((file) => file.key));
        const lateCompleted = batch.completed.filter((file) => !alreadyReported.has(file.key));
        if (lateCompleted.length) await reportExportAfterClose(lateCompleted);
        return;
      }
      const results: ExportedFile[] = batch.completed;
      const failures = batch.failures.map(localizeStaticExportFailure);
      setSavedFiles(results);
      setStaticExportFailures(failures);
      staticPendingUploadsRef.current = batch.pendingUploads;
      setExportProgress({ done: results.length + failures.length, total: tasks.length });

      if (failures.length) {
        toaster.show(
          t(
            'designer_export_incomplete',
            '{{count}} export needs attention. Completed exports were kept.',
            { count: failures.length }
          ),
          'warning'
        );
        return;
      }
      if (!results.length) {
        toaster.show(t('designer_export_failed', 'Export failed'), 'warning');
        return;
      }

      toaster.show(
        t('designer_exported_n_files', 'Exported {{count}} file', {
          count: results.length,
        }),
        'success'
      );
      if (isCreatePost) {
        await createDraftPosts(results);
        return;
      }
      setStep('done');
    } catch (error) {
      if (staticExportRunRef.current === run && !(error instanceof DesignerExportError && error.diagnostic.kind === 'abort')) {
        toaster.show(t('designer_export_failed', 'Export failed'), 'warning');
      }
    } finally {
      if (staticExportRunRef.current === run) {
        // Cancel, a failure, or an unmount must not leave a deferred
        // NO_WORKSPACE unclaimed: without this the tab would sit on a
        // workspace it no longer belongs to.
        settleDeferredNoWorkspaceRedirect();
        setExporting(false);
        staticRequestPhaseRef.current = 'idle';
        staticRenderAbortRef.current = null;
      }
    }
  }, [
    store,
    doc,
    fetch,
    t,
    outputFormats,
    quality,
    scale,
    selectedOutputs,
    pagesForOutput,
    pingDownload,
    renderPdfOnServer,
    uploadBlob,
    toaster,
    getOutputAlt,
    isCreatePost,
    createDraftPosts,
    savedFiles,
    staticExportFailures,
    localizeStaticExportFailure,
    reportExportAfterClose,
  ]);

  const handleUseCompletedExports = useCallback(async () => {
    if (!savedFiles.length) return;
    if (isCreatePost) {
      await createDraftPosts(savedFiles);
      return;
    }
    setStep('done');
  }, [savedFiles, isCreatePost, createDraftPosts]);

  // --- Render ---

  return (
    <div ref={dialogRef} className="flex flex-col gap-4 w-[420px] max-w-full">
      <div className="text-[16px] font-semibold text-textColor">{t('designer_export_design_title', 'Export Design')}</div>

      {/* ---- Step 1: Options ---- */}
      {step === 'options' && (
        <>
          <div className="flex flex-col gap-2">
            <div className="text-[13px] font-medium text-textColor mb-1">{t('designer_format_label', 'Format')}</div>

            {selectedOutputs.map((output) => {
              const fmt = outputFormats[output.id] || 'png';
              const preset = CHANNEL_PRESETS.find((p) => p.id === output.formatId);
              const outPageCount = !isVideoMode && 'children' in output ? pageCount(output as DesignerOutput) : 1;
              return (
                <div key={output.id} className="flex flex-col gap-1">
                <div
                  className="flex items-center justify-between gap-2 px-2 py-1 rounded-[6px] bg-newBgColorInner border border-studioBorder/50"
                >
                  <span className="text-[12px] text-textColor truncate flex-1">
                    {output.name || preset?.name || output.formatId}
                  </span>
                  <select
                    value={fmt}
                    onChange={(e) => setFormatForOutput(output.id, e.target.value as FormatValue)}
                    className="h-[30px] px-2 rounded-[5px] bg-newBgColor border border-studioBorder text-[12px] text-textColor outline-hidden cursor-pointer"
                  >
                    {formatDefs.map((f) => (
                      <option key={f.value} value={f.value}>
                        {formatLabel(f)}
                      </option>
                    ))}
                  </select>
                </div>
                {outPageCount > 1 && fmt !== 'pdf' && (
                  <div className="flex flex-wrap items-center gap-1 px-1" aria-label={t('designer_pages', 'Pages')}>
                    {Array.from({ length: outPageCount }, (_, p) => {
                      const selected = pagesForOutput(output as DesignerOutput).includes(p);
                      return (
                        <button
                          key={p}
                          type="button"
                          onClick={() => togglePageSelection(output as DesignerOutput, p)}
                          aria-pressed={selected}
                          className={`px-1.5 py-0.5 rounded-[4px] text-[10px] border transition-all ${
                            selected
                              ? 'border-designerAccent bg-designerAccent/15 text-btnPrimaryAccent'
                              : 'border-studioBorder text-newTextColor/50 hover:text-textColor'
                          }`}
                        >
                          {t('designer_page_number', 'Page {{number}}', { number: p + 1 })}
                        </button>
                      );
                    })}
                  </div>
                )}
                </div>
              );
            })}

            {selectedOutputs.length > 1 && (
              <div className="flex gap-1 mt-1">
                {formatDefs.map((f) => (
                  <button
                    key={f.value}
                    onClick={() => setFormatForAll(f.value)}
                    className="px-2 py-0.5 rounded-[4px] text-[10px] border border-studioBorder text-newTextColor/65 hover:text-textColor hover:border-newTextColor/40 transition-all"
                  >
                    {t('designer_all_format', 'All {{format}}', { format: formatLabel(f) })}
                  </button>
                ))}
              </div>
            )}
          </div>

          {activeFormatDef?.showQuality && (
            <div className="flex flex-col gap-1">
              <div className="flex justify-between text-[13px] font-medium text-textColor mb-1">
                <span>{t('designer_quality_label', 'Quality')}</span>
                <span className="text-newTextColor/60">{Math.round(quality * 100)}%</span>
              </div>
              <input
                type="range"
                min={QUALITY_MIN}
                max={QUALITY_MAX}
                step={QUALITY_STEP}
                value={quality}
                onChange={(e) => setQuality(parseFloat(e.target.value))}
                className="w-full accent-designerAccent"
              />
            </div>
          )}

          {activeFormatDef?.showScale && (
            <div className="flex flex-col gap-1">
              <div className="text-[13px] font-medium text-textColor mb-1">{t('designer_scale_label', 'Scale')}</div>
              <div className="flex gap-2">
                {SCALES.map((s) => (
                  <button
                    key={s.value}
                    onClick={() => setScale(s.value)}
                    className={`flex-1 h-[36px] rounded-[6px] text-[13px] font-medium transition-all ${
                      scale === s.value
                        ? 'bg-designerAccent text-white'
                        : 'border border-studioBorder text-textColor hover:bg-boxHover'
                    }`}
                  >
                    {s.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {multiOutput && !forceAllOutputs && (
            <label className="flex items-center gap-2 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={exportAll}
                onChange={(e) => setExportAll(e.target.checked)}
                className="accent-designerAccent w-[16px] h-[16px]"
              />
              <span className="text-[13px] text-textColor">
                {exportAll
                  ? t('designer_export_all_n_outputs', 'Export all {{count}} outputs', { count: doc.outputs.length })
                  : t('designer_export_current_output', 'Export current output')}
              </span>
            </label>
          )}

          {forceAllOutputs && (
            <div className="text-[13px] text-newTextColor/60">
              {t('designer_export_all_n_outputs', 'Export all {{count}} outputs', { count: doc.outputs.length })}
            </div>
          )}

          {!multiOutput && !forceAllOutputs && (
            <div className="text-[13px] text-newTextColor/60">
              {t('designer_exporting_current_output', 'Exporting current output')}
            </div>
          )}

          <ExportPreflight
            result={preflight}
            onFinding={(finding) => openDesignerPreflightFinding(store, finding, handleClose)}
          />

          {brandEnforcement && brandViolations.length > 0 && (
            <div className="rounded-[6px] border border-red-400/30 bg-red-400/10 p-2">
              <div className="text-[12px] text-dangerText font-medium mb-1">
                {t('designer_off_brand_elements_detected', 'Off-brand elements detected')}
              </div>
              <ul className="text-[11px] text-newTextColor/60 list-disc pl-4 space-y-0.5 max-h-[100px] overflow-y-auto">
                {brandViolations.slice(0, 4).map((v, i) => (
                  <li key={i}>{t(v.key, v.text, v.vars)}</li>
                ))}
                {brandViolations.length > 4 && (
                  <li>{t('designer_and_n_more', '…and {{count}} more', { count: brandViolations.length - 4 })}</li>
                )}
              </ul>
              {canAdminOverride && (
                <label className="flex items-center gap-2 mt-2 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={brandAdminOverride}
                    onChange={(e) =>
                      store.getState().setBrandAdminOverride(e.target.checked)
                    }
                    className="accent-purple-500 w-[14px] h-[14px]"
                  />
                  <span className="text-[11px] text-newTextColor/70">
                    {t('designer_admin_override_allow_export', 'Admin override — allow export')}
                  </span>
                </label>
              )}
            </div>
          )}

          <div className="flex justify-between gap-2 mt-2">
            <button
              onClick={handleClose}
              className="px-4 h-[38px] rounded-[6px] border border-studioBorder text-[13px] text-textColor hover:bg-boxHover transition-all"
            >
              {t('cancel', 'Cancel')}
            </button>
            <button
              onClick={goToFolder}
              disabled={!isBrandCompliant}
              className="px-4 h-[38px] rounded-[6px] bg-designerAccent text-white text-[13px] font-medium hover:bg-designerAccent/80 disabled:opacity-50 transition-all"
            >
              {t('designer_next_choose_folder', 'Next: Choose Folder')}
            </button>
          </div>
        </>
      )}

      {/* ---- Step 2: Folder ---- */}
      {step === 'folder' && (
        <>
          <div className="text-[13px] font-medium text-textColor">{t('designer_choose_destination_folder', 'Choose destination folder')}</div>

          <div className="max-h-[260px] overflow-y-auto border border-studioBorder rounded-[8px] p-[8px] bg-newBgColorInner">
            <button
              type="button"
              className={`flex items-center gap-[8px] px-[8px] py-[6px] rounded-[6px] cursor-pointer text-[13px] transition-all border-0 bg-transparent text-left w-full ${
                selectedFolderId === null
                  ? 'bg-designerAccent/20 text-textColor'
                  : 'text-textColor hover:bg-studioBorder/50'
              }`}
              onClick={() => setSelectedFolderId(null)}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                <rect
                  x="1"
                  y="2"
                  width="14"
                  height="12"
                  rx="2"
                  stroke="currentColor"
                  strokeWidth="1.3"
                />
                <path d="M1 6H15" stroke="currentColor" strokeWidth="1.3" />
              </svg>
              <span className="flex-1 truncate">{t('designer_all_files_root', 'All Files (root)')}</span>
            </button>
            {folders && renderFolderTree(folders)}
          </div>

          <div className="flex gap-[8px] items-center">
            <input
              type="text"
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              placeholder={t('designer_new_folder_name_placeholder', 'New folder name...')}
              className="flex-1 h-[36px] px-[12px] rounded-[8px] bg-newBgColorInner border border-studioBorder text-[13px] text-textColor outline-hidden focus:border-designerAccent"
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleCreateFolder();
              }}
            />
            <button
              onClick={handleCreateFolder}
              className="px-[12px] h-[36px] rounded-[8px] bg-btnSimple text-textColor text-[13px] hover:bg-boxHover transition-all"
            >
              {t('designer_create', 'Create')}
            </button>
          </div>

          <div className="flex justify-between gap-2 mt-2">
            <button
              onClick={goToOptions}
              className="px-4 h-[38px] rounded-[6px] border border-studioBorder text-[13px] text-textColor hover:bg-boxHover transition-all"
            >
              {t('back', 'Back')}
            </button>
            <button
              onClick={goNextFromFolder}
              className="px-4 h-[38px] rounded-[6px] bg-designerAccent text-white text-[13px] font-medium hover:bg-designerAccent/80 transition-all"
            >
              {isCreatePost
                ? t('designer_next_choose_channels', 'Next: Choose Channels')
                : t('designer_next_export_n_files', 'Next: Export {{count}} file', { count: exportFileCount })}
            </button>
          </div>
        </>
      )}

      {/* ---- Step 2b: Channels (create-post only) ---- */}
      {step === 'channels' && (
        <>
          <div className="text-[13px] font-medium text-textColor">
            {t('designer_choose_channels_title', 'Choose channels')}
          </div>
          <div className="text-[12px] text-newTextColor/60">
            {t(
              'designer_choose_channels_description',
              'Only channels matching this design’s variant types are shown. Each selected channel gets a draft with its matching variant(s) attached.'
            )}
          </div>

          {designProviders.length === 0 && (
            <div className="text-[12px] text-newTextColor/60 text-center py-4 border border-studioBorder rounded-[8px] bg-newBgColorInner">
              {t(
                'designer_no_channel_variants',
                'None of this design’s variants map to a channel type, so there is nothing to post. Use Save to Files instead.'
              )}
            </div>
          )}

          {designProviders.length > 0 && channelsLoading && (
            <div className="text-[12px] text-newTextColor/60 text-center py-4">
              {t('designer_loading_channels_ellipsis', 'Loading channels...')}
            </div>
          )}

          {designProviders.length > 0 && !channelsLoading && matchingChannels.length === 0 && (
            <div className="text-[12px] text-newTextColor/60 text-center py-4 border border-studioBorder rounded-[8px] bg-newBgColorInner">
              {t(
                'designer_no_matching_channels',
                'No connected channels match this design’s variant types. Connect one under Channels first.'
              )}
            </div>
          )}

          {designProviders.length > 0 && !channelsLoading && matchingChannels.length > 0 && (
            <div className="border border-studioBorder rounded-[8px] bg-newBgColorInner p-[8px]">
              <PicksSocialsComponent
                allowedIdentifiers={designProviders}
                transactional={false}
              />
            </div>
          )}

          <div className="flex justify-between gap-2 mt-2">
            <button
              onClick={goToFolder}
              className="px-4 h-[38px] rounded-[6px] border border-studioBorder text-[13px] text-textColor hover:bg-boxHover transition-all"
            >
              {t('back', 'Back')}
            </button>
            <button
              onClick={goNextFromChannels}
              disabled={pickedChannelCount === 0}
              className="px-4 h-[38px] rounded-[6px] bg-designerAccent text-white text-[13px] font-medium hover:bg-designerAccent/80 disabled:opacity-50 transition-all"
            >
              {t('designer_next_save_and_create_post', 'Next: Save & Create Post')}
            </button>
          </div>
        </>
      )}

      {/* ---- Step 3: Export preview & execute ---- */}
      {step === 'export' && (
        <>
          <div className="text-[13px] font-medium text-textColor">
            {t('designer_export_n_files', 'Export {{count}} file', { count: exportFileCount })}
            {outputCount === 1
              ? ` (${(outputFormats[selectedOutputs[0].id] || 'png').toUpperCase()}${outputFormats[selectedOutputs[0].id] !== 'pdf' ? `, ${scale}x` : ''})`
              : ''}
          </div>

          {outputCount > 1 && (
            <div className="flex flex-wrap gap-1 text-[11px] text-newTextColor/60">
              {selectedOutputs.map((o) => {
                const fmt = outputFormats[o.id] || 'png';
                const preset = CHANNEL_PRESETS.find((p) => p.id === o.formatId);
                return (
                  <span key={o.id} className="bg-newBgColorInner px-2 py-0.5 rounded-[4px]">
                    {o.name || preset?.name || o.formatId}: {fmt.toUpperCase()}
                  </span>
                );
              })}
            </div>
          )}

          <div className="flex flex-wrap gap-3 justify-center">
            {loadingPreviews &&
              selectedOutputs.map((_, i) => (
                <div
                  key={i}
                  className="w-[100px] h-[100px] rounded-[6px] bg-newBgColorInner border border-studioBorder animate-pulse flex items-center justify-center"
                >
                  <svg
                    className="animate-spin w-[20px] h-[20px] text-newTextColor/30"
                    viewBox="0 0 24 24"
                    fill="none"
                  >
                    <circle
                      cx="12"
                      cy="12"
                      r="10"
                      stroke="currentColor"
                      strokeWidth="3"
                      strokeDasharray="31.4 31.4"
                    />
                  </svg>
                </div>
              ))}
            {!loadingPreviews &&
              previews.map((p) => (
                <div
                  key={p.idx}
                  className="w-[100px] h-[100px] rounded-[6px] border border-studioBorder overflow-hidden bg-newBgColorInner"
                >
                  {/* eslint-disable-next-line @next/next/no-img-element -- data URL preview */}
                  <img
                    src={p.dataUrl}
                    alt={t('designer_output_n_alt', 'Output {{n}}', { n: p.idx + 1 })}
                    className="w-full h-full object-contain"
                  />
                </div>
              ))}
          </div>

          {staticExportFailures.length > 0 && (
            <div role="alert" className="flex flex-col gap-2 rounded-[6px] border border-red-400/30 bg-red-400/10 p-2">
              <div className="text-[12px] text-dangerText font-medium">
                {t('designer_some_exports_need_attention', 'Some exports need attention')}
              </div>
              {staticExportFailures.map((failure) => {
                const output = doc.outputs[failure.outputIndex];
                return (
                  <div key={failure.key} className="flex items-start justify-between gap-2 text-[11px]">
                    <span className="text-newTextColor/70">
                      {output?.name || output?.formatId || t('designer_output_n_alt', 'Output {{n}}', { n: failure.outputIndex + 1 })}
                      {failure.pageNumber > 0 ? ` · ${t('designer_page_number', 'Page {{number}}', { number: failure.pageNumber + 1 })}` : ''}
                      {' — '}{failure.message}
                    </span>
                    <button
                      type="button"
                      disabled={exporting || creatingDrafts}
                      onClick={() => void handleExport(true, failure.outputId)}
                      className="shrink-0 text-btnPrimaryAccent hover:underline disabled:opacity-50"
                    >
                      {isUncertainUpload(failure.diagnostic)
                        ? t('designer_upload_again', 'Upload again')
                        : t('designer_retry_output', 'Retry output')}
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {savedFiles.length > 0 && (
            <div className="flex flex-col gap-1 rounded-[6px] border border-studioBorder p-2">
              <div className="text-[12px] text-textColor font-medium">
                {t('designer_completed_exports', 'Completed exports')}
              </div>
              {savedFiles.map((file) => {
                const url = downloadUrlsRef.current.get(file.id);
                return url ? (
                  <a
                    key={file.key}
                    href={url}
                    download={file.name}
                    className="text-[11px] text-btnPrimaryAccent hover:underline truncate"
                  >
                    {file.name}
                  </a>
                ) : null;
              })}
            </div>
          )}

          <div className="flex justify-between gap-2 mt-2">
            <button
              onClick={isCreatePost ? () => setStep('channels') : goToFolder}
              disabled={exporting || creatingDrafts}
              className="px-4 h-[38px] rounded-[6px] border border-studioBorder text-[13px] text-textColor hover:bg-boxHover disabled:opacity-50 transition-all"
            >
              {t('back', 'Back')}
            </button>
            {staticExportFailures.length > 0 ? (
              <div className="flex gap-2">
                {savedFiles.length > 0 && (
                  <button
                    onClick={handleUseCompletedExports}
                    disabled={exporting || creatingDrafts}
                    className="px-4 h-[38px] rounded-[6px] bg-designerAccent text-white text-[13px] font-medium hover:bg-designerAccent/80 disabled:opacity-50 transition-all"
                  >
                    {creatingDrafts
                      ? t('designer_creating_drafts_ellipsis', 'Creating drafts...')
                      : t('designer_use_completed_exports', 'Use completed exports')}
                  </button>
                )}
                <button
                  onClick={() => void handleExport(true)}
                  disabled={exporting || creatingDrafts}
                  className="px-4 h-[38px] rounded-[6px] bg-green-600 text-white text-[13px] font-medium hover:bg-green-700 disabled:opacity-50 transition-all"
                >
                  {exporting
                    ? t('designer_exporting_progress', 'Exporting {{done}}/{{total}}…', exportProgress)
                    : t('designer_retry_failed_exports', 'Retry failed')}
                </button>
              </div>
            ) : (
              <button
                onClick={() => void handleExport()}
                disabled={exporting || creatingDrafts}
                className="px-4 h-[38px] rounded-[6px] bg-green-600 text-white text-[13px] font-medium hover:bg-green-700 disabled:opacity-50 transition-all"
              >
                {exporting
                  ? t('designer_exporting_progress', 'Exporting {{done}}/{{total}}…', exportProgress)
                  : creatingDrafts
                    ? t('designer_creating_drafts_ellipsis', 'Creating drafts...')
                    : isCreatePost
                      ? t('designer_save_and_create_post', 'Save & Create Post')
                      : t('designer_export_n_files', 'Export {{count}} file', { count: exportFileCount })}
              </button>
            )}
          </div>
        </>
      )}

      {/* ---- Step 4: Done ---- */}
      {step === 'done' && (
        <>
          <div className="flex flex-col items-center gap-3 py-4">
            <svg width="40" height="40" viewBox="0 0 24 24" fill="none">
              <circle cx="12" cy="12" r="11" fill="#22c55e" stroke="none" />
              <path
                d="M7 12.5l3 3 7-7"
                stroke="white"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <div className="text-[15px] font-semibold text-textColor">
              {t('designer_saved_to_files', 'Saved to /files')}
            </div>
            <div className="text-[13px] text-newTextColor/60 text-center">
              {selectedFolderId
                ? t('designer_n_files_exported_to_folder', '{{count}} file exported to the selected folder', { count: savedFiles.length })
                : t('designer_n_files_exported', '{{count}} file exported', { count: savedFiles.length })}
            </div>

            {previews.length > 0 && (
              <div className="flex flex-wrap gap-2 justify-center mt-2">
                {previews.map((p) => (
                  <div
                    key={p.idx}
                    className="w-[80px] h-[80px] rounded-[4px] border border-studioBorder overflow-hidden bg-newBgColorInner"
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element -- data URL preview */}
                    <img
                      src={p.dataUrl}
                      alt={t('designer_output_n_alt', 'Output {{n}}', { n: p.idx + 1 })}
                      className="w-full h-full object-contain"
                    />
                  </div>
                ))}
              </div>
            )}

            {savedFiles.length > 0 && (
              <div className="flex flex-col gap-1 mt-3 w-full">
                <div className="text-[12px] text-newTextColor/60 text-center">
                  {t(
                    'designer_download_to_computer_hint',
                    'Exports are saved in Media → Files. Download a copy to your computer:'
                  )}
                </div>
                <div className="flex flex-col gap-1 max-h-[140px] overflow-y-auto">
                  {savedFiles.map((f) => {
                    const url = downloadUrlsRef.current.get(f.id);
                    if (!url) return null;
                    return (
                      <a
                        key={f.id}
                        href={url}
                        download={f.name}
                        className="flex items-center gap-2 px-3 h-[32px] rounded-[6px] border border-studioBorder text-[12px] text-textColor hover:bg-boxHover transition-all truncate"
                      >
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" className="shrink-0">
                          <path
                            d="M12 3v12m0 0l-4-4m4 4l4-4M4 21h16"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </svg>
                        <span className="truncate">{f.name}</span>
                      </a>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          <div className="flex justify-end gap-2 mt-2">
            <button
              onClick={handleClose}
              className="px-4 h-[38px] rounded-[6px] border border-studioBorder text-[13px] text-textColor hover:bg-boxHover transition-all"
            >
              {t('close', 'Close')}
            </button>
          </div>
        </>
      )}

      {/* ---- Step 6: Video Render Options ---- */}
      {step === 'video-render' && (
        <>
          <div className="text-[15px] font-semibold text-textColor">{t('designer_render_video_title', 'Render Video')}</div>
          <div className="text-[12px] text-newTextColor/60">
            {t('designer_render_composition_description', 'Render composition as video via the server render pipeline.')}
          </div>

          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1">
              <div className="text-[13px] font-medium text-textColor">{t('designer_platform_presets_label', 'Platform presets')}</div>
              <div className="flex gap-2">
                {([
                  { id: 'tiktok', label: 'TikTok', width: 1080, height: 1920, fps: 30 as const, bitrateKbps: 8000 },
                  { id: 'reels', label: 'Reels', width: 1080, height: 1920, fps: 30 as const, bitrateKbps: 8000 },
                  { id: 'shorts', label: 'Shorts', width: 1080, height: 1920, fps: 30 as const, bitrateKbps: 8000 },
                  { id: 'youtube', label: 'YouTube', width: 1920, height: 1080, fps: 30 as const, bitrateKbps: 12000 },
                ]).map((p) => (
                  <button
                    key={p.id}
                    onClick={() => {
                      setVideoFps(p.fps);
                      setVideoBitrateKbps(p.bitrateKbps);
                      setVideoScale(scaleForHeight(p.height));
                    }}
                    title={`${p.width}×${p.height} · ${p.fps}fps · ${p.bitrateKbps} kbps`}
                    className="flex-1 h-[36px] rounded-[6px] text-[12px] font-medium transition-all border border-studioBorder text-textColor hover:bg-boxHover"
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex flex-col gap-1">
              <div className="text-[13px] font-medium text-textColor">{t('designer_format_label', 'Format')}</div>
              <div className="flex gap-2">
                {(['mp4', 'webm', 'gif', 'webp-animated'] as const).map((f) => (
                  <button
                    key={f}
                    onClick={() => {
                      setVideoFormat(f);
                      setFormatForAll(f);
                    }}
                    className={`flex-1 h-[36px] rounded-[6px] text-[13px] font-medium transition-all ${
                      selectedOutputs.every((output) => (outputFormats[output.id] || 'mp4') === f)
                        ? 'bg-designerAccent text-white'
                        : 'border border-studioBorder text-textColor hover:bg-boxHover'
                    }`}
                  >
                    {f === 'webp-animated' ? 'WebP' : f.toUpperCase()}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex flex-col gap-1">
              <div className="text-[13px] font-medium text-textColor">{t('designer_quality_label', 'Quality')}</div>
              <div className="flex gap-2">
                {(['low', 'medium', 'high'] as const).map((q) => (
                  <button
                    key={q}
                    onClick={() => setVideoQuality(q)}
                    className={`flex-1 h-[36px] rounded-[6px] text-[13px] font-medium capitalize transition-all ${
                      videoQuality === q
                        ? 'bg-designerAccent text-white'
                        : 'border border-studioBorder text-textColor hover:bg-boxHover'
                    }`}
                  >
                    {q === 'low'
                      ? t('designer_quality_low', 'low')
                      : q === 'medium'
                        ? t('designer_quality_medium', 'medium')
                        : t('designer_quality_high', 'high')}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex flex-col gap-1">
              <div className="text-[13px] font-medium text-textColor">{t('designer_bitrate_label', 'Bitrate')}</div>
              <div className="flex items-center gap-2">
                <input
                  type="range"
                  min={1000}
                  max={20000}
                  step={500}
                  value={videoBitrateKbps}
                  onChange={(e) => setVideoBitrateKbps(parseInt(e.target.value, 10))}
                  className="flex-1 accent-designerAccent"
                />
                <span className="text-[12px] text-textColor tabular-nums w-20 text-right">
                  {videoBitrateKbps} kbps
                </span>
              </div>
            </div>

            <div className="flex flex-col gap-1">
              <div className="text-[13px] font-medium text-textColor">{t('designer_resolution_label', 'Resolution')}</div>
              <div className="flex gap-2">
                {([0.5, 1, 2] as const).map((s) => (
                  <button
                    key={s}
                    onClick={() => setVideoScale(s)}
                    className={`flex-1 h-[36px] rounded-[6px] text-[13px] font-medium transition-all ${
                      videoScale === s
                        ? 'bg-designerAccent text-white'
                        : 'border border-studioBorder text-textColor hover:bg-boxHover'
                    }`}
                  >
                    {s === 0.5 ? '0.5×' : s === 1 ? t('designer_resolution_canvas', '1× (canvas)') : '2×'}
                  </button>
                ))}
              </div>
              <div className="flex gap-2">
                {([
                  { h: 720, label: '720p' },
                  { h: 1080, label: '1080p' },
                  { h: 2160, label: '4K' },
                ]).map((r) => (
                  <button
                    key={r.h}
                    onClick={() => setVideoScale(scaleForHeight(r.h))}
                    title={`${r.label} (${Math.round(videoCanvasHeight * scaleForHeight(r.h))}px ${t('designer_resolution_output_height', 'output height')})`}
                    className={`flex-1 h-[30px] rounded-[6px] text-[12px] font-medium transition-all ${
                      videoScale === scaleForHeight(r.h)
                        ? 'bg-designerAccent text-white'
                        : 'border border-studioBorder text-textColor hover:bg-boxHover'
                    }`}
                  >
                    {r.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex flex-col gap-1">
              <div className="text-[13px] font-medium text-textColor">{t('designer_frame_rate_label', 'Frame rate')}</div>
              <div className="flex gap-2">
                {([0, 24, 30, 60] as const).map((f) => (
                  <button
                    key={f}
                    onClick={() => setVideoFps(f)}
                    className={`flex-1 h-[36px] rounded-[6px] text-[13px] font-medium transition-all ${
                      videoFps === f
                        ? 'bg-designerAccent text-white'
                        : 'border border-studioBorder text-textColor hover:bg-boxHover'
                    }`}
                  >
                    {f === 0
                      ? t('designer_fps_canvas_default', 'Canvas ({{fps}} fps)', {
                          fps: (doc.outputs[0] as { fps?: number })?.fps ?? 30,
                        })
                      : `${f}`}
                  </button>
                ))}
              </div>
            </div>

            <label className="flex items-center gap-2 cursor-pointer mt-1">
              <input
                type="checkbox"
                checked={normalizeLoudness}
                onChange={(e) => setNormalizeLoudness(e.target.checked)}
                className="accent-designerAccent w-3.5 h-3.5"
              />
              <span className="text-[13px] text-textColor">{t('designer_normalize_loudness_label', 'Normalize loudness')}</span>
              <span className="text-[11px] text-newTextColor/60">{t('designer_normalize_loudness_hint', '-14 LUFS / -1.5 dBTP (social platform target)')}</span>
            </label>

            <div className="flex flex-col gap-2">
              <div className="text-[13px] font-medium text-textColor">{t('designer_poster_thumbnail_label', 'Poster / Thumbnail')}</div>
              <div className="flex items-center gap-2">
                <input
                  ref={posterUploadInputRef}
                  type="file"
                  aria-label={t('designer_upload_custom_poster', 'Upload custom poster')}
                  accept="image/*"
                  disabled={posterUploading}
                  onChange={async (e) => {
                    const file = e.target.files?.[0];
                    if (file) await handlePosterUpload(file);
                    e.target.value = '';
                  }}
                  className="hidden"
                />
                <button
                  type="button"
                  disabled={posterUploading}
                  onClick={() => posterUploadInputRef.current?.click()}
                  className="px-3 py-1.5 rounded-[5px] border border-studioBorder text-[12px] text-textColor hover:bg-boxHover disabled:opacity-50"
                >
                  {posterUploading
                    ? t('designer_uploading_ellipsis', 'Uploading...')
                    : t('designer_upload_custom_thumbnail', 'Upload custom thumbnail')}
                </button>
                {posterUrl && (
                  <button
                    onClick={() => {
                      setPosterSource('rendered');
                      setPosterUrl('');
                    }}
                    className="text-[11px] text-dangerText hover:text-red-300"
                  >
                    {t('clear', 'Clear')}
                  </button>
                )}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={useCurrentTimelineFrame}
                  className={`px-3 py-1.5 rounded-[5px] text-[12px] ${posterTimeMs !== undefined ? 'bg-designerAccent text-white' : 'border border-studioBorder text-textColor hover:bg-boxHover'}`}
                >
                  {t('designer_use_current_timeline_frame', 'Use current timeline frame')}
                </button>
                {posterTimeMs !== undefined && (
                  <button
                    type="button"
                    onClick={() => setPosterTimeMs(undefined)}
                    className="text-[11px] text-newTextColor/65 hover:text-textColor"
                  >
                    {t('designer_use_midpoint_poster', 'Use midpoint')} ({(posterTimeMs / 1000).toFixed(2)}s)
                  </button>
                )}
              </div>
              {posterUrl && (
                // eslint-disable-next-line @next/next/no-img-element -- stored File preview
                <img
                  src={posterUrl}
                  alt={t('designer_selected_poster_alt', 'Selected poster')}
                  className="w-[96px] h-[96px] rounded-[6px] border border-studioBorder object-cover"
                />
              )}
            </div>

            <div className="text-[11px] text-newTextColor/65 mt-1">
              {t('designer_video_renders_async_description', 'Video renders are processed asynchronously. You can check progress on this screen after starting.')}
            </div>
          </div>

          <div className="flex justify-between gap-2 mt-2">
            <button
              onClick={isCreatePost ? () => setStep('channels') : goToFolder}
              disabled={isEnqueuing}
              className="px-4 h-[38px] rounded-[6px] border border-studioBorder text-[13px] text-textColor hover:bg-boxHover transition-all disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {t('back', 'Back')}
            </button>
            <button
              onClick={() => startOrResumeVideoRender()}
              disabled={isEnqueuing}
              className="px-4 h-[38px] rounded-[6px] bg-green-600 text-white text-[13px] font-medium hover:bg-green-700 disabled:opacity-50 transition-all"
            >
              {isEnqueuing ? t('designer_enqueuing_ellipsis', 'Enqueuing...') : t('designer_start_render', 'Start Render')}
            </button>
          </div>

          {renderError && (
            <div className="text-[12px] text-dangerText mt-2">{renderError}</div>
          )}
        </>
      )}

      {/* ---- Step 7: Video Rendering (polling) ---- */}
      {step === 'video-rendering' && (
        <>
          <div className="flex flex-col items-center gap-3 py-4">
            <div className="text-[15px] font-semibold text-textColor">{t('designer_rendering_video_title', 'Rendering Video')}</div>

            {renderStatus === 'rendering' && (
              <>
                <div className="w-full">
                  <div className="flex justify-between text-[12px] text-newTextColor/60 mb-1">
                    <span>{t('designer_processing_ellipsis', 'Processing...')}</span>
                    <span>{renderProgress}%</span>
                  </div>
                  <div className="w-full h-[8px] rounded-[4px] bg-newBgColorInner border border-studioBorder overflow-hidden">
                    <div
                      className="h-full bg-designerAccent transition-all duration-500 rounded-[4px]"
                      style={{ width: `${Math.max(renderProgress, 5)}%` }}
                    />
                  </div>
                </div>
                <div className="flex items-center gap-2 text-[13px] text-newTextColor/60">
                  <svg className="animate-spin w-[16px] h-[16px]" viewBox="0 0 24 24" fill="none">
                    <circle
                      cx="12"
                      cy="12"
                      r="10"
                      stroke="currentColor"
                      strokeWidth="3"
                      strokeDasharray="31.4 31.4"
                    />
                  </svg>
                  {t('designer_processing_video_render_ellipsis', 'Processing video render...')}
                </div>
              </>
            )}

            {renderStatus === 'completed' && (
              <>
                <svg width="40" height="40" viewBox="0 0 24 24" fill="none">
                  <circle cx="12" cy="12" r="11" fill="#22c55e" stroke="none" />
                  <path d="M7 12.5l3 3 7-7" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                <div className="text-[14px] text-textColor font-medium">{t('designer_render_complete', 'Render Complete')}</div>
                <div className="w-full flex flex-col gap-1">
                  {renderJobs.filter((j) => j.status === 'completed' && j.artifactUrl).map((j) => (
                    <a
                      key={j.id}
                      href={j.artifactUrl || undefined}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-[12px] text-btnPrimaryAccent hover:underline truncate"
                    >
                      {j.outputName}
                    </a>
                  ))}
                </div>

                {(posterUrl || renderedPosterUrl) && (
                  <div className="w-full flex flex-col gap-2 mt-1">
                    <div className="text-[13px] font-medium text-textColor">{t('designer_poster_thumbnail_label', 'Poster / Thumbnail')}</div>
                    <div className="flex items-center gap-3">
                      {/* eslint-disable-next-line @next/next/no-img-element -- stored File preview */}
                      <img
                        src={posterUrl || renderedPosterUrl}
                        alt={posterSource === 'custom'
                          ? t('designer_custom_poster_alt', 'Custom poster')
                          : t('designer_rendered_poster_alt', 'Rendered poster')}
                        className="w-[96px] h-[96px] rounded-[6px] border border-studioBorder object-cover"
                      />
                      <div className="flex flex-col gap-1">
                        {renderedPosterUrl && (
                          <button
                            type="button"
                            disabled={posterUploading}
                            onClick={() => void applyPosterSelection(renderedPosterUrl, 'rendered')}
                            className={`text-[12px] px-3 py-1.5 rounded-[5px] transition-all ${
                              posterSource === 'rendered'
                                ? 'bg-designerAccent text-white'
                                : 'border border-studioBorder text-textColor hover:bg-boxHover'
                            }`}
                          >
                            {t('designer_use_rendered_poster', 'Use rendered poster')}
                          </button>
                        )}
                        <label
                          className={`text-[12px] px-3 py-1.5 rounded-[5px] cursor-pointer transition-all ${
                            posterSource === 'custom'
                              ? 'bg-designerAccent text-white'
                              : 'border border-studioBorder text-textColor hover:bg-boxHover'
                          }`}
                        >
                          <input
                            type="file"
                            aria-label={t('designer_upload_custom_poster', 'Upload custom poster')}
                            accept="image/*"
                            disabled={posterUploading}
                            onChange={async (e) => {
                              const file = e.target.files?.[0];
                              if (file) await handlePosterUpload(file);
                              e.target.value = '';
                            }}
                            className="hidden"
                          />
                          {posterUploading ? t('designer_uploading_ellipsis', 'Uploading...') : t('designer_upload_custom', 'Upload custom')}
                        </label>
                      </div>
                    </div>
                  </div>
                )}
              </>
            )}

            {renderStatus === 'failed' && (
              <>
                <svg width="40" height="40" viewBox="0 0 24 24" fill="none">
                  <circle cx="12" cy="12" r="11" fill="#ef4444" stroke="none" />
                  <path d="M8 8l8 8M16 8l-8 8" stroke="white" strokeWidth="2" strokeLinecap="round" />
                </svg>
                <div className="text-[14px] text-dangerText font-medium">{t('designer_render_failed_title', 'Render Failed')}</div>
                {renderError && (
                  <div className="text-[12px] text-newTextColor/60 text-center">{renderError}</div>
                )}
                {completedRenderCount > 0 && (
                  <div className="text-[12px] text-newTextColor/60 text-center">
                    {t('designer_n_of_m_renders_completed', '{{completed}} of {{total}} renders completed', {
                      completed: completedRenderCount,
                      total: renderJobs.length,
                    })}
                  </div>
                )}
              </>
            )}

            {renderStatus === 'partial' && (
              <>
                <svg width="40" height="40" viewBox="0 0 24 24" fill="none">
                  <circle cx="12" cy="12" r="11" fill="#f59e0b" stroke="none" />
                  <path d="M12 7v6" stroke="white" strokeWidth="2" strokeLinecap="round" />
                  <circle cx="12" cy="16.5" r="1.2" fill="white" />
                </svg>
                <div className="text-[14px] text-textColor font-medium">
                  {t('designer_render_partial_title', 'Render Partially Complete')}
                </div>
                {skippedRenderReason && (
                  <div className="text-[12px] text-newTextColor/60 text-center">{skippedRenderReason}</div>
                )}
                <div className="text-[12px] text-newTextColor/60 text-center">
                  {t('designer_render_skipped_count', '{{skipped}} of {{total}} renders skipped', {
                    skipped: skippedRenderCount,
                    total: renderJobs.length,
                  })}
                </div>
                {completedRenderCount > 0 && (
                  <div className="w-full flex flex-col gap-1">
                    {renderJobs
                      .filter((j) => j.status === 'completed' && j.artifactUrl)
                      .map((j) => (
                        <a
                          key={j.id}
                          href={j.artifactUrl || undefined}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-[12px] text-btnPrimaryAccent hover:underline truncate"
                        >
                          {j.outputName}
                        </a>
                      ))}
                  </div>
                )}
              </>
            )}
          </div>

          <div className="flex justify-between gap-2 mt-2">
            <button
              onClick={() => {
                if (hasRunningRender) return;
                setStep('video-render');
              }}
              disabled={hasRunningRender}
              className="px-4 h-[38px] rounded-[6px] border border-studioBorder text-[13px] text-textColor hover:bg-boxHover transition-all disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {t('back', 'Back')}
            </button>
            {renderStatus === 'completed' && (
              <button
                onClick={handleVideoDone}
                disabled={creatingDrafts}
                className="px-4 h-[38px] rounded-[6px] bg-green-600 text-white text-[13px] font-medium hover:bg-green-700 disabled:opacity-50 transition-all"
              >
                {creatingDrafts
                  ? t('designer_creating_drafts_ellipsis', 'Creating drafts...')
                  : isCreatePost
                    ? t('designer_save_and_create_post', 'Save & Create Post')
                    : t('done', 'Done')}
              </button>
            )}
            {renderStatus === 'partial' && (
              <div className="flex gap-2">
                {completedRenderCount > 0 && (
                  <button
                    onClick={() => {
                      if (hasRunningRender) return;
                      handleVideoDone();
                    }}
                    disabled={creatingDrafts || hasRunningRender}
                    className="px-4 h-[38px] rounded-[6px] bg-designerAccent text-white text-[13px] font-medium hover:bg-designerAccent/80 disabled:opacity-50 transition-all"
                  >
                    {creatingDrafts
                      ? t('designer_creating_drafts_ellipsis', 'Creating drafts...')
                      : isCreatePost
                        ? t('designer_save_and_create_post', 'Save & Create Post')
                        : t('designer_use_completed_renders', 'Use completed renders')}
                  </button>
                )}
                <button
                  onClick={retryFailedRenders}
                  disabled={isEnqueuing}
                  className="px-4 h-[38px] rounded-[6px] bg-green-600 text-white text-[13px] font-medium hover:bg-green-700 disabled:opacity-50 transition-all"
                >
                  {t('designer_retry_skipped', 'Retry skipped')}
                </button>
              </div>
            )}
            {renderStatus === 'failed' && (
              <div className="flex gap-2">
                {completedRenderCount > 0 && (
                  <button
                    onClick={() => {
                      if (hasRunningRender) return;
                      handleVideoDone();
                    }}
                    disabled={creatingDrafts || hasRunningRender}
                    className="px-4 h-[38px] rounded-[6px] bg-designerAccent text-white text-[13px] font-medium hover:bg-designerAccent/80 disabled:opacity-50 transition-all"
                  >
                    {creatingDrafts
                      ? t('designer_creating_drafts_ellipsis', 'Creating drafts...')
                      : isCreatePost
                        ? t('designer_save_and_create_post', 'Save & Create Post')
                        : t('designer_use_completed_renders', 'Use completed renders')}
                  </button>
                )}
                <button
                  onClick={retryFailedRenders}
                  disabled={isEnqueuing}
                  className="px-4 h-[38px] rounded-[6px] bg-green-600 text-white text-[13px] font-medium hover:bg-green-700 disabled:opacity-50 transition-all"
                >
                  {t('retry', 'Retry')}
                </button>
              </div>
            )}
          </div>
          {hasRunningRender && (
            <div className="text-[11px] text-newTextColor/60 text-center" role="status">
              {t(
                'designer_running_renders_block_exit',
                "Wait for these renders to finish — they can't be cancelled and are still charged."
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
};
