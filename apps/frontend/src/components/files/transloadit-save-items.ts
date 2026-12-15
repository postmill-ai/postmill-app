import { uniqBy } from 'lodash';

/**
 * A single `/files/save-media` request: one library File row per output file a
 * Transloadit assembly produced (an assembly can emit several derivatives per
 * uploaded file).
 */
export type SaveMediaItem = {
  name: string;
  originalName: string;
  path: string;
  order: number;
  /** Folder the file belonged to when the user added it, `null` for the root. */
  folderId: string | null;
};

type TransloaditResult = {
  url: string;
  name?: string;
  user_meta?: Record<string, unknown>;
};

/**
 * Flatten the per-step `results` map a Transloadit assembly returns into the
 * save-media items the library needs.
 *
 * The open folder travels as the `folderId` Uppy file metadata (see the
 * `file-added` handler in `new.uploader.tsx`), so it comes back on each result
 * as `user_meta.folderId`. Reading it here is what keeps a folder-scoped upload
 * in that folder: the save-media DTO accepts `folderId`, and without it the
 * server files the rows at the library root. A blank echoed `folderId` is the
 * root marker and stays at the root. `fallbackFolderId` covers results that
 * carry no `folderId` metadata at all (e.g. restored uploads) — the folder open
 * at completion is the best remaining guess.
 */
export const collectSaveMediaItems = (
  results: unknown,
  fallbackFolderId?: string | null
): SaveMediaItem[] => {
  const steps = Object.values((results ?? {}) as Record<string, unknown>);
  const items = steps.flatMap((step) =>
    (Array.isArray(step) ? (step as TransloaditResult[]) : []).map((item) => {
      const meta = item.user_meta ?? {};
      // An echoed `folderId` is the add-time folder (blank means the library
      // root). A result without the field at all (e.g. a restored or derived
      // upload) falls back to the folder open at completion.
      const folderId =
        typeof meta.folderId === 'string'
          ? meta.folderId || null
          : fallbackFolderId ?? null;
      return {
        name: item.url.split('/').pop() as string,
        originalName: item.name || '',
        path: item.url,
        order: Number(meta.addedOrder ?? 0),
        folderId,
      };
    })
  );

  // A template can reference the same result in several steps — save each
  // output file once, keeping result order. Callers sort persisted rows by
  // `order` when presenting them.
  return uniqBy(items, (item) => item.name);
};

/**
 * JSON body for `/files/save-media`. An omitted `folderId` lands the file at the
 * library root, so only send it when there is a folder to save into.
 */
export const toSaveMediaBody = (
  item: SaveMediaItem
): { name: string; originalName: string; path: string; folderId?: string } => {
  const body: { name: string; originalName: string; path: string; folderId?: string } = {
    name: item.name,
    originalName: item.originalName,
    path: item.path,
  };
  if (item.folderId) {
    body.folderId = item.folderId;
  }
  return body;
};
