export type SaveMediaRequest = {
  name: string;
  originalName: string;
  path: string;
  order: number;
  folderId?: string;
};

export type SavedMediaRecord = Record<string, unknown> & {
  id: string;
  path: string;
};

export type SaveMediaFailure = {
  name: string;
  /** HTTP status of the refusal; absent when the request never completed. */
  status?: number;
  /** User-facing reason, when the failure happened after a 2xx response. */
  reason?: string;
};

export type SaveMediaBatchResult = {
  saved: SavedMediaRecord[];
  failed: SaveMediaFailure[];
};

type FetchLike = (url: string, options?: RequestInit) => Promise<Response>;

const isSavedMediaRecord = (value: unknown): value is SavedMediaRecord =>
  !!value &&
  typeof value === 'object' &&
  typeof (value as { id?: unknown }).id === 'string' &&
  (value as { id: string }).id.length > 0 &&
  typeof (value as { path?: unknown }).path === 'string' &&
  (value as { path: string }).path.length > 0;

/**
 * Save each completed assembly result independently.
 *
 * `POST /files/save-media` answers with a 4xx/5xx error envelope when it refuses
 * a save. Calling `.json()` without checking `response.ok` handed that envelope
 * to the composer as if it were a saved File. Here a non-2xx response, a body
 * that is not a persisted File row, or a dropped connection is a failure; only
 * rows carrying an id and a path reach the host. Saved rows keep add order.
 */
export async function saveMediaBatch(
  items: SaveMediaRequest[],
  fetchImpl: FetchLike
): Promise<SaveMediaBatchResult> {
  const settled = await Promise.all(
    items.map(async (item) => {
      try {
        const response = await fetchImpl('/files/save-media', {
          method: 'POST',
          body: JSON.stringify({
            name: item.name,
            originalName: item.originalName,
            path: item.path,
            // Without the folder the server files the row at the library root,
            // so refreshing the open folder never shows the completed upload.
            // A root upload omits the field so the server keeps its existing
            // root behavior.
            ...(item.folderId ? { folderId: item.folderId } : {}),
          }),
        });

        if (!response.ok) {
          return {
            failure: {
              name: item.name,
              status: response.status,
            },
          };
        }

        let file: unknown;
        try {
          file = await response.json();
        } catch {
          file = undefined;
        }

        // A 2xx body that is not a persisted File row (an error envelope or
        // `false`) must never be reported to the host as uploaded media.
        if (!isSavedMediaRecord(file)) {
          return {
            failure: {
              name: item.name,
              status: response.status,
              reason: 'The server did not return a saved file',
            },
          };
        }

        return { order: item.order, file };
      } catch {
        return { failure: { name: item.name, reason: 'The save request failed' } };
      }
    })
  );

  const saved = settled
    .flatMap((entry) =>
      'file' in entry ? [{ order: entry.order, file: entry.file }] : []
    )
    .sort((a, b) => a.order - b.order)
    .map((entry) => entry.file);
  const failed = settled.flatMap((entry) =>
    'failure' in entry ? [entry.failure] : []
  );

  return { saved, failed };
}
