'use client';

import { useCallback } from 'react';
import { useImportStockMedia } from '@postmill-ai/frontend/components/media-tools/media-import';
import { isContentPackSource } from '@postmill-ai/frontend/components/media-tools/content-pack-sources';
import type { MediaSelectorItem } from '@postmill-ai/frontend/components/media-tools/media-selector-modal';

/**
 * Mint the licensed download for a content-pack stock pick before a Designer
 * surface stores its URL. Free stock passes through untouched, so surfaces that
 * already use the preview URL keep doing so without an unnecessary import.
 */
export const useContentPackImport = () => {
  const importStockMedia = useImportStockMedia();
  return useCallback(
    (item: MediaSelectorItem): Promise<MediaSelectorItem> =>
      item.source === 'stock' && isContentPackSource(item.stockSource)
        ? importStockMedia(item)
        : Promise.resolve(item),
    [importStockMedia]
  );
};
