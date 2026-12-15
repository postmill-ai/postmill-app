export type SaveMediaArtifact = {
  name: string;
  originalName: string;
  path: string;
  order: number;
  folderId?: string;
};

export type SaveMediaFailure = {
  name: string;
  order: number;
  status?: number;
};

export type SaveMediaResult<T> = {
  saved: { file: T; order: number; name: string }[];
  failed: SaveMediaFailure[];
};

type Fetcher = (
  input: string,
  init?: RequestInit
) => Promise<Response>;

type SettledSave<T> =
  | { ok: true; file: T; order: number; name: string }
  | { ok: false; name: string; order: number; status?: number };

/**
 * Persist every Transloadit artifact through its own `POST /files/save-media`
 * call. Each call creates its own File row, so one rejection (offline, a
 * dropped connection, or a non-JSON error page) must not discard the rows that
 * sibling calls already persisted.
 *
 * A response is only treated as saved when it is OK *and* parses to a File
 * row. A readable refusal or an unreadable body is a failed artifact, not a
 * saved one.
 */
export async function saveMediaBatch<T = unknown>(
  artifacts: SaveMediaArtifact[],
  fetcher: Fetcher
): Promise<SaveMediaResult<T>> {
  const settled: SettledSave<T>[] = await Promise.all(
    artifacts.map(async (artifact): Promise<SettledSave<T>> => {
      try {
        const response = await fetcher('/files/save-media', {
          method: 'POST',
          body: JSON.stringify({
            name: artifact.name,
            originalName: artifact.originalName,
            path: artifact.path,
            // Without the folder the server files the row at the library root,
            // so refreshing the open folder never shows the completed upload.
            ...(artifact.folderId ? { folderId: artifact.folderId } : {}),
          }),
        });
        if (!response.ok) {
          return {
            ok: false as const,
            name: artifact.name,
            order: artifact.order,
            status: response.status,
          };
        }
        const file = (await response.json()) as T & { id?: unknown; path?: unknown };
        // A saved row always carries an id and a path. Anything else is not
        // safe for the composer to render or post.
        if (!file || typeof file !== 'object' || !file.id || !file.path) {
          return {
            ok: false as const,
            name: artifact.name,
            order: artifact.order,
            status: response.status,
          };
        }
        return {
          ok: true as const,
          file,
          order: artifact.order,
          name: artifact.name,
        };
      } catch {
        return {
          ok: false as const,
          name: artifact.name,
          order: artifact.order,
        };
      }
    })
  );

  const saved = settled
    .filter((result): result is Extract<SettledSave<T>, { ok: true }> => result.ok)
    .sort((a, b) => a.order - b.order)
    .map(({ file, order, name }) => ({ file, order, name }));

  const failed = settled
    .filter((result): result is Extract<SettledSave<T>, { ok: false }> => !result.ok)
    .map(({ name, order, status }) => ({
      name,
      order,
      ...(status !== undefined ? { status } : {}),
    }));

  return { saved, failed };
}

/**
 * Record that a partially failed Transloadit batch did persist media. The
 * uploader's toast is transient, so this durable in-app notice is what keeps
 * the saved rows discoverable after a reload or another toast.
 *
 * Best effort: a notification failure must never change the save outcome or
 * hold the composer lock.
 */
export async function reportSavedMedia(
  fetcher: Fetcher,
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
