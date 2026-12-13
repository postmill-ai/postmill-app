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

    // The composer lock belongs to this uploader, not to whatever is still
    // visible in Uppy. A completed batch can leave files behind for thumbnail
    // generation or retry, while a second batch can already be queued. Track
    // the transfers that still need to settle explicitly instead of inferring
    // idleness from `getFiles()`.
    const pendingFileIds = new Set<string>();
    // Files that have been handed to an upload run. A batch-level rejection can
    // abort a run before any of its files carry an `.error` flag, so keep track
    // of the ids that were part of a run and settle them when that run is gone.
    const uploadRunFileIds = new Set<string>();
    // A run that reaches `complete` is not aborted, even if its files stay
    // pending for thumbnail cleanup. Track those ids so a later unrelated error
    // does not settle them.
    const completedRunFileIds = new Set<string>();
    // A completion keeps this count raised while its `/files/save-media` calls
    // and host callbacks run, so an overlapping batch cannot unlock it.
    let pendingSettlements = 0;
    // `onEnd` is the host's "uploading finished" signal: the composer uses it to
    // clear its loading flag. It must follow the same idle boundary as the lock,
    // so a completion cannot end the host's loading state while a second batch
    // is still queued or saving.
    let awaitingEnd = false;

    const settleFiles = (fileIds: Iterable<string>) => {
      for (const fileId of fileIds) {
        pendingFileIds.delete(fileId);
        uploadRunFileIds.delete(fileId);
        completedRunFileIds.delete(fileId);
      }
    };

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

    const releaseLockIfIdle = () => {
      if (pendingSettlements > 0) return;

      // Files removed outside this hook (for example a host calling
      // `uppy.clear()`) do not always emit `file-removed`; drop ids that are no
      // longer in Uppy before deciding the uploader is idle.
      if (pendingFileIds.size > 0) {
        const files = uppy.getState().files;
        for (const fileId of pendingFileIds) {
          if (!files[fileId]) pendingFileIds.delete(fileId);
        }
      }
      if (pendingFileIds.size > 0) return;

      setLockedRef.current(false);
      if (awaitingEnd) {
        awaitingEnd = false;
        callbacksRef.current.onEnd();
      }
    };

    const removeSuccessfulFiles = (fileIds: string[]) => {
      const remove = () => {
        // Settle before/without relying on `file-removed`: the host may have
        // cleared these files already, and thumbnail cleanup must still end
        // the batch.
        settleFiles(fileIds);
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
      pendingFileIds.add(file.id);
      awaitingEnd = true;
      setLockedRef.current(true);
      uppy.setFileMeta(file.id, {
        addedOrder: fileOrderIndex++, // Track original order for sorting after upload
        // Uppy appends allowed meta fields to the FormData verbatim, so
        // `undefined` would be sent as the literal string "undefined".
        folderId: folderIdRef.current ?? '',
      });
    });
    // Remember which files each upload run owns, even if the run later aborts
    // before any `upload-start`/`upload-error` fires (for example a pre-upload
    // validation rejection).
    uppy.on('upload', (_uploadID, files) => {
      for (const file of files) {
        uploadRunFileIds.add(file.id);
        completedRunFileIds.delete(file.id);
      }
    });
    uppy.on('file-removed', (file) => {
      settleFiles([file.id]);
      releaseLockIfIdle();
    });
    uppy.on('error', () => {
      if (!preserveFilesOnErrorRef.current) {
        setTimeout(() => {
          fileOrderIndex = 0;
          // The file that failed no longer holds the composer lock. Settle just
          // those ids: a second batch that is still queued or uploading is not
          // part of this failure and must keep the lock and the host's loading
          // state raised until it settles itself.
          settleFiles(
            Object.values(uppy.getState().files)
              .filter((file) => file.error)
              .map((file) => file.id)
          );
          // A batch-level rejection (for example a mixed batch rejected during
          // pre-upload validation) has no per-file `.error` flags. Settle the
          // files that belonged to a run that is no longer live and never
          // completed, otherwise the aborted batch keeps its ids tracked
          // forever while `clear()` is refused for another in-flight batch.
          // Files added in the few milliseconds before auto-proceed registers
          // their run stay tracked.
          const liveUploadFileIds = new Set(
            Object.values(uppy.getState().currentUploads ?? {}).flatMap(
              (upload) => upload.fileIDs as string[]
            )
          );
          settleFiles(
            [...pendingFileIds].filter(
              (fileId) =>
                uploadRunFileIds.has(fileId) &&
                !completedRunFileIds.has(fileId) &&
                !liveUploadFileIds.has(fileId)
            )
          );
          try {
            uppy.clear();
          } catch {
            // Transloadit refuses `clear()` while an assembly upload is in
            // flight. Its files stay in Uppy, so the queued batch stays tracked
            // and `releaseLockIfIdle` reconciles only what is actually gone.
          } finally {
            releaseLockIfIdle();
          }
        }, 0);
      }
    });
    uppy.on('upload-start', () => {
      callbacksRef.current.onStart();
    });
    uppy.on('upload-retry', (file) => {
      if (!file) return;
      retryingFileIds.add(file.id);
      // The failed file stayed visible for retry and was already settled from
      // its original batch; the retry is a new transfer that holds the lock.
      pendingFileIds.add(file.id);
      awaitingEnd = true;
      setLockedRef.current(true);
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
      // Uppy's single-file retryUpload does not emit `complete`, so a failed
      // retry must settle itself. The file stays visible for another try.
      if (retryingFileIds.delete(file.id)) {
        settleFiles([file.id]);
        releaseLockIfIdle();
      }
    });
    uppy.on('complete', async (result) => {
      // This run reached completion, so its files are not an aborted batch even
      // if a later error arrives while they wait for thumbnail cleanup.
      for (const file of [...result.successful, ...(result.failed ?? [])]) {
        completedRunFileIds.add(file.id);
      }
      // Keep the lock raised for the whole settlement: removing successful
      // files, saving rows, and handing results to the host are all part of
      // this batch. A second completion raises the count again.
      pendingSettlements += 1;

      try {
        removeSuccessfulFiles([...result.successful].map((file) => file.id));
        // A failed file is left in place for hosts that preserve it for retry,
        // but its batch has settled and it no longer holds the composer lock.
        settleFiles((result.failed ?? []).map((file) => file.id));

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

          const loadAllMedia = (
            await Promise.all(
              toSave.map(async ({ name, path, originalName, order }) => ({
                file: await (
                  await fetchRef.current('/files/save-media', {
                    method: 'POST',
                    body: JSON.stringify({
                      name,
                      originalName,
                      path,
                    }),
                  })
                ).json(),
                order,
              }))
            )
          )
            .sort((a, b) => {
              return a.order - b.order;
            })
            .map((p) => p.file);

          for (const savedFile of loadAllMedia) {
            callbacksRef.current.onFileUploadSuccess?.(savedFile);
          }
          callbacksRef.current.onUploadSuccess(loadAllMedia);
          return;
        }

        callbacksRef.current.onUploadSuccess(sortedSuccessful.map((p) => p.response.body));
      } finally {
        pendingSettlements -= 1;
        fileOrderIndex = 0;
        // Release only after this batch's rows are handed to the host and no
        // queued batch, in-flight save, or held file remains.
        releaseLockIfIdle();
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
