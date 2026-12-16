'use client';
import React, { useEffect, useRef, useState } from 'react';
// @ts-ignore
import Uppy, { BasePlugin, UppyFile } from '@uppy/core';
// @ts-ignore
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { getUppyUploadPlugin } from '@postmill-ai/react/helpers/uppy.upload';
import { Dashboard } from '@uppy/react';

import { useVariables } from '@postmill-ai/react/helpers/variable.context';
import Compressor from '@uppy/compressor';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import { collectTransloaditSaves } from './transloadit-results';
import {
  checkUploadLimit,
  UPLOAD_ALLOWED_MIME_TYPES,
  uploadMaxBytesFor,
} from '@postmill-ai/helpers/upload-limits.client';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useUppyDashboardA11y } from '@postmill-ai/frontend/components/files/uppy.a11y';
import { readErrorMessage } from '@postmill-ai/frontend/components/media-tools/designer/read-error-message';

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
  image: { maxBytes: 50 * MB },
  video: { maxBytes: 1 * GB },
  audio: { maxBytes: 50 * MB },
  document: { maxBytes: 50 * MB },
};

type UploadFile = UppyFile<any, any>;
type Translate = ReturnType<typeof useT>;

const expandedAllowedTypes = (allowedFileTypes: string, transloadit: string[]) =>
  allowedFileTypes
    .split(',')
    .map((type) => type.trim())
    .filter(Boolean)
    .flatMap((type) => {
      if (type === 'image/*') {
        return ['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp'];
      }
      if (type === 'video/*') {
        return ['video/mp4', 'video/mpeg', 'video/quicktime'];
      }
      if (type === 'video/mp4' && transloadit.length > 0) {
        return ['video/mp4', 'video/mpeg', 'video/quicktime'];
      }
      return [type];
    });

