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

/**
 * Persist a media-save failure as a notification. This is what survives a
 * reload or another toast. Best-effort: a failure to report must never turn a
 * completed upload into an unhandled rejection.
 */
/**
 * Record that a partially failed Transloadit batch did persist media. The
 * uploader's toast is transient, so this durable in-app notice is what keeps
 * the saved rows discoverable after a reload or another toast.
 *
 * Best effort: a notification failure must never change the save outcome or
 * hold the composer lock.
 */
export async function reportSavedMedia(
  fetcher: FetchLike,
  files: string[],
  total?: number
): Promise<void> {
  if (files.length === 0) return;
  try {
    await fetcher('/notifications/media-saved', {
      method: 'POST',
      body: JSON.stringify({
        files: files.slice(0, 50),
        ...(total !== undefined ? { total } : {}),
      }),
      // Keep the report alive if the uploader's host unmounts right after the
      // batch settles.
      keepalive: true,
    });
  } catch {
    // The durable notice is best effort; the uploader still delivers the rows.
  }
}

export async function reportSaveMediaFailures(
  fetchImpl: FetchLike,
  failures: SaveMediaFailure[],
  total = failures.length
): Promise<void> {
  if (failures.length === 0) return;

  const files = failures
    .slice(0, 50)
    .map((failure) => failure.name.slice(0, 255));
  const boundedTotal = Math.min(Math.max(total, files.length), 10_000);
  const status = failures.find((failure) => failure.status !== undefined)?.status;

  try {
    await fetchImpl('/notifications/media-save-failed', {
      method: 'POST',
      body: JSON.stringify({
        files,
        total: boundedTotal,
        ...(status !== undefined ? { status } : {}),
      }),
      // Let the report survive the reload/navigation that follows a failed save.
      keepalive: true,
    });
  } catch {
    // The toast still tells the user; there is nothing else safe to do here.
  }
}
