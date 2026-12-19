import { genId } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.migrate';
import { fitWithin } from './panels/fit-within';
import { generatedLayerName, sanitizeMediaLayerName } from './panels/layer-presentation';
import { pageChildren } from '@postmill-ai/nestjs-libraries/media/designer-doc/designer-doc.pages';
import { probeImageNaturalSize } from './elements';
import type { createDesignerStore, DesignerOutput } from './designer.store';

type Store = ReturnType<typeof createDesignerStore>;

export interface MediaPoint {
  x: number;
  y: number;
}

export interface MediaImageItem {
  url: string;
  fileId?: string;
  name?: string;
  width?: number;
  height?: number;
  at?: MediaPoint;
}

/**
 * Where a provisional insertion landed. Captured synchronously at insert time
 * so late async metadata can be written back even after the user switched
 * formats (or pages).
 */
interface InsertTarget {
  outputIndex: number;
  pageIndex: number;
  id: string;
  width: number;
  height: number;
}

/** Uniform fit that never grows past the placed box (unlike `fitWithin`, it
 *  is not capped at the image's natural pixel size — a seeded linked copy is
 *  already scaled for its own canvas). */
const fitWithinPlacedBox = (
  natW: number,
  natH: number,
  placed: { width: number; height: number }
) => {
  const scale = Math.min(placed.width / natW, placed.height / natH);
  return {
    width: Math.round(natW * scale),
    height: Math.round(natH * scale),
  };
};

/**
 * Apply a late natural-size result to one captured insertion target. The
 * element must still exist on that exact output/page with the same source —
 * deleted, replaced, or dragged elsewhere means the result is stale.
 */
const applyLateNaturalSize = (
  store: Store,
  target: InsertTarget,
  src: string,
  dims: { width: number; height: number },
  fit: (el: { width: number; height: number }) => { width: number; height: number }
) => {
  const cur = store.getState();
  const out = cur.doc.outputs[target.outputIndex] as DesignerOutput | undefined;
  if (!out || !('children' in out)) return;
  const el = pageChildren(out, target.pageIndex).find((c) => c.id === target.id);
  if (!el || el.src !== src) return;
  const scope = { outputIndex: target.outputIndex, pageIndex: target.pageIndex };
  if (el.width === target.width && el.height === target.height) {
    // Untouched since placement: re-fit to the real aspect around the same
    // center. Silent — the correction is part of the placement, not a
    // separate history step.
    const fitted = fit(el);
    cur.updateElementsSilent(
      [target.id],
      {
        x: el.x + (el.width - fitted.width) / 2,
        y: el.y + (el.height - fitted.height) / 2,
        width: fitted.width,
        height: fitted.height,
        naturalWidth: dims.width,
        naturalHeight: dims.height,
      },
      scope
    );
  } else {
    // The user already resized the box — keep it, just record the real
    // natural size (crop math reads source-pixel dimensions).
    cur.updateElementsSilent(
      [target.id],
      {
        naturalWidth: dims.width,
        naturalHeight: dims.height,
      },
      scope
    );
  }
};

/**
 * Insert ▸ image from the media picker.
 *
 * Placement never blocks on a download: when the picker already knows the
 * intrinsic size (stock metadata, or `File.metadata.dimensions` recorded at
 * upload) the element lands aspect-correct immediately. When it doesn't, the
 * element lands at the canvas fit right away and its box is corrected to the
 * real aspect once the probe resolves — the probe runs through the shared
 * image cache (`loadImage` in elements.tsx), so the Konva loader reuses that
 * same download rather than fetching again. A supplied drop point centers the
 * fitted element there; ordinary click insertion remains canvas-centered.
 *
 * The probe is asynchronous, so the insertion output/page and the IDs of the
 * linked copies seeded there are captured BEFORE awaiting it. A format switch
 * while the download is in flight must not redirect (or discard) the late
 * correction: the source element still receives it, the copies seeded at
 * insert time receive it on their own canvases, and the format the user
 * switched to is left alone.
 */
export const addImageElementFromMedia = (store: Store, item: MediaImageItem): void => {
  const state = store.getState();
  const outputIndex = state.currentOutput;
  const pageIndex = state.currentPage;
  const active = state.doc.outputs[outputIndex] as DesignerOutput;
  const fitBox = { maxW: active.width * 0.8, maxH: active.height * 0.8 };

  const place = (id: string, natW?: number, natH?: number) => {
    const { width: w, height: h } = fitWithin(
      natW || active.width,
      natH || active.height,
      fitBox.maxW,
      fitBox.maxH
    );
    const element = {
      id,
      type: 'image' as const,
      x: item.at ? item.at.x - w / 2 : (active.width - w) / 2,
      y: item.at ? item.at.y - h / 2 : (active.height - h) / 2,
      width: w,
      height: h,
      rotation: 0,
      opacity: 1,
      locked: false,
      hidden: false,
      src: item.url,
      fileId: item.fileId,
      name: sanitizeMediaLayerName(item.name),
      naturalWidth: natW,
      naturalHeight: natH,
      fitMode: 'cover' as const,
      focalPoint: { x: 0.5, y: 0.5 },
    };
    state.addElement({
      ...element,
      name: element.name || generatedLayerName(
        pageChildren(active as DesignerOutput, state.currentPage),
        element
      ),
    });
    return { w, h };
  };

  const id = genId();
  if (item.width && item.height) {
    place(id, item.width, item.height);
    return;
  }

  const { w, h } = place(id);

  // addElement has landed synchronously. Record the source and any linked
  // copies it seeded, keyed by their own output indices and placed geometry.
  const insertedState = store.getState();
  const sourceOut = insertedState.doc.outputs[outputIndex] as DesignerOutput | undefined;
  const sourceEl = sourceOut
    ? pageChildren(sourceOut, pageIndex).find((c) => c.id === id)
    : undefined;
  const copies: InsertTarget[] = [];
  if (sourceEl?.originId && pageIndex === 0 && !state.editFormatOnly) {
    insertedState.doc.outputs.forEach((out, i) => {
      if (i === outputIndex) return;
      const target = out as DesignerOutput;
      if (!('children' in target)) return;
      const copy = target.children.find((c) => c.originId === sourceEl.originId);
      if (copy) {
        copies.push({
          outputIndex: i,
          pageIndex: 0,
          id: copy.id,
          width: copy.width,
          height: copy.height,
        });
      }
    });
  }

  void probeImageNaturalSize(item.url).then((dims) => {
    if (!dims) return;
    const sourceTarget: InsertTarget = {
      outputIndex,
      pageIndex,
      id,
      width: w,
      height: h,
    };
    // The original must still be where it was inserted, with the same source;
    // otherwise the whole correction is stale (and the copies go with it).
    const cur = store.getState();
    const out = cur.doc.outputs[outputIndex] as DesignerOutput | undefined;
    const el = out ? pageChildren(out, pageIndex).find((c) => c.id === id) : undefined;
    // Deleted, replaced, or dragged into another output meanwhile — leave it.
    if (!el || el.src !== item.url) return;

    applyLateNaturalSize(store, sourceTarget, item.url, dims, () =>
      fitWithin(dims.width, dims.height, fitBox.maxW, fitBox.maxH)
    );
    for (const copy of copies) {
      applyLateNaturalSize(store, copy, item.url, dims, () =>
        fitWithinPlacedBox(dims.width, dims.height, copy)
      );
    }
  });
};
