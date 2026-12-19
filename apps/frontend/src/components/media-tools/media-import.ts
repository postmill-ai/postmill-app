'use client';

import { useCallback } from 'react';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import type { MediaSelectorItem } from '@postmill-ai/frontend/components/media-tools/media-selector-modal';
import { isContentPackSource } from './content-pack-sources';
import { rasterizeSvgUrlToPngBlob } from './media-svg';

type StockImportItem = Pick<
  MediaSelectorItem,
  'id' | 'stockSource' | 'stockType' | 'type' | 'downloadLocation'
>;

/**
 * Resolve the `/files/import` fields that identify the asset to store.
 *
 * Content packs (Vecteezy, Adobe Stock, …) return preview URLs from search and
 * mint the licensed download server-side from the provider asset id, so the
 * id (and the stock browser kind, which selects the pack capability) must be
 * forwarded. Free providers keep forwarding their own `downloadLocation`
 * (e.g. Unsplash's required download-tracking URL) when present.
 */
export const stockImportFields = (
  item: StockImportItem
): { type: string; downloadLocation?: string } => {
  if (isContentPackSource(item.stockSource)) {
    if (!item.id) {
      throw new Error(
        'This content-pack item is missing its asset id; reload the search and try again.'
      );
    }
    return { type: item.stockType ?? item.type, downloadLocation: item.id };
  }
  return { type: item.type, downloadLocation: item.downloadLocation ?? undefined };
};

/**
 * Import a stock-sourced media item into the org's `/files` library so it has a
 * real `fileId` and a `/files` path. File-sourced items pass through unchanged.
 *
 * Lives here rather than beside one consumer because six surfaces need it: the
 * picker's own `requireFile` mode, the AI Designer's reference images, and the
 * settings/brand/developer avatar flows that each used to hand-roll it. Stock
 * attribution (`stockSource`, `downloadLocation`, `attribution`) must be
 * forwarded — Unsplash's API terms require the download ping.
 *
 * Content-pack previews are never stored: for those sources the item id is sent
 * and the backend resolves the licensed download (mint-then-ingest). This also
 * means an SVG content-pack preview must NOT be rasterized locally — that would
 * save the low-res comp instead of the licensed asset.
 */
export const useImportStockMedia = () => {
  const fetch = useFetch();
  return useCallback(
    async (
      item: MediaSelectorItem,
      opts: { folderId?: string | null; name?: string; aiDesigner?: 'reference' } = {}
    ): Promise<MediaSelectorItem> => {
      if (item.source === 'file' && item.fileId) return item;
      const isContentPack = isContentPackSource(item.stockSource);
      let res: Response;
      if (!isContentPack && /\.svg(?:$|[?#])/i.test(item.url)) {
        const blob = await rasterizeSvgUrlToPngBlob(item.url, item.stockSource === 'pixabay' ? 2048 : 512);
        const name = `${(opts.name || item.name || 'Reference').replace(/\.[^.]+$/, '')}.png`;
        const form = new FormData();
        form.append('file', blob, name);
        if (opts.folderId) form.append('folderId', opts.folderId);
        if (item.stockSource) form.append('source', item.stockSource);
        if (item.attribution) form.append('attribution', JSON.stringify(item.attribution));
        if (opts.aiDesigner) form.append('aiDesigner', opts.aiDesigner);
        res = await fetch('/files/upload-simple', { method: 'POST', body: form });
      } else {
        const { type, downloadLocation } = stockImportFields(item);
        const body: Record<string, unknown> = {
          url: item.url,
          name: opts.name || item.name || 'Reference',
          type,
        };
        if (item.stockSource) body.source = item.stockSource;
        if (downloadLocation) body.downloadLocation = downloadLocation;
        if (item.attribution) body.attribution = item.attribution;
        if (opts.folderId) body.folderId = opts.folderId;
        if (opts.aiDesigner) body.aiDesigner = opts.aiDesigner;

        res = await fetch('/files/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      }
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(text || `Import failed (${res.status})`);
      }
      const file = (await res.json()) as { id: string; path: string };
      return {
        ...item,
        source: 'file',
        fileId: file.id,
        url: file.path,
      };
    },
    [fetch]
  );
};
