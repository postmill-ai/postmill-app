'use client';

import { useCallback } from 'react';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useImportStockMedia } from '@postmill-ai/frontend/components/media-tools/media-import';
import { isContentPackSource } from '@postmill-ai/frontend/components/media-tools/content-pack-sources';
import type { MediaSelectorItem } from '@postmill-ai/frontend/components/media-tools/media-selector-modal';
import { recordFileUsage } from '@postmill-ai/frontend/components/files/file-usage';
import { addImageClipToTimeline, addMediaToTimeline, timelineMediaTypeForPick } from './add-media-to-timeline';
import { addImageElementFromMedia, type MediaPoint } from './insert-image';
import { sanitizeMediaLayerName } from './panels/layer-presentation';
import type { createDesignerStore } from './designer.store';

export type DesignerMediaKind = 'image' | 'sticker' | 'vector' | 'icon' | 'video' | 'audio';
export type InsertDesignerMedia = (
  kind: DesignerMediaKind,
  item: MediaSelectorItem,
  at?: MediaPoint
) => Promise<boolean>;

type Store = ReturnType<typeof createDesignerStore>;

export const useDesignerMediaInsertion = (store: Store): InsertDesignerMedia => {
  const fetch = useFetch();
  const toaster = useToaster();
  const t = useT();
  const importStockMedia = useImportStockMedia();

  return useCallback(async (kind, item, at) => {
    // Premium content packs return preview URLs from search; mint the licensed
    // asset before it reaches the canvas/timeline. Vectors have always been
    // imported (editable assets need a real file), so keep that path too.
    const contentPack = item.source === 'stock' && isContentPackSource(item.stockSource);
    // Reject a pick the current document can't hold before minting a licensed
    // download: importing first would spend a provider download and add a file
    // to Files only to discard it. Free stock keeps its post-import check and
    // thumbnail fallback below.
    const pickedTimelineType = timelineMediaTypeForPick(kind, item.type);
    if (
      contentPack &&
      store.getState().doc.mode !== 'video' &&
      (pickedTimelineType === 'video' || pickedTimelineType === 'audio')
    ) {
      toaster.show(
        t('designer_media_requires_video_design', 'This media requires a video design. Your image design has not been changed.'),
        'warning'
      );
      return false;
    }

    let resolved = item;
    if (item.source === 'stock' && (kind === 'vector' || contentPack)) {
      try {
        resolved = await importStockMedia(item);
      } catch (error) {
        toaster.show((error as Error).message || t('import_failed', 'Import failed'), 'warning');
        return false;
      }
    }

    const recordUsage = async () => {
      if (resolved.fileId) await recordFileUsage(fetch, resolved.fileId, 'insert');
    };

    const timelineType = timelineMediaTypeForPick(kind, resolved.type);
    if (store.getState().doc.mode !== 'video' && (timelineType === 'video' || timelineType === 'audio')) {
      if (kind === 'sticker' && timelineType === 'video' && resolved.thumbnail) {
        addImageElementFromMedia(store, {
          ...resolved, url: resolved.thumbnail, width: undefined, height: undefined, at,
        });
        await recordUsage();
        return true;
      }
      toaster.show(
        t('designer_media_requires_video_design', 'This media requires a video design. Your image design has not been changed.'),
        'warning'
      );
      return false;
    }

    if (timelineType === 'video' || timelineType === 'audio') {
      try {
        const landed = await addMediaToTimeline(store, {
          type: timelineType,
          url: resolved.url,
          fileId: resolved.fileId,
          width: resolved.width,
          height: resolved.height,
          sticker: kind === 'sticker',
          at,
        });
        if (!landed) return false;
        if (landed.probeFailed) {
          toaster.show(
            t('couldnt_read_video_metadata', "Couldn't read the video's metadata — placed with a default duration"),
            'warning'
          );
        }
        await recordUsage();
        return true;
      } catch {
        toaster.show(t('couldnt_add_to_timeline', "Couldn't add that to the timeline"), 'warning');
        return false;
      }
    }

    if (store.getState().doc.mode === 'video') {
      const landed = addImageClipToTimeline(store, {
        url: resolved.url,
        fileId: resolved.fileId,
        width: resolved.width,
        height: resolved.height,
        square: kind === 'icon',
        at,
      });
      if (!landed) return false;
      await recordUsage();
      return true;
    }

    if (kind === 'icon') {
      const name = /\/([a-z0-9-]+)\/([a-z0-9-]+)\.svg/.exec(resolved.url);
      const icon = name
        ? await fetch(`/media/icons/resolve?name=${encodeURIComponent(`${name[1]}:${name[2]}`)}`)
            .then((response) => (response.ok ? response.json() : null))
            .catch(() => null)
        : null;
      if (!icon?.body) {
        // Content-pack icons are rasterized to PNG by the licensed download, so
        // they cannot become editable Iconify bodies; place the licensed file
        // as an image instead of rejecting the pick.
        if (contentPack) {
          addImageElementFromMedia(store, { ...resolved, at });
          await recordUsage();
          return true;
        }
        toaster.show(t('couldnt_add_icon', "Couldn't add that icon"), 'warning');
        return false;
      }
      const state = store.getState();
      const active = state.doc.outputs[state.currentOutput];
      const size = Math.round(Math.min(active.width, active.height) * 0.2);
      state.addElement({
        id: '',
        type: 'icon',
        x: at ? at.x - size / 2 : (active.width - size) / 2,
        y: at ? at.y - size / 2 : (active.height - size) / 2,
        width: size,
        height: size,
        rotation: 0,
        opacity: 1,
        locked: false,
        hidden: false,
        name: sanitizeMediaLayerName(resolved.name),
        src: icon.body,
        viewBox: icon.viewBox,
        fill: '#2B5CD3',
      } as never);
      await recordUsage();
      return true;
    }

    addImageElementFromMedia(store, { ...resolved, at });
    await recordUsage();
    return true;
  }, [fetch, importStockMedia, store, t, toaster]);
};