const formatBytes = (bytes: number) => {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'] as const;
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${Number(value.toFixed(1))} ${units[unit]}`;
};

const uploadValidationError = (
  file: Pick<UploadFile, 'name' | 'type' | 'size'>,
  allowedFileTypes: string,
  limits: UploadLimits,
  transloadit: string[],
  t: Translate
): string | null => {
  const fileType = file.type || '';
  const fileName = file.name || t('unnamed_file', 'Unnamed file');
  const expandedTypes = expandedAllowedTypes(allowedFileTypes, transloadit);
  const isAllowed = expandedTypes.some((allowedType) =>
    allowedType.endsWith('/*')
      ? fileType.startsWith(allowedType.replace('/*', '/'))
      : fileType === allowedType
  );

  if (!isAllowed || !UPLOAD_ALLOWED_MIME_TYPES.has(fileType)) {
    const supportsStandardVideoTypes = [
      'video/mp4',
      'video/webm',
      'video/quicktime',
    ].every((type) => expandedTypes.includes(type));
    if (
      !isAllowed &&
      supportsStandardVideoTypes &&
      (fileType.startsWith('video/') || /\.avi$/i.test(fileName))
    ) {
      return t(
        'only_video_formats_supported',
        '{{fileName}}: Only MP4, WebM and MOV videos are supported.',
        { fileName }
      );
    }
    return t(
      'file_type_not_allowed_for_file',
      'File type "{{fileType}}" is not allowed for file "{{fileName}}". Allowed types: {{allowedTypes}}',
      {
        fileType,
        fileName,
        allowedTypes: allowedFileTypes,
        interpolation: { escapeValue: false },
      }
    );
  }

  const limitCheck = checkUploadLimit(
    { size: file.size || 0, mimetype: fileType },
    limits
  );
  if (limitCheck.ok) return null;

  const category = fileType.startsWith('image/')
    ? 'image'
    : fileType.startsWith('video/')
      ? 'video'
      : fileType === 'application/pdf' ||
          fileType === 'application/json' ||
          fileType.startsWith('text/')
        ? 'document'
        : 'audio';
  const categoryLabels = {
    image: t('upload_category_image', 'image'),
    video: t('upload_category_video', 'video'),
    audio: t('upload_category_audio', 'audio'),
    document: t('upload_category_document', 'document'),
  };
  const categoryLabel = categoryLabels[category];
  return t(
    'file_upload_limit_exceeded_detailed',
    '{{fileName}} is {{fileSize}}; the {{category}} limit is {{maxSize}}.',
    {
      fileName,
      fileSize: formatBytes(file.size || 0),
      category: categoryLabel,
      maxSize: formatBytes(uploadMaxBytesFor(fileType, limits)),
      // File names are user text and the info banner renders them as text,
      // so i18next escaping would only show entities (a&amp;b) instead of
      // the literal name.
      interpolation: { escapeValue: false },
    }
  );
};

const readXhrErrorMessage = async (
  error: { message: string; request?: XMLHttpRequest },
  response: unknown,
  fallback: string
) => {
  const xhr = (response as XMLHttpRequest | undefined) || error.request;
  if (!xhr?.responseText) return fallback;
  return readErrorMessage(
    new Response(xhr.responseText, { status: xhr.status || 500 }),
    fallback
  );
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
  /** Saved file rows for the completed batch (local upload or Transloadit). */
  onUploadSuccess: (result: any[]) => void;
  onFileUploadSuccess?: (savedFile: any, file?: UploadFile) => void;
  onFileUploadError?: (file: UploadFile, message: string) => void;
  onStart: () => void;
  onEnd: () => void;
  allowedFileTypes: string;
  folderId?: string | null;
  preserveFilesOnError?: boolean;
  validateBeforeAdd?: boolean;
}) {
  const {
    onUploadSuccess,
    onFileUploadSuccess,
    onFileUploadError,
    allowedFileTypes,
    folderId,
    onStart,
    onEnd,
    preserveFilesOnError = false,
    validateBeforeAdd = false,
  } = props;
  useUppyDashboardA11y();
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
  const callbacksRef = useRef({
    onUploadSuccess,
    onFileUploadSuccess,
    onFileUploadError,
    onStart,
    onEnd,
  });
  const preserveFilesOnErrorRef = useRef(preserveFilesOnError);
  const validateBeforeAddRef = useRef(validateBeforeAdd);
  const backendUrlRef = useRef(backendUrl);
  const disableImageCompressionRef = useRef(disableImageCompression);
  const transloaditRef = useRef(transloadit);
  const fetchRef = useRef(fetch);
  const toastRef = useRef(toast);
  const setLockedRef = useRef(setLocked);
  const tRef = useRef(t);

  allowedFileTypesRef.current = allowedFileTypes;
  folderIdRef.current = folderId;
  callbacksRef.current = {
    onUploadSuccess,
    onFileUploadSuccess,
    onFileUploadError,
    onStart,
    onEnd,
  };
  preserveFilesOnErrorRef.current = preserveFilesOnError;
  validateBeforeAddRef.current = validateBeforeAdd;
  backendUrlRef.current = backendUrl;
  disableImageCompressionRef.current = disableImageCompression;
  transloaditRef.current = transloadit;
  fetchRef.current = fetch;
  toastRef.current = toast;
  setLockedRef.current = setLocked;
  tRef.current = t;

  const uppyRef = useRef<Uppy | null>(null);
  // Set while the owning component is unmounted (thread item deleted, channel
  // switched, composer closed). Cancels any in-flight upload and makes late
  // Uppy callbacks no-ops instead of appending media somewhere else.
  const disposedRef = useRef(false);

  useEffect(() => {
    // Reset on setup so React StrictMode's mount/cleanup/remount cycle does not
    // leave the instance permanently disposed.
    disposedRef.current = false;
    return () => {
      disposedRef.current = true;
      uppyRef.current?.cancelAll();
      setLockedRef.current(false);
    };
  }, []);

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
    const retryingFileIds = new Set<string>();
    // Successful files can stay in Uppy while thumbnail generation finishes.
    // Remember what has already been handed to the host so a later batch's
    // completion cannot deliver the same saved media twice.
    const deliveredFileIds = new Set<string>();
    // Transloadit keeps the lock after `complete` while `/files/save-media`
    // runs. A second batch can be dropped in that window, so the lock is
    // reference-counted by saves and only released when this uploader has
    // neither a save nor a queued file left.
    let pendingSaves = 0;

    // Release the caller's loading state when a selection has nothing left to
    // upload, so it is not left spinning until an empty run finishes.
    const releaseIdle = () => {
      setLockedRef.current(false);
      callbacksRef.current.onEnd();
      fileOrderIndex = 0;
    };

    const uppy = new Uppy({
      autoProceed: true,
      restrictions: {
        maxFileSize: DEFAULT_LIMITS.maxBytes,
      },
      // `autoProceed` schedules a run for every batch Uppy accepted, even when
      // the `file-added` handler removed all of its files. A run with no files
      // still reaches the uploader pre-processors: Transloadit would POST an
      // assembly with num_expected_upload_files=0 and watch it run. Refuse such
      // a run before any pre-processor executes.
      onBeforeUpload: (files: Record<string, UploadFile>) => {
        const queued = Object.values(files);
        const currentUploads = uppy.getState().currentUploads;
        const inFlight = new Set(
          Object.values(currentUploads).flatMap((upload: any) => upload.fileIDs)
        );
        // A file's `progress.uploadStarted` stays null while a provider
        // pre-processor (e.g. the Transloadit assembly handshake) is creating
        // the upload, so `currentUploads` is what identifies files that already
        // belong to an in-flight run.
        const waiting = queued.filter(
          (file) =>
            file.progress?.uploadStarted == null && !inFlight.has(file.id)
        );
        if (waiting.length > 0) {
          return true;
        }
        // Nothing is left to start. If no run is in flight either, release the
        // caller's loading state immediately instead of waiting for an empty
        // run. Otherwise the in-flight run owns the lock and will release it
        // when it completes.
        if (Object.keys(currentUploads).length === 0) {
          releaseIdle();
        }
        return false;
      },
      onBeforeFileAdded: (file: UploadFile, files: Record<string, UploadFile>) => {
        if (Object.hasOwn(files, file.id)) return false;
        if (!validateBeforeAddRef.current) return true;
        const message = uploadValidationError(
          file,
          allowedFileTypesRef.current,
          limitsRef.current,
          transloaditRef.current,
          tRef.current
        );
        if (!message) return true;
        uppy.info(message, 'error', 5000);
        toastRef.current.show(message, 'warning');
        return false;
      },
    });

    const releaseLockIfIdle = () => {
      if (pendingSaves > 0) return;
      const files = uppy.getFiles();
      const pending = preserveFilesOnErrorRef.current
        ? files.some((file) => !(file as any).error)
        : files.length > 0;
      if (pending) return;
      setLockedRef.current(false);
    };

    // Uppy's core listener re-emits every `upload-error` as an `error` event
    // that carries no file (the failing file is only on `upload-error`), and it
    // emits that `error` only after the per-file listeners run. Track the
    // failed files ourselves and remove only those. Transloadit forbids removing
    // a file while its assembly is running, so defer those removals until the
    // assembly finishes.
    const pendingFailedFiles = new Set<string>();
    // A failed file must stay in the queue until the async `upload-error`
    // listener has read the server response and reported it through
    // `onFileUploadError`. Removing it in the synchronous event burst would
    // make that listener early-return, dropping the message.
    const filesAwaitingErrorMessage = new Set<string>();

    const isInActiveTransloaditUpload = (fileId: string) => {
      if (transloaditRef.current.length === 0) return false;
      const currentUploads = uppy.getState().currentUploads ?? {};
      return Object.values(currentUploads).some((upload: any) =>
        (upload?.fileIDs ?? []).includes(fileId)
      );
    };

    const flushFailedFiles = () => {
      for (const fileId of [...pendingFailedFiles]) {
        if (!uppy.getState().files[fileId]) {
          pendingFailedFiles.delete(fileId);
          filesAwaitingErrorMessage.delete(fileId);
          continue;
        }
        if (filesAwaitingErrorMessage.has(fileId)) continue;
        if (isInActiveTransloaditUpload(fileId)) continue;
        uppy.removeFile(fileId);
        pendingFailedFiles.delete(fileId);
      }
      if (uppy.getFiles().length === 0) {
        fileOrderIndex = 0;
      }
      releaseLockIfIdle();
    };

    const deferFailedFile = (fileId: string) => {
      pendingFailedFiles.add(fileId);
      // Wait for the synchronous error/upload-error burst to settle before
      // deciding whether the failed file can be removed.
      queueMicrotask(flushFailedFiles);
    };

    const removeSuccessfulFiles = (fileIds: string[]) => {
      const remove = () => {
        for (const fileId of fileIds) uppy.removeFile(fileId);
        releaseLockIfIdle();
      };
      let thumbnailsPending = false;
      uppy.iteratePlugins((plugin) => {
        if (plugin.id.endsWith('ThumbnailGenerator')) {
          thumbnailsPending ||= Boolean(
            (plugin as unknown as { queueProcessing?: boolean }).queueProcessing
          );
        }
      });
      if (!thumbnailsPending) {
        remove();
        return;
      }
      uppy.once('thumbnail:all-generated' as any, remove);
    };

    // The upload has already persisted these rows. If the host cannot take
    // them (for example its media handler is gone because the composer was
    // closed while the batch was in flight), leaving only a Files row would
    // hide the result. Keep a persistent toast that names Files instead.
    const deliverSavedMedia = async (savedFiles: any[]) => {
      try {
        await callbacksRef.current.onUploadSuccess(savedFiles);
      } catch {
        const count = savedFiles.filter(
          (file) => file && typeof file === 'object'
        ).length;
        if (!count) return;
        toastRef.current.show(
          `${tRef.current('uploaded_n_files', 'Uploaded {{count}} file', {
            count,
          })} — ${tRef.current('saved_to_files', 'Saved to Files')}`,
          'warning',
          '/files',
          tRef.current('open_in_files', 'Open in Files'),
          true
        );
      }
    };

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
    // Per-file validation belongs on `file-added`, not in a pre-processor.
    // A pre-processor rejection is a whole-run error in Uppy, so one rejected
    // file would abort the run and the error handler would clear the other
    // valid files queued with it.
    uppy.on('file-added', (file) => {
      if (!validateBeforeAddRef.current) {
        const message = uploadValidationError(
          file,
          allowedFileTypesRef.current,
          limitsRef.current,
          transloaditRef.current,
          tRef.current
        );
        if (message) {
          uppy.log(message, 'error');
          uppy.info(message, 'error', 5000);
          toastRef.current.show(message, 'warning');
          // Remove only this file. Rejecting the upload run instead would let
          // Uppy's whole-run error clear every other file queued with it.
          uppy.removeFile(file.id);
          return;
        }
      }
      setLockedRef.current(true);
      uppy.setFileMeta(file.id, {
        addedOrder: fileOrderIndex++, // Track original order for sorting after upload
        // Uppy appends allowed meta fields to the FormData verbatim, so
        // `undefined` would be sent as the literal string "undefined".
        folderId: folderIdRef.current ?? '',
      });
    });
    uppy.on('error', (_error, file) => {
      if (disposedRef.current) return;
      if (!preserveFilesOnErrorRef.current) {
        const hasFailedFiles = uppy.getFiles().some((p) => (p as any).error);
        if (file?.id) {
          // Some plugins report the failing file directly on the error event.
          deferFailedFile(file.id);
        } else if (!hasFailedFiles && pendingFailedFiles.size === 0) {
          // Uppy's core listener re-emits a per-file `upload-error` here with no
          // file; those files already carry `.error` and are handled by
          // `upload-error`. Only a genuine whole-run failure (no failed file at
          // all) should clear the uploader, because clearing drops every queued
          // and uploading batch along with the failure.
          pendingFailedFiles.clear();
          uppy.clear();
          fileOrderIndex = 0;
        }
        // The run may have removed its upload since the earlier deferred flush,
        // so retry once the current event burst has settled.
        if (pendingFailedFiles.size > 0 || hasFailedFiles) {
          queueMicrotask(flushFailedFiles);
        }
      }
      callbacksRef.current.onEnd();
      // A save from an earlier batch or a queued later batch may still be
      // running; only unlock when neither is left.
      if (!preserveFilesOnErrorRef.current) releaseLockIfIdle();
    });
    uppy.on('upload-start', () => {
      if (disposedRef.current) return;
      callbacksRef.current.onStart();
    });
    uppy.on('upload-retry', (file) => {
      retryingFileIds.add(file.id);
    });
    uppy.on('upload-error', (file) => {
      // The per-file event carries the file that failed; remove only that one.
      // Keep it until the async listener below has reported the server message.
      if (file?.id && !preserveFilesOnErrorRef.current) {
        filesAwaitingErrorMessage.add(file.id);
        deferFailedFile(file.id);
      }
    });
    uppy.on('upload-error', async (file, error, response) => {
      if (!file) return;
      try {
        const fallback = tRef.current(
          'could_not_upload_file',
          'Could not upload {{fileName}}.',
          { fileName: file.name }
        );
        const message = await readXhrErrorMessage(error, response, fallback);
        if (!uppy.getState().files[file.id]) return;
        uppy.setFileState(file.id, { error: message });
        const info = uppy.getState().info;
        const hasErrorInfo = info.some((item) => item.type === 'error');
        uppy.setState({
          error: message,
          info: info.map((item) =>
            item.type === 'error' ? { ...item, message, details: null } : item
          ),
        });
        if (!hasErrorInfo) uppy.info(message, 'error', 5000);
        callbacksRef.current.onFileUploadError?.(file, message);
      } finally {
        // Only now may the failed file be removed. Transloadit removals are
        // still deferred by `isInActiveTransloaditUpload` until the run ends.
        filesAwaitingErrorMessage.delete(file.id);
        if (!preserveFilesOnErrorRef.current) queueMicrotask(flushFailedFiles);
      }
    });
    uppy.on('complete', async (result) => {
      // The owning editor can be gone by the time a slow upload finishes
      // (deleted item, channel switch, composer close). Never deliver media to
      // a store entry that no longer represents this upload.
      if (disposedRef.current) return;
      // Count the whole completion as one save before touching the files, so a
      // batch that is still being saved (or delivered) keeps the composer lock
      // even after its own files have been removed.
      pendingSaves += 1;
      try {
        // Uppy retries every file that still carries an error when a later batch
        // starts. When that retry succeeds and the new batch has files of its
        // own, Uppy discards the retry result and `complete` only carries the new
        // batch. Reconcile those successes from Uppy's state so their saved media
        // is delivered instead of being left unattached for another retry.
        const completedIds = new Set(result.successful.map((file) => file.id));
        const failedIds = new Set((result.failed ?? []).map((file) => file.id));
        // Files in another active upload are not retries from an earlier batch.
        const activeUploadFileIds = new Set(
          Object.values(uppy.getState().currentUploads ?? {}).flatMap(
            (upload: any) => upload?.fileIDs ?? []
          )
        );
        const retriedSuccessful =
          transloaditRef.current.length === 0
            ? Object.values(uppy.getState().files).filter(
                (file: any) =>
                  !completedIds.has(file.id) &&
                  !failedIds.has(file.id) &&
                  !activeUploadFileIds.has(file.id) &&
                  !deliveredFileIds.has(file.id) &&
                  !file.error &&
                  file.progress?.uploadComplete
              )
            : [];
        const successfulFiles = [...result.successful, ...retriedSuccessful];
        for (const file of successfulFiles) {
          deliveredFileIds.add(file.id);
        }

        // Remove only this batch's files. A later batch may already be queued
        // (and uploading) while this batch's media is still being saved; a
        // blanket `uppy.clear()` would delete it.
        removeSuccessfulFiles(successfulFiles.map((file) => file.id));

        callbacksRef.current.onEnd();
        // Rejecting every file in a selection leaves Uppy with an empty upload
        // run. It still emits `complete` with no files, which must not be
        // reported as a successful batch or read as a Transloadit assembly.
        if (!result.successful.length && !(result.failed?.length ?? 0)) {
          if (uppy.getFiles().length === 0) {
            setLockedRef.current(false);
            fileOrderIndex = 0;
          }
          return;
        }
        // Sort results by original add order to maintain file sequence
        const sortedSuccessful = successfulFiles.sort((a, b) => {
          const orderA = +((a.meta as any)?.addedOrder ?? 0);
          const orderB = +((b.meta as any)?.addedOrder ?? 0);
          return orderA - orderB;
        });

        if (transloaditRef.current.length > 0) {
          // The Transloadit plugin records one assembly per upload, but a
          // completion can arrive with an empty list (for example when no
          // assembly was created). There is nothing to save; treat it as a
          // failed save rather than dereferencing an absent assembly and
          // leaving the composer locked forever.
          // @ts-ignore
          const allRes = result.transloadit?.[0]?.results;
          if (!allRes) {
            // Nothing was saved, so there is no row to deliver or to announce
            // in Files. Tell the user the batch produced nothing instead of
            // leaving only Uppy's transient info message.
            toastRef.current.show(
              tRef.current('upload_failed', 'Upload failed'),
              'warning'
            );
            return;
          }
          const toSave = collectTransloaditSaves(
            allRes,
            folderIdRef.current || undefined
          );

          // Each result is saved on its own. A handled refusal (a 402 whose
          // "Move to billing" dialog the user chose, a 406 trial dialog, a 403
          // NO_WORKSPACE redirect) settles with the server's JSON error
          // envelope. Parsing that envelope and forwarding it would append a
          // media row without `id`/`path` to the composer — previews read
          // `path` and the post payload requires both, so the post is rejected
          // until the user removes it. Keep only rows that actually persisted
          // and name the refused files in a warning.
          const settledResults = await Promise.allSettled(
            toSave.map(async ({ name, path, originalName, order, folderId }) => {
              const response = await fetchRef.current('/files/save-media', {
                method: 'POST',
                body: JSON.stringify({
                  name,
                  originalName,
                  path,
                  // Without the folder the server files the row at the
                  // library root, so refreshing the open folder never shows
                  // the completed upload. A root upload omits the field so
                  // the server keeps its existing root behavior.
                  ...(folderId ? { folderId } : {}),
                }),
              });

              if (!response.ok) {
                return { name, order, file: null };
              }

              const file = await response.json();
              // A saved row always carries an id and a path. Anything else is
              // not safe for the composer to render or post.
              if (!file?.id || !file?.path) {
                return { name, order, file: null };
              }

              return { name, order, file };
            })
          );

          // Settle every save independently: a rejected request for one file
          // must not discard rows the server already persisted for the others.
          const saveResults = settledResults.map((result, index) =>
            result.status === 'fulfilled'
              ? result.value
              : { name: toSave[index].name, order: toSave[index].order, file: null }
          );

          const savedRows = saveResults
            .flatMap((result) =>
              result.file ? [{ file: result.file, order: result.order }] : []
            )
            .sort((a, b) => a.order - b.order)
            .map((row) => row.file);

          const refusedNames = saveResults
            .flatMap((result) => (result.file ? [] : [result.name]));

          if (disposedRef.current) return;

          // Warn before invoking host callbacks so a throwing callback cannot
          // suppress the only signal that part of the batch was not saved.
          if (refusedNames.length > 0) {
            const refused = refusedNames.join(', ');
            toastRef.current.show(
              toSave.length > 1
                ? tRef.current(
                    'upload_save_partial',
                    'Saved {{saved}} of {{total}} files. Could not save: {{files}}',
                    {
                      saved: savedRows.length,
                      total: toSave.length,
                      files: refused,
                      interpolation: { escapeValue: false },
                    }
                  )
                : tRef.current(
                    'upload_save_failed',
                    'Could not save the uploaded media "{{file}}".',
                    {
                      file: refused,
                      interpolation: { escapeValue: false },
                    }
                  ),
              'warning'
            );
          }

          // Never confirm an empty batch: the host treats the callbacks as proof
          // that at least one result reached Files.
          if (savedRows.length > 0) {
            for (const savedFile of savedRows) {
              callbacksRef.current.onFileUploadSuccess?.(savedFile);
            }
            await deliverSavedMedia(savedRows);
          }
          return;
        }

        if (disposedRef.current) return;
        await deliverSavedMedia(sortedSuccessful.map((p) => p.response.body));
      } finally {
        pendingSaves -= 1;
        fileOrderIndex = 0;
        // Releasing here (rather than before the request) keeps the lock on
        // until the completed batch's rows are attached. A second batch that
        // is queued or saving keeps it locked for its own completion.
        flushFailedFiles();
      }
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
      if (transloaditRef.current.length === 0) {
        callbacksRef.current.onFileUploadSuccess?.(response.body, file);
        // Uppy's single-file retryUpload does not emit `complete`.
        if (preserveFilesOnErrorRef.current && retryingFileIds.delete(file.id)) {
          removeSuccessfulFiles([file.id]);
        }
      }
    });
    uppyRef.current = uppy;
  }

  return uppyRef.current;
}
