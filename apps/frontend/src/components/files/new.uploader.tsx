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

// Rejected save-media calls are reconciled against the Files library. The
// lookup can stall indefinitely (a slow connection, or a fetch wrapper that
// never settles), so it is bounded: a timed-out probe counts as an unknown
// result, which releases the uploader and shows the unconfirmed notice.
export const SAVE_MEDIA_LOOKUP_TIMEOUT_MS = 5000;

const LOOKUP_TIMED_OUT = Symbol('save-media-lookup-timeout');

const raceLookupTimeout = <T,>(
  promise: Promise<T>,
  timeoutMs: number
): Promise<T | typeof LOOKUP_TIMED_OUT> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof LOOKUP_TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(LOOKUP_TIMED_OUT), timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
};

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
      uppy.setFileMeta(file.id, {
        addedOrder: fileOrderIndex++, // Track original order for sorting after upload
        // Uppy appends allowed meta fields to the FormData verbatim, so
        // `undefined` would be sent as the literal string "undefined".
        folderId: folderIdRef.current ?? '',
      });
    });
    uppy.on('error', () => {
      if (!preserveFilesOnErrorRef.current) {
        setTimeout(() => uppy.clear(), 0);
        setLockedRef.current(false);
        fileOrderIndex = 0;
      }
      callbacksRef.current.onEnd();
    });
    uppy.on('upload-start', () => {
      callbacksRef.current.onStart();
    });
    uppy.on('upload-retry', (file) => {
      retryingFileIds.add(file.id);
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
      removeSuccessfulFiles([...result.successful].map((file) => file.id));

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

        // A rejected save call does not prove the row was not persisted. The
        // server commits the File row before writing the response, so a 2xx
        // body the client cannot parse (or a connection that drops after the
        // commit) still leaves the row in the Files library. Look it up by the
        // exact stored path before reporting the save as failed — otherwise the
        // file is already gone from Uppy and a re-add + retry duplicates it.
        const findSavedMedia = async (name: string, path: string) => {
          const lookup = (async () => {
            try {
              const response = await fetchRef.current(
                `/files/search?q=${encodeURIComponent(name)}`,
                // A background reconciliation must not trigger a billing dialog
                // or a second rate-limit toast while the batch is settling.
                { suppressPaymentDialog: true, suppressRateLimitToast: true }
              );
              if (response.ok === false) {
                return null;
              }
              const rows = await response.json();
              if (!Array.isArray(rows)) {
                return null;
              }
              return rows.find((row: any) => row?.path === path) ?? null;
            } catch {
              return null;
            }
          })();

          // A probe that never settles must not keep the completion handler
          // pending: the uploader would stay locked with no notice until a
          // reload. A timed-out probe is an unknown result, reported as
          // unconfirmed rather than as a definite failure.
          const result = await raceLookupTimeout(
            lookup,
            SAVE_MEDIA_LOOKUP_TIMEOUT_MS
          );
          return result === LOOKUP_TIMED_OUT ? null : result;
        };

        // `useFetch` resolves handled refusals (402/403/429) with the raw
        // Response instead of throwing. Treat a non-OK response as a failed
        // save rather than mapping its error envelope into the saved-file
        // list, and keep the rows that other calls did save.
        const settled = await Promise.allSettled(
          toSave.map(async ({ name, path, originalName, order }) => {
            try {
              const response = await fetchRef.current('/files/save-media', {
                method: 'POST',
                body: JSON.stringify({
                  name,
                  originalName,
                  path,
                }),
              });
              if (response.ok === false) {
                return {
                  status: 'refused' as const,
                  name,
                  message: await readErrorMessage(
                    response,
                    tRef.current('upload_failed', 'Upload failed')
                  ),
                  order,
                };
              }
              try {
                return {
                  status: 'saved' as const,
                  file: await response.json(),
                  order,
                };
              } catch {
                // 2xx: the row persisted, only the response body is unreadable.
                return { status: 'unreadable' as const, name, path, order };
              }
            } catch {
              // The request may have committed before the connection failed.
              return { status: 'unreadable' as const, name, path, order };
            }
          })
        );

        const outcomes = settled.map((result, index) =>
          result.status === 'fulfilled'
            ? result.value
            : { status: 'unreadable' as const, ...toSave[index] }
        );

        // Confirm unreadable results against the library so a persisted row is
        // surfaced to the host (and its file success callback) instead of being
        // announced as lost.
        const confirmed = await Promise.all(
          outcomes.map(async (outcome) => {
            if (outcome.status !== 'unreadable') {
              return outcome;
            }
            const file = await findSavedMedia(outcome.name, outcome.path);
            return file
              ? { status: 'saved' as const, file, order: outcome.order }
              : outcome;
          })
        );
        confirmed.sort((a, b) => a.order - b.order);

        const loadAllMedia = confirmed.flatMap((outcome) =>
          outcome.status === 'saved' ? [outcome.file] : []
        );
        // Only an outcome whose save could not be confirmed belongs in the
        // "check your library" list. A refused save is a definite failure and
        // must not be described as possibly already saved.
        const unconfirmedNames = confirmed.flatMap((outcome) =>
          outcome.status === 'unreadable' ? [outcome.name] : []
        );
        const refusedMessage = confirmed.find(
          (outcome) => outcome.status === 'refused'
        );

        setLockedRef.current(false);
        fileOrderIndex = 0;
        for (const savedFile of loadAllMedia) {
          callbacksRef.current.onFileUploadSuccess?.(savedFile);
        }
        if (loadAllMedia.length > 0) {
          callbacksRef.current.onUploadSuccess(loadAllMedia);
        }
        if (unconfirmedNames.length > 0) {
          // The row may still be in the library (the insert committed but the
          // response was lost). Point the user there instead of asserting the
          // save failed, so a retry does not duplicate the file.
          const unconfirmedFiles = unconfirmedNames.join(', ');
          const refusalText =
            refusedMessage?.status === 'refused'
              ? refusedMessage.message.trim()
              : '';
          const refusal =
            refusalText && !/[.!?]$/.test(refusalText)
              ? `${refusalText}.`
              : refusalText;
          // The toaster shows one notice at a time. A mixed batch must keep the
          // definite refusal and the unconfirmed files in that single notice so
          // neither is dropped.
          let notice: string;
          if (refusal) {
            notice = tRef.current(
              'upload_save_partial_refused',
              'Saved {{saved}} of {{total}} files. {{refusal}} Could not confirm: {{files}}. Check your Files library before uploading them again — they may already be there.',
              {
                saved: loadAllMedia.length,
                total: confirmed.length,
                refusal,
                files: unconfirmedFiles,
              }
            );
          } else if (confirmed.length > 1) {
            notice = tRef.current(
              'upload_save_partial',
              'Saved {{saved}} of {{total}} files. Could not confirm: {{files}}. Check your Files library before uploading them again — they may already be there.',
              {
                saved: loadAllMedia.length,
                total: confirmed.length,
                files: unconfirmedFiles,
              }
            );
          } else {
            notice = tRef.current(
              'upload_save_failed',
              'Could not confirm that {{file}} was saved. It may already be in your Files library; check there before uploading it again.',
              { file: unconfirmedFiles }
            );
          }
          toastRef.current.show(
            notice,
            'warning',
            '/files',
            tRef.current('files', 'Files')
          );
        } else if (refusedMessage?.status === 'refused') {
          toastRef.current.show(
            refusedMessage.message || tRef.current('upload_failed', 'Upload failed'),
            'warning'
          );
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
