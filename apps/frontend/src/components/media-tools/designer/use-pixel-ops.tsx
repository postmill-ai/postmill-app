'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useDecisionModal, useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import type { DesignerElement, DesignerOutput, VideoClip, VideoTrack } from './designer.store';
import { clipIsVideo } from './video-src';
import { sharedStageRef } from './stage-ref';
import {
  ensureBuffer,
  getBuffer,
  commitBuffer,
  discardCommit,
  captureLayerPixels,
  reconcileBuffersWithDoc,
  type CommitResult,
} from './raster-layers';
import {
  fullMask,
  invertMask,
  strokeBand,
  createMask,
  type SelectionMask,
} from './selection-mask';
import { fill, stroke } from '@postmill-ai/nestjs-libraries/media/designer-doc/fill-stroke';
import {
  FillDialog,
  StrokeDialog,
  type FillSettings,
  type StrokeSettings,
} from './fill-stroke-dialog';
import { FilterDialog } from './filter-dialog';
import { runFilter, blendThroughCoverage } from './filter-runner';
import {
  filterById,
  defaultFilterParams,
} from '@postmill-ai/nestjs-libraries/media/designer-doc/filter-descriptors';
import type { FilterParams } from '@postmill-ai/nestjs-libraries/media/designer-doc/filter-ops';
import {
  addSmartFilter,
  flattenSmartFilters,
  rebakeSmartFilters,
} from './smart-filters';
import { clipMediaSourceMatches } from './clip-media';
import { pageChildren } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.pages';

/**
 * The operations that act on PIXELS rather than on the document: the Select
 * menu, Edit ▸ Fill/Stroke, and the Filter menu.
 *
 * They live in one hook because they all need the same three things the action
 * layer cannot reach on its own — the Konva stage (to rasterize a layer), the
 * modals (to ask before rasterizing, and to collect parameters), and the raster
 * buffers (to write into, with undo).
 */

type Store = ReturnType<typeof import('./designer.store').createDesignerStore>;

interface UsePixelOpsArgs {
  store: Store;
  fetchFn: (url: string, init?: RequestInit) => Promise<Response>;
}

/** What a pixel operation runs against, once the target is resolved. */
export interface PixelTarget {
  element: DesignerElement;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
}

const activeOutput = (store: Store): DesignerOutput | undefined =>
  store.getState().doc.outputs[store.getState().currentOutput] as DesignerOutput | undefined;

const activeChildren = (store: Store): DesignerElement[] => {
  const state = store.getState();
  const output = activeOutput(store);
  return output ? pageChildren(output, state.currentPage) : [];
};

/** Layer types whose pixels exist already — anything else must be rasterized. */
const RASTERIZED_TYPES = new Set(['raster', 'image', 'icon']);

const DEFAULT_FILL: FillSettings = {
  contents: 'color',
  color: '#000000',
  blendMode: 'normal',
  opacity: 1,
  preserveTransparency: false,
};

const DEFAULT_STROKE: StrokeSettings = {
  ...DEFAULT_FILL,
  width: 3,
  location: 'inside',
};

/** A layer's filter recipe, for spotting that it changed. `src` is deliberately
 *  not part of it: the re-bake writes `src`, and including it would loop. */
const stackSignature = (el: Pick<DesignerElement, 'smartFilters'>): string =>
  JSON.stringify(el.smartFilters || []);

