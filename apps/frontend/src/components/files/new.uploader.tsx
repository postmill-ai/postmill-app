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
  /**
   * Human-readable destination for the batch (the full folder path, or
   * `null` for All Files). A finished batch that outlives its host uses this
   * to name where the rows landed; the host may be gone by the time it runs.
   */
  folderName?: string | null;
  /** Deep link that opens the upload's folder on the Files page. */
  folderHref?: string | null;
  /**
   * Whether the host surface is still visible. A picker stays mounted while
   * `open` is false, so unmount alone cannot tell the uploader that its
   * dialog is gone. Defaults to true.
   */
  active?: boolean;
  /**
   * Cancel an in-flight upload when the host unmounts. Composer uploads are
   * bound to a thread item and must not settle after it is gone (default);
   * Files/picker uploads stay alive so a late completion can record where the
   * saved rows landed.
   */
  cancelOnUnmount?: boolean;
  preserveFilesOnError?: boolean;
  validateBeforeAdd?: boolean;
}) {
  const {
    onUploadSuccess,
    onFileUploadSuccess,
    onFileUploadError,
    allowedFileTypes,
    folderId,
    folderName,
    folderHref,
    active = true,
    cancelOnUnmount = true,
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
  const folderNameRef = useRef(folderName);
  const folderHrefRef = useRef(folderHref);
  // The Uppy instance deliberately outlives this component so a batch keeps
  // saving after the Files page or picker closes. Once the host is gone its
  // callbacks must not be treated as a delivery target, and a completed batch
  // needs its own durable notice.
  const hostMountedRef = useRef(true);
  const activeRef = useRef(active);
  const cancelOnUnmountRef = useRef(cancelOnUnmount);
  // Destination snapshot per queued file: the folder is add-time metadata, so
  // it must not drift when the user navigates while the upload is in flight.
  const fileDestinationsRef = useRef(
    new Map<string, { id: string | null; name: string | null; href: string | null }>()
  );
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
  folderNameRef.current = folderName ?? null;
  folderHrefRef.current = folderHref ?? null;
  activeRef.current = active;
  cancelOnUnmountRef.current = cancelOnUnmount;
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
      if (cancelOnUnmountRef.current) {
        uppyRef.current?.cancelAll();
      }
      setLockedRef.current(false);
    };
  }, []);

  useEffect(() => {
    hostMountedRef.current = true;
    return () => {
      hostMountedRef.current = false;
    };
  }, []);

  const hostVisible = () =>
    !disposedRef.current && hostMountedRef.current && activeRef.current;

  const notifyFinishedAfterUnmount = (
    savedMedia: any[],
    completedFiles: UploadFile[],
    failedFiles: UploadFile[] = []
  ) => {
    const saved = savedMedia.filter(
      (file) => file && typeof file === 'object' && typeof file.id === 'string'
    );
    if (saved.length === 0) {
      return;
    }

    const folderIds = new Set<string | null>(
      saved.map((file) => (file.folderId as string | null | undefined) ?? null)
    );
    let folderLabel: string | null = null;
    let href = '/files';
    if (folderIds.size === 1) {
      const folderId = [...folderIds][0];
      if (folderId === null) {
        folderLabel = tRef.current('all_files', 'All Files');
      } else {
        const destination = completedFiles
          .map((file) => fileDestinationsRef.current.get(file.id))
          .find((entry) => entry?.id === folderId);
        folderLabel = destination?.name ?? null;
        href = destination?.href || `/files?folderId=${encodeURIComponent(folderId)}`;
      }
    }

    const baseMessage = folderLabel
      ? tRef.current(
          'upload_finished_after_page_closed_in_folder',
          'The upload finished after this page closed. Your files were saved to “{{folder}}”.',
          { folder: folderLabel }
        )
      : tRef.current(
          'upload_finished_after_page_closed',
          'The upload finished after this page closed. Your files were saved to Files.'
        );
    // A mixed batch must not read as a clean save: the failed file's transient
    // warning is replaced (or queued behind) this durable notice, so the notice
    // itself has to name what did not make it.
    const failedNames = failedFiles.map(
      (file) => file.name || tRef.current('unnamed_file', 'Unnamed file')
    );
    const failedSummary =
      failedNames.length > 0
        ? ` ${tRef.current(
            'upload_finished_after_page_closed_failed',
            'Unsaved files: {{count}} ({{fileNames}}).',
            {
              count: failedNames.length,
              // Keep the durable notice short; the count still reports the rest.
              fileNames: failedNames.slice(0, 3).join(', '),
            }
          )}`
        : '';
    const message = `${baseMessage}${failedSummary}`;
    toastRef.current.show(
      message,
      failedNames.length > 0 ? 'warning' : 'success',
      href,
      tRef.current('open_folder', 'Open folder'),
      true
    );
  };

  const deliverSavedMedia = (
    savedMedia: any[],
    completedFiles: UploadFile[],
    failedFiles: UploadFile[] = []
  ) => {
    const saved = savedMedia.filter(
      (file) => file && typeof file === 'object' && typeof file.id === 'string'
    );
    if (saved.length === 0) {
      return;
    }

    // A closed Files page or picker is no longer a delivery target: its
    // callbacks would update state nobody renders. The same is true for a
    // mounted Files page whose user moved to another folder while the batch
    // ran: the rows were saved to the add-time folder, which is no longer on
    // screen, so its refresh cannot show them. Record the destination in a
    // notice that survives either navigation instead.
    const currentFolderId = folderIdRef.current ?? null;
    const batchDestinationIds = new Set(
      completedFiles.map(
        (file) => fileDestinationsRef.current.get(file.id)?.id ?? null
      )
    );
    const savedInCurrentFolder = saved.every((file) => {
      // The save response normally carries the row's authoritative folderId.
      // If a caller's payload omits it, fall back to the add-time destination
      // snapshotted for the batch so a missing field cannot mask a move.
      const destinationFolderId =
        file.folderId !== undefined
          ? file.folderId ?? null
          : batchDestinationIds.size === 1
            ? [...batchDestinationIds][0]
            : currentFolderId;
      return destinationFolderId === currentFolderId;
    });
    if (!hostVisible() || !savedInCurrentFolder) {
      notifyFinishedAfterUnmount(saved, completedFiles, failedFiles);
      return;
    }

    try {
      callbacksRef.current.onUploadSuccess(saved);
    } catch {
      notifyFinishedAfterUnmount(saved, completedFiles, failedFiles);
    }
  };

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
      fileDestinationsRef.current.set(file.id, {
        id: folderIdRef.current ?? null,
        name: folderNameRef.current ?? null,
        href: folderHrefRef.current ?? null,
      });
      setLockedRef.current(true);
      uppy.setFileMeta(file.id, {
        addedOrder: fileOrderIndex++, // Track original order for sorting after upload
        // Uppy appends allowed meta fields to the FormData verbatim, so
        // `undefined` would be sent as the literal string "undefined".
        folderId: folderIdRef.current ?? '',
      });
    });
    uppy.on('error', () => {
      if (disposedRef.current) return;
      if (!preserveFilesOnErrorRef.current) {
        setTimeout(() => uppy.clear(), 0);
        setLockedRef.current(false);
        fileOrderIndex = 0;
      }
      if (hostVisible()) {
        callbacksRef.current.onEnd();
      }
    });
    uppy.on('upload-start', () => {
      if (disposedRef.current) return;
      if (hostVisible()) {
        callbacksRef.current.onStart();
      }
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
      if (hostVisible()) {
        callbacksRef.current.onFileUploadError?.(file, message);
      } else {
        // The host's only failure report may live in the surface that just
        // closed (the media picker's warning toast). A background failure must
        // still be visible, so surface it from the uploader itself.
        toastRef.current.show(message, 'warning');
      }
    });
    uppy.on('complete', async (result) => {
      const completedFiles = [...result.successful];
      // `failed` is this completion's failed files. A late mixed batch needs
      // them so its durable notice can report the unsaved rows instead of
      // claiming the whole batch was saved.
      const failedFiles = [...(result.failed || [])];
      removeSuccessfulFiles(completedFiles.map((file) => file.id));

      if (hostVisible()) {
        callbacksRef.current.onEnd();
      }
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
          setLockedRef.current(false);
          fileOrderIndex = 0;
          toastRef.current.show(
            tRef.current('upload_failed', 'Upload failed'),
            'warning'
          );
          return;
        }
        const toSave = uniqBy<{ name: string; originalName: string; path: string; order: number }>(
          // @ts-ignore
          Object.values(allRes).flatMap((p: any[]) => {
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

        setLockedRef.current(false);
        fileOrderIndex = 0;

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
          if (hostVisible()) {
            for (const savedFile of savedRows) {
              callbacksRef.current.onFileUploadSuccess?.(savedFile);
            }
          }
          deliverSavedMedia(savedRows, completedFiles, [
            ...failedFiles,
            ...refusedNames.map((name) => ({ name }) as UploadFile),
          ]);
        }
        return;
      }

      setLockedRef.current(false);
      fileOrderIndex = 0;
      deliverSavedMedia(
        sortedSuccessful.map((p) => p.response.body),
        completedFiles,
        failedFiles
      );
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
      if (transloaditRef.current.length === 0 && hostVisible()) {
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
