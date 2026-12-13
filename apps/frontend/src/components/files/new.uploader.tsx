'use client';
import React, { useEffect, useRef, useState } from 'react';
// @ts-ignore
import Uppy, { BasePlugin, UploadResult, UppyFile } from '@uppy/core';
// @ts-ignore
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { getUppyUploadPlugin } from '@postmill-ai/react/helpers/uppy.upload';
import { Dashboard } from '@uppy/react';

import { useVariables } from '@postmill-ai/react/helpers/variable.context';
import Compressor from '@uppy/compressor';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import { uniqBy } from 'lodash';
import {
  checkUploadLimit,
  uploadMaxBytesFor,
} from '@postmill-ai/helpers/upload-limits.client';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import {
  NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS,
  beginNoWorkspaceBatch,
  clearNoWorkspacePendingMedia,
  consumeNoWorkspaceRedirectPending,
  endNoWorkspaceBatch,
  isNoWorkspaceRedirectPending,
  markNoWorkspaceRedirectPending,
  navigateToNoWorkspace,
  stashNoWorkspacePendingMedia,
  stashNoWorkspaceSavedMedia,
} from '@postmill-ai/frontend/components/layout/no.workspace';
import type { DeferredNoWorkspaceRedirectInit } from '@postmill-ai/frontend/components/layout/no.workspace';

const MB = 1024 * 1024;
const GB = 1024 * MB;

type UploadLimits = {
  maxBytes: number;
  image: { maxBytes: number };
  video: { maxBytes: number };
  audio: { maxBytes: number };
  document: { maxBytes: number };
};

const DEFAULT_LIMITS: UploadLimits = {
  maxBytes: 1 * GB,
  image: { maxBytes: 10 * MB },
  video: { maxBytes: 1 * GB },
  audio: { maxBytes: 50 * MB },
  document: { maxBytes: 50 * MB },
};

export class CompressionWrapper<M = any, B = any> extends Compressor<any, any> {
  override async prepareUpload(fileIDs: string[]) {
    const { files } = this.uppy.getState();

    // 1) Skip GIFs (and anything missing)
    const filteredIDs = fileIDs.filter((id) => {
      const f = files[id];
      if (!f) return false;

      const type = f.type ?? '';
      const name = (f.name ?? '').toLowerCase();
      const isGif = type === 'image/gif' || name.endsWith('.gif');

      return !isGif;
    });

    // 2) Let @uppy/compressor do its work (convert/resize/etc)
    return super.prepareUpload(filteredIDs);
  }
}

