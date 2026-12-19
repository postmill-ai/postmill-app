'use client';

import { useCallback } from 'react';
import { useSWRConfig } from 'swr';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import type { UploadedFile } from './upload.types';

/**
 * Persist a finished upload as a personal in-app notification.
 *
 * A finished batch can land after the user has switched folders or left the
 * Files page. The transient toast (and the page's local list refresh) cannot
 * follow them; the notification bell can, because the row lives on the server
 * and names the folder that actually received the files.
 *
 * The request is best-effort: a failed notification must never turn a
 * successful upload into an error.
 */
export const useUploadCompletionNotice = () => {
  const fetch = useFetch();
  const { mutate } = useSWRConfig();

  return useCallback(
    async (files: UploadedFile[] | null | undefined) => {
      const counts = new Map<string | null, number>();
      for (const file of files ?? []) {
        // A refused save-media response is an error envelope, not a file row.
        if (typeof file?.id !== 'string' || !file.id) continue;
        const folderId = file.folderId ?? null;
        counts.set(folderId, (counts.get(folderId) ?? 0) + 1);
      }
      if (counts.size === 0) return;

      const destinations = Array.from(counts, ([folderId, fileCount]) => ({
        folderId,
        fileCount,
      }));

      try {
        const res = await fetch('/notifications/upload-complete', {
          method: 'POST',
          body: JSON.stringify({ destinations }),
        });
        if (!res.ok) return;
        // Refresh the bell immediately instead of waiting for its 30s poll.
        mutate('notifications-count');
        mutate('notifications-list');
      } catch {
        // Best-effort notice — never surface a notification failure to the
        // uploader whose files were saved successfully.
      }
    },
    [fetch, mutate]
  );
};
