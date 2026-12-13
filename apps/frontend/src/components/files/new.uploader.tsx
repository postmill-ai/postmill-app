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
  beginNoWorkspaceSaveBatch,
  consumeNoWorkspaceRedirectPending,
  endNoWorkspaceSaveBatch,
  isNoWorkspaceRedirectPending,
  isNoWorkspaceSaveBatchActive,
  markNoWorkspaceRedirectPending,
  navigateToNoWorkspace,
  renewNoWorkspaceSaveBatchDeferral,
  stashNoWorkspaceSavedMedia,
} from '@postmill-ai/frontend/components/layout/no.workspace';
import type { DeferredNoWorkspaceRedirectInit, NoWorkspaceSaveBatch } from '@postmill-ai/frontend/components/layout/no.workspace';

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

/**
 * Whether a local upload response is the backend's `403 NO_WORKSPACE`.
 *
 * XHRUpload bypasses the `useFetch` wrapper, so this response never reaches the
 * layout's `afterRequest`. The uploader reads the bare XHR instead, because a
 * revoked workspace can arrive while some files in the batch already stored —
 * those rows must be reported before the redirect.
 */
const isNoWorkspaceUploadResponse = (
  response: XMLHttpRequest | null | undefined
): boolean => {
  if (!response || response.status !== 403) {
    return false;
  }
  try {
    const body =
      typeof response.responseText === 'string' && response.responseText
        ? JSON.parse(response.responseText)
        : ((response as any).response ?? (response as any).body);
    return body?.error === 'NO_WORKSPACE';
  } catch {
    return false;
  }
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

  // Local (non-Transloadit) uploads post straight to /files/upload-server with
  // XHRUpload, so they never pass through `useFetch`/`afterRequest`. Track the
  // batch here so a NO_WORKSPACE — from the upload itself or from a poll racing
  // it — is reported instead of unloading the tab with the stored files
  // unaccounted for.
  const localBatchActiveRef = useRef(false);
  const localBatchFinishedRef = useRef(false);
  // The handle for this uploader's own deferral window. Passing it back on
  // release (and on renewal) keeps a stale batch from releasing a younger one.
  const localBatchRef = useRef<NoWorkspaceSaveBatch | null>(null);
  // Set from the raw response before Uppy's `error` event runs. The `error`
  // handler must not clear the batch then: its state carries the addedOrder
  // metadata that a sibling's late `upload-success` still needs, and clearing
  // would also drop the rows that already stored before `complete` can report
  // them.
  const localLostWorkspaceRef = useRef(false);
  // Keep the added order alongside each stored row: a lost-workspace batch has
  // to hand the host the same order the normal completion path does, and
  // concurrent XHRs finish in whatever order the network returns them.
  const localPersistedRef = useRef<{ body: any; order: number }[]>([]);
  // Rows already handed to the host by an upload that completed before the
  // workspace was lost. The lost-batch report must not hand them over twice,
  // though they still count in the notice (the composer state is about to be
  // unloaded, so the rows only remain in the Files library).
  const localReportedRef = useRef(new Set<any>());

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

    // Local uploads bypass the fetch wrapper, so the uploader owns both the
    // deferral and the redirect for their NO_WORKSPACE responses.
    const isLocalUpload = () => transloaditRef.current.length === 0;

    // autoProceed can run several uploads at once (one per add). The batch
    // stays deferred until the last of them settles, so an earlier completion
    // cannot end the deferral while another file is still uploading.
    const hasActiveUploads = () => {
      const state = uppy.getState() as any;
      return Object.keys(state?.currentUploads ?? {}).length > 0;
    };

    const releaseLocalBatch = () => {
      if (!localBatchActiveRef.current) {
        return;
      }
      localBatchActiveRef.current = false;
      const batch = localBatchRef.current;
      localBatchRef.current = null;
      endNoWorkspaceSaveBatch(batch ?? undefined);
    };

    const beginLocalBatch = () => {
      if (!isLocalUpload()) {
        return;
      }
      if (localBatchActiveRef.current) {
        const batch = localBatchRef.current;
        if (batch && isNoWorkspaceSaveBatchActive(batch)) {
          // Another autoProceed upload in the same batch started; keep the
          // batch's original window rather than arming a second one.
          return;
        }
        // The previous batch outlived its own window without settling. Release
        // its handle so it cannot linger, and let this upload arm a fresh
        // window instead of inheriting a marker that can never be released.
        releaseLocalBatch();
      }
      localBatchActiveRef.current = true;
      localBatchFinishedRef.current = false;
      localLostWorkspaceRef.current = false;
      localPersistedRef.current = [];
      localReportedRef.current = new Set();
      // Hold off every other request's NO_WORKSPACE redirect while this batch
      // uploads: a poll that loses the workspace mid-batch would otherwise
      // unload the tab before the files that already stored are reported.
      localBatchRef.current = beginNoWorkspaceSaveBatch();
    };

    // Stored rows in the order the user added them, matching the normal
    // completion path. `upload-success` fires in network-completion order.
    const sortedPersistedBodies = () =>
      [...localPersistedRef.current]
        .sort((a, b) => a.order - b.order)
        .map((entry) => entry.body);

    // A stored row is identified by its media id; fall back to the object when
    // a response carries no id.
    const reportedKey = (body: any) => body?.id ?? body;

    /**
     * Report the stored rows and route to /no-workspace. Only the batch that
     * settles last may do this: an overlapping media batch still has to report
     * its own rows first, and the last one out performs the redirect.
     */
    const routeLostLocalBatch = () => {
      if (localBatchFinishedRef.current) {
        return;
      }
      localBatchFinishedRef.current = true;
      setLockedRef.current(false);
      fileOrderIndex = 0;
      const persisted = sortedPersistedBodies();
      if (persisted.length > 0) {
        // Same contract as the Transloadit save path: record what already
        // persisted before any host callback can navigate, hand it to the
        // host, then route with the notice.
        stashNoWorkspaceSavedMedia(persisted.length);
        const unreported = persisted.filter(
          (body) => !localReportedRef.current.has(reportedKey(body)),
        );
        if (unreported.length > 0) {
          callbacksRef.current.onUploadSuccess(unreported);
        }
      }
      releaseLocalBatch();
      markNoWorkspaceRedirectPending();
      if (consumeNoWorkspaceRedirectPending()) {
        navigateToNoWorkspace();
      }
    };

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
      transloaditRef.current,
      {
        // A lost workspace will never succeed on retry. Fail once so the
        // upload-error handler can report the files that persisted instead of
        // leaving the tab holding the redirect for four timed retries.
        shouldRetry: (xhr: XMLHttpRequest) =>
          !isNoWorkspaceUploadResponse(xhr),
        // XHRUpload reports the raw response before its `upload-error`/`error`
        // events. Record the revoked workspace here so the `error` handler
        // knows to keep the batch (and its file metadata) until `complete`
        // reports every row that stored.
        onAfterResponse: (xhr: XMLHttpRequest) => {
          if (isLocalUpload() && isNoWorkspaceUploadResponse(xhr)) {
            localLostWorkspaceRef.current = true;
          }
        },
      }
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
      if (isLocalUpload() && localLostWorkspaceRef.current) {
        // The workspace was revoked mid-upload. Keep the batch's files (and
        // its deferral): a sibling request may already be accepted and store
        // its row after this error, and `complete` needs the remaining file
        // metadata to report every stored row in composer order. It owns the
        // redirect, so neither clear nor release here.
        return;
      }
      uppy.clear();
      setLockedRef.current(false);
      callbacksRef.current.onEnd();
      fileOrderIndex = 0;
      // `complete` is the normal settlement path, but an aborted or rejected
      // run may end here without it. Leaving the batch marked would both defer
      // every other request's redirect and keep the next local upload from
      // arming its own deferral.
      releaseLocalBatch();
    });
    uppy.on('cancel-all', () => {
      // The user (or the host) ended the batch before it could complete;
      // nothing is left to report, so drop the deferral immediately.
      releaseLocalBatch();
    });
    uppy.on('upload-start', () => {
      beginLocalBatch();
      callbacksRef.current.onStart();
    });
    uppy.on('upload-error', (_file, _error, response) => {
      // The workspace was revoked while this local batch was uploading. Some
      // files may already be stored, and a sibling request that was accepted
      // before the revocation can still store its row after this error, so do
      // not report yet: `complete` hands the host every stored row in composer
      // order and then routes.
      if (
        isLocalUpload() &&
        isNoWorkspaceUploadResponse(response as unknown as XMLHttpRequest)
      ) {
        localLostWorkspaceRef.current = true;
        markNoWorkspaceRedirectPending();
      }
    });
    uppy.on('upload-progress', () => {
      // A local upload can outlive the fixed deferral window (a 1 GB video on
      // a slow connection). Renew only while bytes are actually moving, so a
      // stalled upload still expires and cannot pin the tab.
      const batch = localBatchRef.current;
      if (localBatchActiveRef.current && batch) {
        renewNoWorkspaceSaveBatchDeferral(batch);
      }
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
        const settled = await (async () => {
          const saveBatch = beginNoWorkspaceSaveBatch();
          try {
            return await Promise.allSettled(
              toSave.map(async ({ name, path, originalName, order }) => {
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
                if (response.status === 403 && body?.error === 'NO_WORKSPACE') {
                  return { noWorkspace: true as const, order };
                }
                if (body == null) {
                  throw new Error('save-media returned an unreadable response');
                }
                return { file: body, order };
              })
            );
          } finally {
            endNoWorkspaceSaveBatch(saveBatch);
          }
        })();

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
          // navigates in `onUploadSuccess` cannot lose it.
          stashNoWorkspaceSavedMedia(savedFiles.length);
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

      if (localBatchFinishedRef.current) {
        // The upload itself already reported the lost workspace and released
        // the batch; there is nothing left to hand to the host.
        return;
      }

      const persisted = sortedSuccessful.map((p) => p.response.body);
      const lostWorkspace =
        // The upload itself answered NO_WORKSPACE, or a poll (or another
        // request the upload deferred) may be the only one that noticed the
        // lost workspace while this batch was uploading.
        localLostWorkspaceRef.current || isNoWorkspaceRedirectPending();

      setLockedRef.current(false);
      fileOrderIndex = 0;

      if (lostWorkspace) {
        // Wait for the last concurrent upload; it reports every stored row and
        // owns the redirect.
        if (!hasActiveUploads()) {
          routeLostLocalBatch();
        }
        return;
      }

      callbacksRef.current.onUploadSuccess(persisted);
      // These rows are with the host now. A later row in this batch losing the
      // workspace must not hand them over a second time.
      for (const body of persisted) {
        localReportedRef.current.add(reportedKey(body));
      }
      if (!hasActiveUploads()) {
        releaseLocalBatch();
      }
    });
    uppy.on('upload-success', (file, response) => {
      if (isLocalUpload() && response?.body) {
        // `/files/upload-server` returns the stored row. Keep it here too: the
        // completion result can omit rows once Uppy's error handling settles
        // the run, and the lost-workspace report must still name every row
        // that persisted.
        localPersistedRef.current.push({
          body: response.body,
          order: +((file as any).meta?.addedOrder ?? 0),
        });
      }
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
