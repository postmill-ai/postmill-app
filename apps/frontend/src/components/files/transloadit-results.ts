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
  folderIdByAddedOrder?: ReadonlyMap<number, string>
): TransloaditSaveMediaItem[] {
  const flattened = Object.values(results ?? {}).flatMap((stepResults) =>
    (stepResults ?? []).flatMap((item) => {
      // Transloadit documents `user_meta` as optional: a derived result may
      // omit it or send an empty object. Read it defensively so one
      // unannotated result cannot reject the whole completion before the other
      // rows are saved.
      const rawOrder = item.user_meta?.addedOrder;
      // Only treat the result as annotated when it really carries an add
      // order. Defaulting a missing order to 0 would attribute the result to
      // the first file's add-time folder and clear that order's bookkeeping,
      // possibly while its batch is in flight.
      const hasOrder =
        (typeof rawOrder === 'number' && Number.isFinite(rawOrder)) ||
        (typeof rawOrder === 'string' &&
          rawOrder.trim() !== '' &&
          Number.isFinite(Number(rawOrder)));
      const order = hasOrder ? Number(rawOrder) : NaN;
      // Prefer the add-time folder Transloadit echoes back; derived results
      // can omit it, so fall back to the folder recorded for that add order
      // when the result is annotated, then to the folder open at completion.
      const metaFolderId = item.user_meta?.folderId;
      const folderId =
        typeof metaFolderId === 'string'
          ? metaFolderId || undefined
          : (hasOrder ? folderIdByAddedOrder?.get(order) : undefined) ??
            currentFolderId;
      return [
        {
          name: item.url.split('/').pop() ?? '',
          originalName: item.name || '',
          path: item.url,
          order,
          folderId,
        },
      ];
    })
  );

  return uniqBy(flattened, (item) => item.path);
}
