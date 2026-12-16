import { uniqBy } from 'lodash';

export type TransloaditSaveMediaItem = {
  name: string;
  originalName: string;
  path: string;
  order: number;
  folderId?: string;
};

type TransloaditResultItem = {
  url: string;
  name?: string;
  user_meta?: { addedOrder?: string | number; folderId?: string };
};

/**
 * Flatten a Transloadit assembly's step results into the save-media requests
 * the uploader issues, in the order Transloadit reported them.
 *
 * Deduplicate by storage path, not by filename: the same result URL can be
 * listed under more than one step, but two distinct results may share a
 * filename (for example same-named files added from different folders). Those
 * are separate stored objects, so each one needs its own File row.
 */
export function collectTransloaditSaves(
  results: Record<string, TransloaditResultItem[]> | null | undefined,
  currentFolderId?: string,
  addOrderFolderIds?: ReadonlyMap<string, string>
): TransloaditSaveMediaItem[] {
  const flattened = Object.values(results ?? {}).flatMap((stepResults) =>
    (stepResults ?? []).flatMap((item) => {
      const metaFolderId = item.user_meta?.folderId;
      const addedOrder = item.user_meta?.addedOrder;
      const hasAddedFolder =
        addOrderFolderIds?.has(String(addedOrder)) ?? false;
      const addedFolderId =
        addOrderFolderIds?.get(String(addedOrder)) || undefined;
      return [
        {
          name: item.url.split('/').pop() ?? '',
          originalName: item.name || '',
          path: item.url,
          order: +(addedOrder ?? 0),
          folderId:
            typeof metaFolderId === 'string'
              ? metaFolderId || undefined
              : hasAddedFolder
                ? addedFolderId
                : currentFolderId,
        },
      ];
    })
  );

  return uniqBy(flattened, (item) => item.path);
}
