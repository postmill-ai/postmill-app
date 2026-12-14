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
  // @ts-ignore
  onUploadSuccess: (result: UploadResult) => void;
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

    const uppy = new Uppy({
      autoProceed: true,
      restrictions: {
        maxFileSize: DEFAULT_LIMITS.maxBytes,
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

    // Files whose batch already completed are no longer active work. Uppy can
    // keep a successful file around until thumbnail generation finishes, and
    // failed files stay retryable, so the file map alone cannot tell whether a
    // batch is still running.
    const completedFileIds = new Set<string>();

    // Transloadit keeps the composer locked after `complete` while
    // `/files/save-media` runs. A second batch can be dropped in that window,
    // so reference-count the in-flight saves instead of having each batch
    // release the single boolean lock after its own save.
    let pendingSaves = 0;

    // Release only when this uploader has neither a save in flight nor a
    // queued/uploading file left. A later batch that is still uploading keeps
    // the composer locked even after an earlier batch's save has settled.
    // Errored files stay retryable and must not hold the lock forever.
    const releaseLockIfIdle = () => {
      if (pendingSaves > 0) return;
      if (
        uppy
          .getFiles()
          .some((file) => !file.error && !completedFileIds.has(file.id))
      ) {
        return;
      }
      setLockedRef.current(false);
    };

    const removeSuccessfulFiles = (fileIds: string[]) => {
      const remove = () => {
        for (const fileId of fileIds) uppy.removeFile(fileId);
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

    const notifyRefusedSaves = (
      total: number,
      savedCount: number,
      refusedNames: string[]
    ) => {
      if (refusedNames.length === 0) return;
      const refused = refusedNames.join(', ');
      toastRef.current.show(
        total > 1
          ? tRef.current(
              'upload_save_partial',
              'Saved {{saved}} of {{total}} files. Could not save: {{files}}',
              {
                saved: savedCount,
                total,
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
    };

    // Persist one Transloadit assembly's results. Both the normal batch path
    // (`complete`) and the single-file retry path (`transloadit:complete`) use
    // this so a retried upload lands in the library exactly like a batch one.
    const saveTransloaditResults = async (
      results: Record<string, any[]>
    ): Promise<{ savedRows: any[]; refusedNames: string[]; total: number }> => {
      const toSave = uniqBy<{ name: string; originalName: string; path: string; order: number }>(
        Object.values(results).flatMap((p: any[]) => {
          return p.flatMap((item) => ({
            name: item.url.split('/').pop(),
            originalName: item.name || '',
            path: item.url,
            // Transloadit documents `user_meta` as optional: a derived
            // result may omit it or send an empty object. Read it
            // defensively so one unannotated result cannot reject the whole
            // completion before the other rows are saved.
            order: +(item.user_meta?.addedOrder ?? 0),
          }));
        }),
        (item) => item.name
      );

      // Each result is saved on its own. A handled refusal (a 402 whose
      // "Move to billing" dialog the user chose, a 406 trial dialog, a 403
      // NO_WORKSPACE redirect) settles with the server's JSON error
      // envelope. Parsing that envelope and forwarding it would append a
      // media row without `id`/`path` to the composer — previews read
      // `path` and the post payload requires both, so the post is rejected
      // until the user removes it. Keep only rows that actually persisted
      // and name the refused files in a warning.
      const saveResults = await Promise.all(
        toSave.map(async ({ name, path, originalName, order }) => {
          const response = await fetchRef.current('/files/save-media', {
            method: 'POST',
            body: JSON.stringify({
              name,
              originalName,
              path,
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

      const savedRows = saveResults
        .flatMap((result) =>
          result.file ? [{ file: result.file, order: result.order }] : []
        )
        .sort((a, b) => a.order - b.order)
        .map((row) => row.file);

      const refusedNames = saveResults
        .flatMap((result) => (result.file ? [] : [result.name]));

      return { savedRows, refusedNames, total: toSave.length };
    };

    uppy.addPreProcessor((fileIDs) => {
      return new Promise<void>((resolve, reject) => {
        const files = uppy.getFiles();
        for (const file of files) {
          if (!fileIDs.includes(file.id)) continue;
          const message = uploadValidationError(
            file,
            allowedFileTypesRef.current,
            limitsRef.current,
            transloaditRef.current,
            tRef.current
          );
          if (!message) continue;

          const error = new Error(message);
          uppy.log(message, 'error');
          uppy.info(message, 'error', 5000);
          toastRef.current.show(message, 'warning');
          uppy.removeFile(file.id);
          return reject(error);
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
      completedFileIds.delete(file.id);
      uppy.setFileMeta(file.id, {
        addedOrder: fileOrderIndex++, // Track original order for sorting after upload
        // Uppy appends allowed meta fields to the FormData verbatim, so
        // `undefined` would be sent as the literal string "undefined".
        folderId: folderIdRef.current ?? '',
      });
    });
    uppy.on('file-removed', (file) => {
      completedFileIds.delete(file.id);
      retryingFileIds.delete(file.id);
    });
    uppy.on('error', () => {
      if (disposedRef.current) return;
      if (!preserveFilesOnErrorRef.current) {
        // Clearing drops the erroring batch; release only once the clear has
        // happened and no other batch is still uploading or saving.
        setTimeout(() => {
          uppy.clear();
          releaseLockIfIdle();
        }, 0);
        fileOrderIndex = 0;
      } else {
        releaseLockIfIdle();
      }
      callbacksRef.current.onEnd();
    });
    uppy.on('upload-start', () => {
      if (disposedRef.current) return;
      callbacksRef.current.onStart();
    });
    // A failed file stays in Uppy so its error row can be shown and retried.
    // Retrying starts real upload work again, so re-lock the composer even
    // though `releaseLockIfIdle` released it while only errored files remained.
    uppy.on('retry-all', () => {
      setLockedRef.current(true);
    });
    uppy.on('upload-retry', (file) => {
      setLockedRef.current(true);
      completedFileIds.delete(file.id);
      retryingFileIds.add(file.id);
    });
    // Uppy's single-file `retryUpload` emits `upload-retry` and `upload-success`
    // but never `complete`, so a retried file has no way back to the idle check
    // (and no other save path) on its own. The retried assembly's completion is
    // its settlement signal: only then has encoding finished, so only then are
    // its results ready to be persisted and the lock allowed to be released.
    uppy.on('transloadit:complete', (status) => {
      const retriedFileIds = uppy
        .getFiles()
        .filter(
          (file) =>
            retryingFileIds.has(file.id) &&
            (file as any).transloadit?.assembly === status?.assembly_id
        )
        .map((file) => file.id);
      if (retriedFileIds.length === 0) return;
      for (const fileId of retriedFileIds) {
        retryingFileIds.delete(fileId);
        completedFileIds.add(fileId);
      }

      // Persist and deliver the retried assembly before releasing the lock, so
      // the composer/media picker receives the same rows a normal batch does.
      pendingSaves += 1;
      return (async () => {
        try {
          const { savedRows, refusedNames, total } =
            await saveTransloaditResults(status?.results ?? {});
          if (disposedRef.current) return;
          notifyRefusedSaves(total, savedRows.length, refusedNames);
          if (savedRows.length > 0) {
            for (const savedFile of savedRows) {
              callbacksRef.current.onFileUploadSuccess?.(savedFile);
            }
            callbacksRef.current.onUploadSuccess(savedRows);
          }
        } finally {
          pendingSaves -= 1;
          removeSuccessfulFiles(retriedFileIds);
          releaseLockIfIdle();
        }
      })();
    });
    uppy.on('upload-error', async (file, error, response) => {
      if (!file) return;
      const fallback = tRef.current(
        'could_not_upload_file',
        'Could not upload {{fileName}}.',
        { fileName: file.name }
      );
      const message = await readXhrErrorMessage(error, response, fallback);
      if (!uppy.getState().files[file.id]) return;
      uppy.setFileState(file.id, { error: message });
      // This retry attempt failed to settle, so it must not be matched against a
      // later assembly (e.g. the same file retried with the whole batch).
      retryingFileIds.delete(file.id);
      // The failed file stays retryable; other batches may still be working.
      releaseLockIfIdle();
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
    });
    uppy.on('complete', async (result) => {
      // The owning editor can be gone by the time a slow upload finishes
      // (deleted item, channel switch, composer close). Never deliver media to
      // a store entry that no longer represents this upload.
      if (disposedRef.current) return;
      // This batch is done uploading; successful files may linger only until
      // thumbnails finish, so they no longer hold the composer lock.
      for (const file of result.successful) completedFileIds.add(file.id);
      removeSuccessfulFiles(result.successful.map((file) => file.id));

      callbacksRef.current.onEnd();
      // Sort results by original add order to maintain file sequence
      const sortedSuccessful = [...result.successful].sort((a, b) => {
        const orderA = +((a.meta as any)?.addedOrder ?? 0);
        const orderB = +((b.meta as any)?.addedOrder ?? 0);
        return orderA - orderB;
      });

      if (transloaditRef.current.length > 0) {
        // The Transloadit plugin records one assembly per upload, but a
        // completion can arrive with an empty list (for example when no
        // assembly was created). There is nothing to save; release the lock
        // instead of dereferencing an absent assembly and leaving the composer
        // locked forever.
        // @ts-ignore
        const allRes = result.transloadit?.[0]?.results;
        if (!allRes) {
          if (disposedRef.current) return;
          fileOrderIndex = 0;
          toastRef.current.show(
            tRef.current('upload_failed', 'Upload failed'),
            'warning'
          );
          releaseLockIfIdle();
          return;
        }

        pendingSaves += 1;
        try {
          const { savedRows, refusedNames, total } =
            await saveTransloaditResults(allRes);
          if (disposedRef.current) return;
          fileOrderIndex = 0;

          // Warn before invoking host callbacks so a throwing callback cannot
          // suppress the only signal that part of the batch was not saved.
          notifyRefusedSaves(total, savedRows.length, refusedNames);

          // Never confirm an empty batch: the host treats the callbacks as proof
          // that at least one result reached Files.
          if (savedRows.length > 0) {
            for (const savedFile of savedRows) {
              callbacksRef.current.onFileUploadSuccess?.(savedFile);
            }
            callbacksRef.current.onUploadSuccess(savedRows);
          }
        } finally {
          pendingSaves -= 1;
          releaseLockIfIdle();
        }
        return;
      }

      if (disposedRef.current) return;
      fileOrderIndex = 0;
      callbacksRef.current.onUploadSuccess(sortedSuccessful.map((p) => p.response.body));
      releaseLockIfIdle();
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
        // Uppy's single-file retryUpload does not emit `complete`, so this is
        // the only place the retried file can settle and release its lock.
        if (retryingFileIds.delete(file.id)) {
          completedFileIds.add(file.id);
          if (preserveFilesOnErrorRef.current) removeSuccessfulFiles([file.id]);
          releaseLockIfIdle();
        }
      }
    });
    uppyRef.current = uppy;
  }

  return uppyRef.current;
}