export const usePixelOps = ({ store, fetchFn }: UsePixelOpsArgs) => {
  const decision = useDecisionModal();
  const modals = useModals();
  const toaster = useToaster();
  const t = useT();

  /** The layer currently being re-baked, so the UI can say so. */
  const [baking, setBaking] = useState<string | null>(null);

  /**
   * In-flight re-bakes, keyed by layer/clip id. A recipe edit while a bake is
   * still running must win — the older bake's pixels describe a recipe the
   * layer no longer has, so its worker is aborted and its completion ignored.
   * Object identity is the generation token: a newer run replaces the entry.
   */
  const rebakeRuns = useRef(new Map<string, AbortController>());
  /** Cancels the in-flight destructive filter on unmount or a newer run. */
  const destructiveFilter = useRef<AbortController | null>(null);

  const beginRebakeRun = useCallback((key: string): AbortController => {
    const runs = rebakeRuns.current;
    runs.get(key)?.abort();
    const controller = new AbortController();
    runs.set(key, controller);
    return controller;
  }, []);

  const isCurrentRun = useCallback(
    (key: string, controller: AbortController): boolean =>
      rebakeRuns.current.get(key) === controller,
    []
  );

  /** Remove an upload whose write was refused and tell the user the layer was not saved. */
  /**
   * Remove an upload that will not be used. `refusedWrite` marks a write the
   * store refused (target missing, locked or frozen): the user is told the
   * layer was not saved (KAN-2787). Superseded or stale bakes stay silent
   * unless the delete fails (KAN-2830).
   */
  const discardRefusedCommit = useCallback(
    async (result: CommitResult | null, refusedWrite = false) => {
      const discarded = await discardCommit(result, fetchFn);
      if (discarded && !refusedWrite) return;
      toaster.show(
        discarded
          ? t(
              'designer_layer_save_failed',
              "Couldn't save that layer. It may be missing, locked, or frozen."
            )
          : t(
              'designer_layer_cleanup_failed',
              "Couldn't save that layer, and the uploaded copy couldn't be deleted. It remains stored."
            ),
        'warning'
      );
    },
    [fetchFn, toaster, t]
  );

  // Unmount cancels everything in flight — a completion landing after the
  // designer is gone would write into a store nobody is watching.
  useEffect(() => {
    const runs = rebakeRuns.current;
    return () => {
      for (const controller of runs.values()) controller.abort();
      runs.clear();
      destructiveFilter.current?.abort();
    };
  }, []);

  // ── Select menu ──────────────────────────────────────────────────────────

  const onSelectAll = useCallback(() => {
    const out = activeOutput(store);
    if (!out) return;
    store.getState().setSelection(fullMask(out.width, out.height));
  }, [store]);

  const onSelectInverse = useCallback(() => {
    const current = store.getState().selection;
    if (!current) return;
    store.getState().setSelection(invertMask(current));
  }, [store]);

  // ── Target resolution ────────────────────────────────────────────────────

  /** The single selected layer, or undefined when the selection isn't one layer. */
  const selectedLayer = useCallback((): DesignerElement | undefined => {
    const st = store.getState();
    if (st.selectedIds.length !== 1) return undefined;
    return activeChildren(store).find((c) => c.id === st.selectedIds[0]);
  }, [store]);

  const canEditPixels = useCallback(() => {
    const el = selectedLayer();
    return !!el && !el.locked && el.type !== 'group' && el.type !== 'adjustment';
  }, [selectedLayer]);

  /**
   * Rasterize a layer in place: capture what it currently draws, replace it with
   * a `raster` layer holding those pixels.
   *
   * Photoshop asks before doing this because it is destructive — the text stops
   * being text — so the caller must have confirmed first.
   */
  const rasterizeLayer = useCallback(
    (el: DesignerElement): HTMLCanvasElement | null => {
      const captured = captureLayerPixels(sharedStageRef.current, el);
      if (!captured) return null;

      // The buffer is already seeded from the capture; now turn the layer into
      // a raster one. `src` stays empty until the operation commits and uploads.
      store.getState().updateElement(el.id, {
        type: 'raster',
        src: undefined,
        fileId: undefined,
      });
      return captured;
    },
    [store]
  );

  /**
   * Resolve the layer a pixel operation should write into, rasterizing first if
   * that is what it takes and the user agrees.
   */
  const resolveTarget = useCallback(async (): Promise<PixelTarget | null> => {
    const el = selectedLayer();
    if (!el) {
      toaster.show(t('designer_select_a_layer_first', 'Select a layer first'), 'warning');
      return null;
    }

    let canvas: HTMLCanvasElement | null = null;

    if (RASTERIZED_TYPES.has(el.type)) {
      canvas = getBuffer(el.id) || null;
      if (!canvas) {
        // An image layer has pixels on screen but no buffer yet — capture them.
        canvas = rasterizeLayer(el);
      }
    } else {
      const ok = await decision.open({
        title: t('designer_rasterize_layer', 'Rasterize layer?'),
        description: t(
          'designer_rasterize_layer_body',
          'This layer must be rasterized before pixels can be edited. It will no longer be editable as {{type}}.',
          { type: el.type }
        ),
        approveLabel: t('designer_rasterize', 'Rasterize'),
        cancelLabel: t('cancel', 'Cancel'),
        approveDanger: true,
      });
      if (!ok) return null;
      canvas = rasterizeLayer(el);
    }

    if (!canvas) {
      toaster.show(t('designer_couldnt_read_layer', "Couldn't read that layer's pixels"), 'warning');
      return null;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    // Re-read: rasterizing rewrote the element.
    const fresh = activeChildren(store).find((c) => c.id === el.id) || el;
    return { element: fresh, canvas, ctx };
  }, [selectedLayer, decision, rasterizeLayer, store, toaster, t]);

  /**
   * The selection, resampled into the target layer's local pixel space.
   *
   * Masks are canvas-sized and layers are not, so this conversion has to happen
   * exactly once, here — every operation downstream then works in layer space
   * and never has to think about selections at all.
   */
  const coverageFor = useCallback(
    (target: PixelTarget): Uint8ClampedArray => {
      const { canvas, element } = target;
      const out = new Uint8ClampedArray(canvas.width * canvas.height);
      const selection: SelectionMask | null = store.getState().selection;

      if (!selection) {
        // No selection means the whole layer, which is what Photoshop does.
        out.fill(255);
        return out;
      }

      const scaleX = element.width / canvas.width;
      const scaleY = element.height / canvas.height;
      for (let y = 0; y < canvas.height; y++) {
        for (let x = 0; x < canvas.width; x++) {
          const docX = Math.round(element.x + x * scaleX);
          const docY = Math.round(element.y + y * scaleY);
          out[y * canvas.width + x] =
            docX >= 0 && docY >= 0 && docX < selection.width && docY < selection.height
              ? selection.data[docY * selection.width + docX]
              : 0;
        }
      }
      return out;
    },
    [store]
  );

  /**
   * Run `mutate` over the target's pixels and persist the result.
   *
   * Every pixel operation funnels through here, so upload and the history
   * entry are written once rather than in each command. Undo is doc history
   * plus `reconcileBuffersWithDoc` — the commit below is what makes the
   * restored `src` match these pixels.
   */
  const applyToLayer = useCallback(
    async (
      mutate: (
        data: ImageData,
        coverage: Uint8ClampedArray,
        target: PixelTarget
      ) => void | Promise<void>
    ): Promise<boolean> => {
      const before = store.getState();
      if (before.doc.outputs[before.currentOutput]?.frozen) {
        toaster.show(t('designer_frozen_read_only', 'This format is frozen. Unfreeze it to edit.'), 'warning');
        return false;
      }
      const scope = { outputIndex: before.currentOutput, pageIndex: before.currentPage };
      const target = await resolveTarget();
      if (!target) return false;

      let data: ImageData;
      try {
        data = target.ctx.getImageData(0, 0, target.canvas.width, target.canvas.height);
      } catch {
        toaster.show(t('designer_couldnt_read_layer', "Couldn't read that layer's pixels"), 'warning');
        return false;
      }

      await mutate(data, coverageFor(target), target);
      target.ctx.putImageData(data, 0, 0);

      const result = await commitBuffer(target.element.id, fetchFn);
      if (result) {
        const state = store.getState();
        const accepted = state.updateElementsSilent(
          [target.element.id],
          {
            src: result.src,
            fileId: result.fileId,
          },
          scope
        );
        if (accepted) {
          state.pushHistory();
          return true;
        }
      }
      reconcileBuffersWithDoc(store.getState().doc);
      // A refused write deletes its upload and says the layer was not saved.
      await discardRefusedCommit(result, !!result);
      return false;
    },
    [resolveTarget, coverageFor, fetchFn, store, toaster, t, discardRefusedCommit]
  );

  // ── Edit ▸ Fill / Stroke ─────────────────────────────────────────────────

  const onFill = useCallback(() => {
    modals.openModal({
      title: t('designer_fill', 'Fill'),
      children: (close: () => void) => (
        <FillDialog
          initial={DEFAULT_FILL}
          onClose={close}
          onApply={(settings) => {
            close();
            void applyToLayer((data, coverage) => {
              fill(data, coverage, settings);
            });
          }}
        />
      ),
    });
  }, [modals, t, applyToLayer]);

  const onStroke = useCallback(() => {
    modals.openModal({
      title: t('designer_stroke', 'Stroke'),
      children: (close: () => void) => (
        <StrokeDialog
          initial={DEFAULT_STROKE}
          onClose={close}
          onApply={(settings) => {
            close();
            void applyToLayer((data, coverage, target) => {
              // The band is derived from the coverage map, so a stroke with no
              // selection outlines the LAYER and one with a selection outlines
              // the ants — both without the stroke code knowing which.
              const asMask = createMask(target.canvas.width, target.canvas.height);
              asMask.data.set(coverage);
              const band = strokeBand(asMask, settings.width, settings.location);
              stroke(data, band.data, settings);
            });
          }}
        />
      ),
    });
  }, [modals, t, applyToLayer]);

  // ── Filter menu ──────────────────────────────────────────────────────────

  /**
   * Run a filter, blending the result back through the selection.
   *
   * The op sees the whole layer — clipping afterwards is what lets all 47
   * filters ignore selections entirely and still respect the marching ants,
   * including the ones (blur, distort) whose output depends on pixels just
   * outside the selection.
   */
  /**
   * Whether a filter should go onto the layer's non-destructive stack.
   *
   * Only when the whole layer is the subject: the stack is a recipe with no
   * mask, so a filter aimed at a selection has nowhere to record WHERE it
   * applied and must bake through the coverage map as it always has.
   */
  const canSmartFilter = useCallback((): DesignerElement | null => {
    if (store.getState().selection) return null;
    const el = selectedLayer();
    if (!el || el.locked) return null;
    return el.type === 'image' || el.type === 'raster' ? el : null;
  }, [store, selectedLayer]);

  /**
   * The selected clip, when it is one a filter stack can be baked onto.
   *
   * A bake is one bitmap, so it is only truthful for a clip whose pixels are
   * the same at every playhead — an image, sticker, shape or text clip. A
   * moving video keeps the native `filters` tokens, which both renderers apply
   * per frame.
   */
  const smartFilterClip = useCallback(() => {
    const st = store.getState();
    const sel = st.selectedClip;
    if (!sel) return null;
    const out = st.doc.outputs[sel.outputIndex] as { tracks?: VideoTrack[] } | undefined;
    const track = out?.tracks?.find((tr) => tr.id === sel.trackId);
    const clip = track?.clips.find((c) => c.id === sel.clipId);
    if (!clip || !track) return null;
    // A filter stack is a clip write like any other — the shared store guard
    // refuses it on a locked track (and a frozen output) before any bake runs.
    if (!st.canWriteClip(sel.outputIndex, sel.trackId, sel.clipId)) return null;
    const moving =
      track.type === 'video' || clipIsVideo(clip);
    if (moving) return null;
    return { sel, clip };
  }, [store]);

  /**
   * Re-run a layer's whole stack from its original pixels and store the result.
   *
   * Every stack edit — add, toggle, reorder, retune — comes back through here,
   * so there is one place that knows a bake always starts from `originalSrc`.
   */
  const rebake = useCallback(
    async (elementId: string) => {
      const startState = store.getState();
      const target = {
        outputIndex: startState.currentOutput,
        pageIndex: startState.currentPage,
      };
      const startOutput = startState.doc.outputs[target.outputIndex] as DesignerOutput | undefined;
      const el = startOutput
        ? pageChildren(startOutput, target.pageIndex).find((c) => c.id === elementId)
        : undefined;
      if (!el) return;
      const run = beginRebakeRun(elementId);
      setBaking(elementId);
      try {
        const result = await rebakeSmartFilters(el, fetchFn, { signal: run.signal });
        // A newer bake owns the layer now — its pixels, not these, describe
        // the current recipe.
        if (!isCurrentRun(elementId, run)) {
          await discardRefusedCommit(result);
          return;
        }
        if (!result) {
          toaster.show(
            t('designer_filter_failed', "Couldn't apply that filter"),
            'warning'
          );
          return;
        }
        const state = store.getState();
        const accepted = state.updateElementsSilent(
          [elementId],
          {
            src: result.src,
            fileId: result.fileId,
            qr: el.qr,
          },
          target
        );
        if (accepted) state.pushHistory();
        else {
          reconcileBuffersWithDoc(state.doc);
          await discardRefusedCommit(result, true);
        }
      } finally {
        if (isCurrentRun(elementId, run)) setBaking(null);
      }
    },
    [store, fetchFn, toaster, t, beginRebakeRun, isCurrentRun, discardRefusedCommit]
  );

  /** Re-bake a clip's stack, the clip-shaped twin of `rebake`. */
  const rebakeClip = useCallback(
    async (sel: { outputIndex: number; trackId: string; clipId: string }) => {
      const st = store.getState();
      // The signature watcher can reach here long after the menu did; refuse
      // a locked/frozen target before spending a bake on pixels that cannot
      // be written back.
      if (!st.canWriteClip(sel.outputIndex, sel.trackId, sel.clipId)) return;
      const out = st.doc.outputs[sel.outputIndex] as { tracks?: VideoTrack[] } | undefined;
      const clip = out?.tracks
        ?.find((tr) => tr.id === sel.trackId)
        ?.clips.find((c) => c.id === sel.clipId);
      if (!clip) return;
      const run = beginRebakeRun(sel.clipId);
      setBaking(sel.clipId);
      try {
        const result = await rebakeSmartFilters(
          {
            id: clip.id,
            width: clip.width ?? 0,
            height: clip.height ?? 0,
            originalSrc: clip.originalSrc,
            src: clip.src,
            smartFilters: clip.smartFilters,
          },
          fetchFn,
          { signal: run.signal }
        );
        if (!isCurrentRun(sel.clipId, run)) {
          await discardRefusedCommit(result);
          return;
        }
        const current = (store.getState().doc.outputs[sel.outputIndex] as { tracks?: VideoTrack[] } | undefined)?.tracks
          ?.find((track) => track.id === sel.trackId)
          ?.clips.find((candidate) => candidate.id === sel.clipId);
        if (!clipMediaSourceMatches(clip, current)) {
          await discardRefusedCommit(result);
          return;
        }
        if (!result) {
          toaster.show(t('designer_filter_failed', "Couldn't apply that filter"), 'warning');
          return;
        }
        const state = store.getState();
        const landed = state.updateClipSilent(sel.outputIndex, sel.trackId, sel.clipId, {
          src: result.src,
          fileId: result.fileId,
          qr: clip.qr,
        });
        // The stack patch and its bake share one history entry; a refused
        // write (track locked while the bake ran) adds none.
        if (landed) state.pushHistory();
        else {
          reconcileBuffersWithDoc(state.doc);
          await discardRefusedCommit(result, true);
        }
      } finally {
        if (isCurrentRun(sel.clipId, run)) setBaking(null);
      }
    },
    [store, fetchFn, toaster, t, beginRebakeRun, isCurrentRun, discardRefusedCommit]
  );

  const applyFilterById = useCallback(
    async (id: string, params: FilterParams) => {
      lastFilter.current = { id, params };

      const clipTarget = smartFilterClip();
      if (clipTarget) {
        const { sel, clip } = clipTarget;
        const patch: Partial<VideoClip> = {
          smartFilters: addSmartFilter(clip.smartFilters, id, params),
        };
        if (!clip.originalSrc && clip.src) {
          patch.originalSrc = clip.src;
          patch.originalFileId = clip.fileId;
        }
        // Silent: the rebake below writes src and pushes the single entry
        // covering both the stack change and its bake.
        store.getState().updateClipSilent(sel.outputIndex, sel.trackId, sel.clipId, patch);
        await rebakeClip(sel);
        return;
      }

      // A selected clip that refuses writes (locked track, frozen output) is
      // read-only: stop here instead of falling through to the layer path,
      // which would warn about selecting a layer and still change nothing.
      const selectedClipRef = store.getState().selectedClip;
      if (
        selectedClipRef &&
        !store.getState().canWriteClip(
          selectedClipRef.outputIndex,
          selectedClipRef.trackId,
          selectedClipRef.clipId
        )
      ) {
        return;
      }

      const smartTarget = canSmartFilter();
      if (smartTarget) {
        // The first smart filter is what freezes the original: after this the
        // layer's `src` is a bake, and re-baking from a bake compounds.
        const patch: Partial<DesignerElement> = {
          smartFilters: addSmartFilter(smartTarget.smartFilters, id, params),
        };
        if (!smartTarget.originalSrc && smartTarget.src) {
          patch.originalSrc = smartTarget.src;
          patch.originalFileId = smartTarget.fileId;
        }
        store.getState().updateElement(smartTarget.id, patch);
        await rebake(smartTarget.id);
        return;
      }

      // A newer destructive run (or unmount) cancels the previous one — the
      // worker honours the signal by resolving null, which skips the blend.
      destructiveFilter.current?.abort();
      const controller = new AbortController();
      destructiveFilter.current = controller;
      await applyToLayer(async (data, coverage) => {
        const result = await runFilter(data, id, params, { signal: controller.signal });
        if (!result) return;
        blendThroughCoverage(data, result, coverage);
      });
    },
    [applyToLayer, canSmartFilter, rebake, smartFilterClip, rebakeClip, store]
  );

  /** What Filter ▸ Last Filter re-runs. */
  const lastFilter = useRef<{ id: string; params: FilterParams } | null>(null);

  const onFilter = useCallback(
    (id: string) => {
      const descriptor = filterById(id);
      if (!descriptor) return;
      const defaults = defaultFilterParams(id);

      // Photoshop applies the no-parameter filters straight from the menu.
      if (descriptor.immediate || descriptor.params.length === 0) {
        void applyFilterById(id, defaults);
        return;
      }

      modals.openModal({
        title: t(`designer_filter_${id}`, descriptor.label),
        children: (close: () => void) => (
          <FilterDialog
            descriptor={descriptor}
            initial={defaults}
            onCancel={close}
            onApply={(params) => {
              close();
              void applyFilterById(id, params);
            }}
          />
        ),
      });
    },
    [modals, t, applyFilterById]
  );

  const onLastFilter = useCallback(() => {
    const last = lastFilter.current;
    if (last) void applyFilterById(last.id, last.params);
  }, [applyFilterById]);

  // ── Smart filters ────────────────────────────────────────────────────────

  /**
   * Re-bake whenever a layer's recipe changes, wherever the change came from.
   *
   * The stack is edited from the layers panel, the Filter menu and (later) the
   * parameter dialog; watching the document means one re-bake path instead of
   * one per editing surface, and no surface can forget to trigger it.
   */
  const signatures = useRef<Map<string, string> | null>(null);
  useEffect(() => {
    const sync = () => {
      const st = store.getState();
      const next = new Map<string, string>();
      const changedLayers: string[] = [];
      const changedClips: {
        outputIndex: number;
        trackId: string;
        clipId: string;
      }[] = [];

      const note = (id: string, sig: string, hasOriginal: boolean) => {
        next.set(id, sig);
        const previous = signatures.current?.get(id);
        // A first sighting is a load or a paste — its `src` already matches.
        return previous !== undefined && previous !== sig && hasOriginal;
      };

      for (const el of activeChildren(store)) {
        if (note(el.id, stackSignature(el), !!el.originalSrc)) changedLayers.push(el.id);
      }

      // Clips carry the same stack, and are re-baked the same way.
      st.doc.outputs.forEach((out, outputIndex) => {
        const tracks = (out as { tracks?: VideoTrack[] }).tracks;
        if (!tracks) return;
        for (const track of tracks) {
          for (const clip of track.clips) {
            if (note(clip.id, stackSignature(clip as never), !!clip.originalSrc)) {
              changedClips.push({ outputIndex, trackId: track.id, clipId: clip.id });
            }
          }
        }
      });

      signatures.current = next;
      for (const id of changedLayers) void rebake(id);
      for (const sel of changedClips) void rebakeClip(sel);
    };

    sync();
    return store.subscribe(sync);
  }, [store, rebake, rebakeClip]);

  /**
   * Discard the recipe and keep the pixels. Photoshop's Rasterize Smart Filters
   * — the way out when the stack has done its job and the layer should stop
   * carrying a second copy of itself.
   */
  const onFlattenFilters = useCallback(async () => {
    const el = selectedLayer();
    if (!el?.smartFilters?.length) return;
    const ok = await decision.open({
      title: t('designer_flatten_filters', 'Flatten filters?'),
      description: t(
        'designer_flatten_filters_body',
        'The filters become part of the layer. They can no longer be retuned or removed.'
      ),
      approveLabel: t('designer_flatten', 'Flatten'),
      cancelLabel: t('cancel', 'Cancel'),
      approveDanger: true,
    });
    if (!ok) return;
    if (store.getState().updateElement(el.id, flattenSmartFilters())) {
      store.getState().pushHistory();
    }
  }, [selectedLayer, decision, t, store]);

  const hasSmartFilters = useCallback(
    () => !!selectedLayer()?.smartFilters?.length,
    [selectedLayer]
  );

  const hasLastFilter = useCallback(() => !!lastFilter.current, []);

  const lastFilterDescriptor = useCallback(() => {
    const last = lastFilter.current;
    return last ? filterById(last.id) : undefined;
  }, []);

  const lastFilterKey = useCallback(() => {
    const descriptor = lastFilterDescriptor();
    return descriptor ? `designer_filter_${descriptor.id}` : 'designer_last_filter';
  }, [lastFilterDescriptor]);

  const lastFilterLabel = useCallback(() => {
    const descriptor = lastFilterDescriptor();
    return descriptor
      ? t(`designer_filter_${descriptor.id}`, descriptor.label)
      : t('designer_last_filter', 'Last Filter');
  }, [lastFilterDescriptor, t]);

  return {
    onSelectAll,
    onSelectInverse,
    canEditPixels,
    onFill,
    onStroke,
    onFilter,
    onLastFilter,
    hasLastFilter,
    lastFilterKey,
    lastFilterLabel,
    onFlattenFilters,
    hasSmartFilters,
    baking,
    applyToLayer,
    ensureBufferFor: ensureBuffer,
  };
};