export function useUppyUploader(props: {
  // @ts-ignore
  onUploadSuccess: (result: UploadResult) => void;
  onStart: () => void;
  onEnd: () => void;
  allowedFileTypes: string;
  folderId?: string | null;
}) {
  const { onUploadSuccess, allowedFileTypes, folderId, onStart, onEnd } = props;
  const setLocked = useLaunchStore((state) => state.setLocked);
  const toast = useToaster();
  const t = useT();
  const { backendUrl, disableImageCompression, transloadit } =
    useVariables();
  const fetch = useFetch();

  // Mutable refs for every value the Uppy callbacks/preprocessors close over.
  // This lets us keep a single Uppy instance across renders and reconfigure it
  // explicitly rather than recreating it whenever a dependency changes.
  const limitsRef = useRef<UploadLimits>(DEFAULT_LIMITS);
  const allowedFileTypesRef = useRef(allowedFileTypes);
  const folderIdRef = useRef(folderId);
  const callbacksRef = useRef({ onUploadSuccess, onStart, onEnd });
  const backendUrlRef = useRef(backendUrl);
  const disableImageCompressionRef = useRef(disableImageCompression);
  const transloaditRef = useRef(transloadit);
  const fetchRef = useRef(fetch);
  const toastRef = useRef(toast);
  const setLockedRef = useRef(setLocked);
  const tRef = useRef(t);

  allowedFileTypesRef.current = allowedFileTypes;
  folderIdRef.current = folderId;
  callbacksRef.current = { onUploadSuccess, onStart, onEnd };
  backendUrlRef.current = backendUrl;
  disableImageCompressionRef.current = disableImageCompression;
  transloaditRef.current = transloadit;
  fetchRef.current = fetch;
  toastRef.current = toast;
  setLockedRef.current = setLocked;
  tRef.current = t;

  const uppyRef = useRef<Uppy | null>(null);

  // Fetch the shared server limits once on mount and update the live Uppy
  // restriction so the client pre-check can never drift from the server pipe.
  useEffect(() => {
    fetch('/files/limits')
      .then((res) => res.json())
      .then((data: UploadLimits) => {
        limitsRef.current = data;
        if (uppyRef.current) {
          // @ts-ignore
          uppyRef.current.setOptions({
            restrictions: { maxFileSize: data.maxBytes },
          });
        }
      })
      .catch(() => {
        // Keep the safe defaults on failure rather than blocking uploads.
      });
  }, [fetch]);

  if (!uppyRef.current) {
    // Track file order to maintain original sequence after upload
    let fileOrderIndex = 0;

    const uppy = new Uppy({
      autoProceed: true,
      restrictions: {
        maxFileSize: DEFAULT_LIMITS.maxBytes,
      },
    });

    // check for valid file types it can be something like this image/*,video/mp4.
    // If it's an image, I need to replace image/* with image/png, image/jpeg, image/jpeg, image/gif (separately)
    uppy.addPreProcessor((fileIDs) => {
      return new Promise<void>((resolve, reject) => {
        const files = uppy.getFiles();
        const allowedTypes = allowedFileTypesRef.current
          .split(',')
          .map((type) => type.trim());

        // Expand generic types to specific ones
        const expandedTypes = allowedTypes.flatMap((type) => {
          if (type === 'image/*') {
            return [
              'image/png',
              'image/jpeg',
              'image/jpg',
              'image/gif',
              'image/webp',
            ];
          }
          if (type === 'video/*') {
            return ['video/mp4', 'video/mpeg', 'video/quicktime'];
          }
          if (type === 'video/mp4' && transloaditRef.current && transloaditRef.current.length > 0) {
            return ['video/mp4', 'video/mpeg', 'video/quicktime'];
          }
          return [type];
        });

        for (const file of files) {
          if (fileIDs.includes(file.id)) {
            const fileType = file.type;

            // Check if file type is allowed
            const isAllowed = expandedTypes.some((allowedType) => {
              if (allowedType.endsWith('/*')) {
                const baseType = allowedType.replace('/*', '/');
                return fileType?.startsWith(baseType);
              }
              return fileType === allowedType;
            });

            if (!isAllowed) {
              const error = new Error(
                tRef.current(
                  'file_type_not_allowed_for_file',
                  'File type "{{fileType}}" is not allowed for file "{{fileName}}". Allowed types: {{allowedTypes}}',
                  { fileType, fileName: file.name, allowedTypes: allowedFileTypesRef.current }
                )
              );
              uppy.log(error.message, 'error');
              uppy.info(error.message, 'error', 5000);
              toastRef.current.show(
                tRef.current(
                  'file_type_not_allowed',
                  'File type "{{fileType}}" is not allowed. Allowed types: {{allowedTypes}}',
                  { fileType, allowedTypes: allowedFileTypesRef.current }
                ),
                'warning'
              );
              uppy.removeFile(file.id);
              return reject(error);
            }
          }
        }

        resolve();
      });
    });

    uppy.addPreProcessor((fileIDs) => {
      return new Promise<void>((resolve, reject) => {
        const files = uppy.getFiles();
        const limits = limitsRef.current;

        for (const file of files) {
          if (fileIDs.includes(file.id)) {
            const limitCheck = checkUploadLimit(
              { size: file.size, mimetype: file.type || '' },
              limits,
            );
            if (limitCheck.ok) {
              continue;
            }

            const maxBytes = uploadMaxBytesFor(file.type || '', limits);
            const maxMB = Math.round(maxBytes / MB);
            const error = new Error(
              tRef.current(
                'file_upload_limit_exceeded',
                'File "{{fileName}}" {{reason}}',
                { fileName: file.name, reason: limitCheck.reason }
              )
            );
            uppy.log(error.message, 'error');
            uppy.info(error.message, 'error', 5000);
            toastRef.current.show(
              tRef.current(
                'upload_max_size_toast',
                'Maximum size allowed is {{size}}MB.',
                { size: maxMB }
              ),
              'warning'
            );
            uppy.removeFile(file.id); // Remove file from queue
            return reject(error);
          }
        }

        resolve();
      });
    });

    const { plugin, options } = getUppyUploadPlugin(
      transloaditRef.current.length > 0 ? 'transloadit' : 'local',
      fetchRef.current,
      backendUrlRef.current,
      transloaditRef.current
    );

    uppy.use(plugin, options);
    if (!disableImageCompressionRef.current) {
      uppy.use(CompressionWrapper, {
        convertTypes: ['image/jpeg', 'image/png', 'image/webp'],
        maxWidth: 1000,
        maxHeight: 1000,
        quality: 1,
      });
    }
    // Set additional metadata when a file is added
    uppy.on('file-added', (file) => {
      setLockedRef.current(true);
      uppy.setFileMeta(file.id, {
        addedOrder: fileOrderIndex++, // Track original order for sorting after upload
        // Uppy appends allowed meta fields to the FormData verbatim, so
        // `undefined` would be sent as the literal string "undefined".
        folderId: folderIdRef.current ?? '',
      });
    });
    uppy.on('error', (result) => {
      uppy.clear();
      setLockedRef.current(false);
      callbacksRef.current.onEnd();
      fileOrderIndex = 0;
    });
    uppy.on('upload-start', () => {
      callbacksRef.current.onStart();
    });
    uppy.on('complete', async (result) => {
      for (const file of [...result.successful]) {
        uppy.removeFile(file.id);
      }

      callbacksRef.current.onEnd();
      // Sort results by original add order to maintain file sequence
      const sortedSuccessful = [...result.successful].sort((a, b) => {
        const orderA = +((a.meta as any)?.addedOrder ?? 0);
        const orderB = +((b.meta as any)?.addedOrder ?? 0);
        return orderA - orderB;
      });

      if (transloaditRef.current.length > 0) {
        // @ts-ignore
        const allRes = result.transloadit[0].results;
        const toSave = uniqBy<{ name: string; originalName: string; path: string; order: number }>(
          // @ts-ignore
          Object.values(allRes).flatMap((p: any[]) => {
            return p.flatMap((item) => ({
              name: item.url.split('/').pop(),
              originalName: item.name || '',
              path: item.url,
              order: +item.user_meta.addedOrder,
            }));
          }),
          (item) => item.name
        );

        // `/files/save-media` persists one row per call. A batch that loses
        // workspace membership mid-flight can therefore have already written
        // rows when a later call answers 403 NO_WORKSPACE. Settle every call
        // independently, confirm the rows that did land, and keep the tab open
        // long enough to report them: the layout defers the redirect for these
        // requests, so the uploader owns the route out of the tab. The batch
        // flag also holds off an app-wide poll that loses the workspace at the
        // same moment, which would otherwise unload the tab before the notice
        // below is stashed.
        //
        // Count rows as each call lands and register the batch's notice flusher.
        // If another save never settles, the batch overruns its deferral bound
        // and the layout redirects. The flusher reports the rows that already
        // persisted *and* the saves that are still unresolved: the server can
        // commit one of those after the tab stops observing the response, so
        // the workspace-lost page must tell the user to check Files instead of
        // presenting the confirmed count as the whole outcome.
        let savedCount = 0;
        let reportedCount = 0;
        let settledCount = 0;
        let reportedPending = 0;
        const reportSavedMedia = () => {
          const delta = savedCount - reportedCount;
          if (delta <= 0) {
            return;
          }
          stashNoWorkspaceSavedMedia(delta);
          reportedCount = savedCount;
        };
        const reportBatchNotice = () => {
          reportSavedMedia();
          const pending = toSave.length - settledCount;
          if (pending > 0) {
            stashNoWorkspacePendingMedia(pending);
            reportedPending = pending;
          }
        };
        const settled = await (async () => {
          const batch = beginNoWorkspaceBatch(
            NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS,
            reportBatchNotice,
          );
          try {
            return await Promise.allSettled(
              toSave.map(async ({ name, path, originalName, order }) => {
                try {
                  const init: DeferredNoWorkspaceRedirectInit = {
                    method: 'POST',
                    deferNoWorkspaceRedirect: true,
                    body: JSON.stringify({
                      name,
                      originalName,
                      path,
                    }),
                  };
                  const response = await fetchRef.current(
                    '/files/save-media',
                    init
                  );
                  const body = await response.json().catch(() => null);
                  if (
                    response.status === 403 &&
                    body?.error === 'NO_WORKSPACE'
                  ) {
                    return { noWorkspace: true as const, order };
                  }
                  if (body == null) {
                    throw new Error(
                      'save-media returned an unreadable response'
                    );
                  }
                  savedCount += 1;
                  return { file: body, order };
                } finally {
                  settledCount += 1;
                }
              })
            );
          } finally {
            endNoWorkspaceBatch(reportBatchNotice, batch);
          }
        })();
        // If a save that was still pending during the cap flush settles before
        // the tab leaves, its row is now accounted for; drop that batch's share
        // of the uncertain notice so it cannot contradict the saved count.
        if (reportedPending > 0) {
          clearNoWorkspacePendingMedia(reportedPending);
          reportedPending = 0;
        }

        const outcomes = settled.flatMap((result) =>
          result.status === 'fulfilled' ? [result.value] : []
        );
        const savedFiles = outcomes
          .flatMap((outcome) => ('file' in outcome ? [outcome] : []))
          .sort((a, b) => a.order - b.order)
          .map((outcome) => outcome.file);
        const lostWorkspace =
          // A poll or another request may have recorded the lost workspace
          // while this batch was saving. Read it without consuming: an
          // overlapping batch still in flight has to perform the redirect, but
          // this batch's rows still belong in the notice.
          isNoWorkspaceRedirectPending() ||
          outcomes.some((outcome) => 'noWorkspace' in outcome);

        setLockedRef.current(false);
        fileOrderIndex = 0;

        if (lostWorkspace && savedFiles.length > 0) {
          // Record the notice before any callback runs, so a host that
          // navigates in `onUploadSuccess` cannot lose it. The delta also
          // covers a batch whose bound lapsed: the layout may already have
          // flushed the rows saved before this call settled, in which case
          // only the rest is still owed.
          reportSavedMedia();
        }

        if (
          savedFiles.length > 0 ||
          (!lostWorkspace && settled.every((r) => r.status === 'fulfilled'))
        ) {
          callbacksRef.current.onUploadSuccess(savedFiles);
        }

        if (lostWorkspace) {
          // The layout skipped its redirect for this batch (and every other
          // request that lost the workspace meanwhile). Route only once no
          // other save batch is still in flight, so its rows can be reported
          // too; the last batch out owns the redirect.
          markNoWorkspaceRedirectPending();
          if (consumeNoWorkspaceRedirectPending()) {
            navigateToNoWorkspace();
          }
        }
        return;
      }

      setLockedRef.current(false);
      fileOrderIndex = 0;
      callbacksRef.current.onUploadSuccess(sortedSuccessful.map((p) => p.response.body));
    });
    uppy.on('upload-success', (file, response) => {
      // @ts-ignore
      uppy.setFileState(file.id, {
        // @ts-ignore
        progress: uppy.getState().files[file.id].progress,
        // @ts-ignore
        uploadURL: response.body.Location,
        response: response,
        isPaused: false,
      });
    });
    uppyRef.current = uppy;
  }

  return uppyRef.current;
}
