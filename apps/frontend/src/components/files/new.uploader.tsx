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
import { createLockOwner } from '@postmill-ai/frontend/components/composer/lock-owner';
import { collectTransloaditSaves } from './transloadit-results';
import {
  reportSaveMediaFailures,
  reportSavedMedia as reportPartialSavedMedia,
} from './save-media-batch';
import type { UploadedFile } from './upload.types';
import {
  checkUploadLimit,
  UPLOAD_ALLOWED_MIME_TYPES,
  uploadMaxBytesFor,
} from '@postmill-ai/helpers/upload-limits.client';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import {
  NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS,
  beginNoWorkspaceBatch,
  beginNoWorkspaceSaveBatch,
  clearNoWorkspacePendingMedia,
  consumeNoWorkspaceRedirectPending,
  endNoWorkspaceBatch,
  endNoWorkspaceSaveBatch,
  isNoWorkspaceRedirectPending,
  isNoWorkspaceSaveBatchActive,
  markNoWorkspaceRedirectPending,
  navigateToNoWorkspace,
  renewNoWorkspaceSaveBatchDeferral,
  stashNoWorkspacePendingMedia,
  stashNoWorkspaceSavedMedia,
} from '@postmill-ai/frontend/components/layout/no.workspace';
import type { DeferredNoWorkspaceRedirectInit, NoWorkspaceSaveBatch } from '@postmill-ai/frontend/components/layout/no.workspace';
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

// One durable identity per save attempt. The server persists it with the File
// row (unique per organization), returns the existing row on retries, and
// exposes it for reconciliation when the response was lost or unreadable.
const createSaveAttemptKey = (): string =>
  typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : `save-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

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
        // uppy.info/uppy.log render this as plain text, so i18next escaping
        // would surface entities (application&#x2F;pdf) instead of the MIME.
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

type SavedMediaRow = {
  id?: string;
  name?: string;
  folderId?: string | null;
};

/**
 * Rows the server accepted but filed at the library root even though the upload
 * targeted a folder — the folder was deleted or no longer belonged to the org
 * when the save ran. Those rows are valid and belong in the batch, but the user
 * must be told where they actually landed.
 */
function rootFallbackNames(
  rows: { file: SavedMediaRow | null | undefined; requestedFolderId?: string | null }[]
): string[] {
  return rows
    .filter(
      ({ file, requestedFolderId }) =>
        Boolean(requestedFolderId) && Boolean(file?.id) && !file?.folderId
    )
    .map(({ file }) => file?.name || 'file');
}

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

export type UploadFailure = { name: string; message: string };

export type { UploadedFile } from './upload.types';

export function useUppyUploader(props: {
  /** Saved file rows for the completed batch (local upload or Transloadit). */
  onUploadSuccess: (files: UploadedFile[]) => void | Promise<void>;
  /**
   * Rows that were already persisted to Files when a save settled after this
   * host unmounted, closed, or moved to another folder. The uploader still
   * shows its own sticky Files notice; this lets the host record a durable
   * in-app notification (and any host-owned receipt) for the same rows.
   */
  onLateSavedMedia?: (files: UploadedFile[]) => void;
  /**
   * Transloadit completion with the saved rows and the files the server
   * refused. When set, the host owns failure messaging so it can combine the
   * destination and the refused files in one notice instead of racing toasts.
   */
  onUploadFinished?: (savedFiles: UploadedFile[], failures: UploadFailure[]) => void;
  onFileUploadSuccess?: (savedFile: any, file?: UploadFile) => void | Promise<void>;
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
  /**
   * When a batch completes with both saved and failed files, keep a persistent
   * notice that names Files. Opt in where the surface cannot show the failed
   * file again (e.g. the composer's upload overlay is hidden afterwards).
   */
  notifySavedFilesOnPartialFailure?: boolean;
  /**
   * Drop files that failed in a completed batch. Opt in for surfaces that do
   * not offer a retry control (the composer hides its upload overlay), because
   * Uppy retries every errored file on the next `upload()` call: the composer
   * would silently re-upload a file the user can no longer see, and the retry's
   * saved row would never reach `onUploadSuccess`.
   */
  removeFailedFilesOnComplete?: boolean;
  /**
   * Copy used for the sticky Files notice when a batch finishes after its
   * host unmounted. Hosts that do not provide one get host-neutral wording.
   */
  lateSaveNotice?: { key: string; fallback: string };
  /**
   * Whether the host's completion callbacks (onUploadSuccess or
   * onLateSavedMedia) persist the durable /notifications/upload-complete
   * notice for the saved rows. Hosts that pass onUploadFinished are already
   * treated as owning completion reporting. In both cases a partial
   * Transloadit batch skips its own /notifications/media-saved notice so the
   * same rows do not produce two durable notifications.
   */
  hostReportsUploadComplete?: boolean;
}) {
  const {
    onUploadSuccess,
    onLateSavedMedia,
    onUploadFinished,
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
    notifySavedFilesOnPartialFailure = false,
    removeFailedFilesOnComplete = false,
    lateSaveNotice,
    hostReportsUploadComplete = false,
  } = props;
  useUppyDashboardA11y();
  const acquireLock = useLaunchStore((state) => state.acquireLock);
  const releaseLock = useLaunchStore((state) => state.releaseLock);
  // Every mounted uploader owns its own slice of the composer lock. A
  // completion, failure, or unmount in one host therefore releases only that
  // host's slice, never the lock another live uploader still holds while its
  // media lands. The owner is generated per mount (not from useId, which is
  // tied to the tree position a replacement mount could reuse).
  const lockOwner = useRef(createLockOwner('uploader')).current;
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
  const activeRef = useRef(active);
  const cancelOnUnmountRef = useRef(cancelOnUnmount);
  // Destination snapshot per queued file: the folder is add-time metadata, so
  // it must not drift when the user navigates while the upload is in flight.
  // Keep the add order on each retained file too, so a failed file retried
  // after a folder switch can restore its own add-time destination.
  const fileDestinationsRef = useRef(
    new Map<
      string,
      {
        id: string | null;
        name: string | null;
        href: string | null;
        addedOrder?: number;
      }
    >()
  );
  // Destination folder for the batch currently uploading. Snapshotted when the
  // upload starts so navigating to another folder mid-upload cannot move the
  // finished results out from under the view that hosts them.
  const batchFolderIdRef = useRef<string>(folderId ?? '');
  // Folder each file was added from, keyed by its add order. Transloadit keeps
  // the add order on every result but can drop the folder metadata from derived
  // outputs, so this is the durable add-time source for those results.
  const addOrderFolderRef = useRef(new Map<number, string | undefined>());
  const callbacksRef = useRef({
    onUploadSuccess,
    onLateSavedMedia,
    onUploadFinished,
    onFileUploadSuccess,
    onFileUploadError,
    onStart,
    onEnd,
  });
  const preserveFilesOnErrorRef = useRef(preserveFilesOnError);
  const validateBeforeAddRef = useRef(validateBeforeAdd);
  const notifySavedFilesOnPartialFailureRef = useRef(
    notifySavedFilesOnPartialFailure
  );
  const removeFailedFilesOnCompleteRef = useRef(removeFailedFilesOnComplete);
  const hostReportsUploadCompleteRef = useRef(hostReportsUploadComplete);
  const backendUrlRef = useRef(backendUrl);
  const disableImageCompressionRef = useRef(disableImageCompression);
  const transloaditRef = useRef(transloadit);
  const fetchRef = useRef(fetch);
  const toastRef = useRef(toast);
  const acquireLockRef = useRef(acquireLock);
  const releaseLockRef = useRef(releaseLock);
  const tRef = useRef(t);
  const lateSaveNoticeRef = useRef(lateSaveNotice);
  // A batch can still be uploading/saving when its host (the composer editor)
  // unmounts. The Uppy instance deliberately outlives the component so the
  // already-uploaded artifacts can still be persisted, but a callback owned by
  // the unmounted host is no longer a valid delivery target.
  const hostMountedRef = useRef(true);
  const hostVisible = () =>
    !disposedRef.current && hostMountedRef.current && activeRef.current;
  // A mounted host only owns rows that were added in the folder it is still
  // showing. Judge by add-time destination snapshots (not each saved row's
  // server folderId, which can change on a folder fallback), and keep the host
  // targetable when no snapshot was recorded.
  const batchSavedOutsideCurrentFolder = (completedFiles: UploadFile[]) => {
    const currentFolderId = folderIdRef.current ?? null;
    const destinationIds = completedFiles
      .map((file) => fileDestinationsRef.current.get(file.id)?.id)
      .filter((id): id is string | null => id !== undefined);
    return (
      destinationIds.length > 0 &&
      destinationIds.some(
        (destinationId) => (destinationId ?? null) !== currentFolderId
      )
    );
  };

  allowedFileTypesRef.current = allowedFileTypes;
  folderIdRef.current = folderId;
  folderNameRef.current = folderName ?? null;
  folderHrefRef.current = folderHref ?? null;
  activeRef.current = active;
  cancelOnUnmountRef.current = cancelOnUnmount;
  callbacksRef.current = {
    onUploadSuccess,
    onLateSavedMedia,
    onUploadFinished,
    onFileUploadSuccess,
    onFileUploadError,
    onStart,
    onEnd,
  };
  preserveFilesOnErrorRef.current = preserveFilesOnError;
  validateBeforeAddRef.current = validateBeforeAdd;
  notifySavedFilesOnPartialFailureRef.current =
    notifySavedFilesOnPartialFailure;
  removeFailedFilesOnCompleteRef.current = removeFailedFilesOnComplete;
  hostReportsUploadCompleteRef.current = hostReportsUploadComplete;
  backendUrlRef.current = backendUrl;
  disableImageCompressionRef.current = disableImageCompression;
  transloaditRef.current = transloadit;
  fetchRef.current = fetch;
  toastRef.current = toast;
  acquireLockRef.current = acquireLock;
  releaseLockRef.current = releaseLock;
  tRef.current = t;
  lateSaveNoticeRef.current = lateSaveNotice;

  const uppyRef = useRef<Uppy | null>(null);
  // Set by the current Uppy instance so an unmount or a late settlement can
  // tear down a detached uploader once it has no queued or saving work left.
  const teardownDetachedRef = useRef<(() => void) | null>(null);
  // Set while the owning component is unmounted (thread item deleted, channel
  // switched, composer closed). Cancels any in-flight upload and makes late
  // Uppy callbacks no-ops instead of appending media somewhere else.
  const disposedRef = useRef(false);

  // Local (non-Transloadit) uploads post straight to /files/upload-server with
  // XHRUpload, so they never pass through `useFetch`/`afterRequest`. Track the
  // batch here so a NO_WORKSPACE — from the upload itself or from a poll racing
  // it — is reported instead of unloading the tab with the stored files
  // unaccounted for.
  const localBatchActiveRef = useRef(false);
  const localBatchFinishedRef = useRef(false);
  const localBatchRef = useRef<NoWorkspaceSaveBatch | null>(null);
  const localLostWorkspaceRef = useRef(false);
  const localPersistedRef = useRef<{ body: any; order: number }[]>([]);
  const localReportedRef = useRef(new Set<any>());

  useEffect(() => {
    // Reset on setup so React StrictMode's mount/cleanup/remount cycle does not
    // leave the instance permanently disposed.
    disposedRef.current = false;
    hostMountedRef.current = true;
    return () => {
      hostMountedRef.current = false;
      const uppy = uppyRef.current;
      // Unmounting must release this uploader's own lock slice even if its
      // queued batches are still in flight; otherwise a closed composer would
      // pin the shared lock forever. Settling later is harmless: releaseLock
      // ignores an owner that no longer holds the lock.
      releaseLockRef.current(lockOwner);
      if (!cancelOnUnmountRef.current) {
        // Files/picker uploads stay alive after their host closes so already
        // queued files can finish saving and record their destination notice.
        // An idle instance has nothing left to finish, so release it now.
        teardownDetachedRef.current?.();
        return;
      }
      disposedRef.current = true;
      // A local upload request is still the only proof the server persisted
      // its File row. When the host handles late saves, let that request settle
      // instead of aborting it with cancelAll; the completion forwards the
      // persisted rows to onLateSavedMedia while host callbacks stay
      // suppressed. Other hosts (and in-flight Transloadit assemblies) keep
      // the cancel-on-unmount behavior.
      if (
        transloaditRef.current.length === 0 &&
        callbacksRef.current.onLateSavedMedia
      ) {
        return;
      }
      uppy?.cancelAll();
      if (!uppy) {
        return;
      }
      // Cancelling clears the queued files, so the instance is idle now: tear
      // it down instead of leaking Uppy and its listeners after unmount.
      try {
        uppy.destroy();
      } catch {
        // A plugin may already have torn the instance down; nothing to do.
      }
      if (uppyRef.current === uppy) {
        uppyRef.current = null;
      }
    };
  }, [lockOwner]);

  // Fetch the shared server limits once on mount and update the live Uppy
  // restriction so the client pre-check can never drift from the server pipe.
  useEffect(() => {
    fetch('/files/limits')
      // `useFetch` resolves handled refusals with the raw Response. Parsing an
      // error envelope as the limit table would poison limitsRef and make the
      // next file check dereference missing categories, so keep the defaults.
      .then((res) => (res.ok === false ? null : res.json()))
      .then((data: UploadLimits | null) => {
        if (!data) return;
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
    // An assembly may be observed by both its `transloadit:complete` event
    // (retried file) and the upload's `complete` event (the batch it belongs
    // to). Persist and announce each assembly from exactly one path.
    const persistedAssemblyIds = new Set<string>();
    // Successful files can stay in Uppy while thumbnail generation finishes.
    // Remember what has already been handed to the host so a later batch's
    // completion cannot deliver the same saved media twice.
    const deliveredFileIds = new Set<string>();

    const notifyHostDeliveryFailed = (savedMedia: any[]) => {
      const names = savedMedia
        .map((file) => file?.originalName || file?.name)
        .filter(
          (name): name is string =>
            typeof name === 'string' && name.trim().length > 0
        );
      const shown = names.slice(0, 3);
      const remaining = names.length - shown.length;
      const namedFiles = shown.length
        ? `${shown.join(', ')}${remaining > 0 ? ` (+${remaining})` : ''}`
        : tRef.current('uploaded_n_files', 'Uploaded {{count}} file', {
            count: savedMedia.length,
          });
      toastRef.current.show(
        `${tRef.current('saved_to_files', 'Saved to Files')}: ${namedFiles}`,
        'warning',
        '/files',
        tRef.current('open_in_files', 'Open in Files')
      );
    };

    const deliverFileToHost = (savedFile: any, file?: UploadFile) => {
      try {
        const pending =
          file !== undefined
            ? callbacksRef.current.onFileUploadSuccess?.(savedFile, file)
            : callbacksRef.current.onFileUploadSuccess?.(savedFile);
        if (pending && typeof pending.then === 'function') {
          Promise.resolve(pending).catch(() => {
            if (savedFile) notifyHostDeliveryFailed([savedFile]);
          });
        }
      } catch {
        if (savedFile) notifyHostDeliveryFailed([savedFile]);
      }
    };

    const deliverBatchToHost = (savedMedia: any[]) => {
      try {
        const pending = callbacksRef.current.onUploadSuccess(savedMedia);
        if (pending && typeof pending.then === 'function') {
          Promise.resolve(pending).catch(() => {
            if (savedMedia.length > 0) notifyHostDeliveryFailed(savedMedia);
          });
        }
      } catch {
        if (savedMedia.length > 0) notifyHostDeliveryFailed(savedMedia);
      }
    };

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
    // Async `upload-error` handlers are still reading the server message while
    // `complete` can already settle the batch. A detached instance must stay
    // alive until those reports finish so the failure notice is not dropped.
    let pendingErrorReports = 0;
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

    // Release the caller's loading state when a selection has nothing left to
    // upload, so it is not left spinning until an empty run finishes.
    const releaseIdle = () => {
      if (hostVisible()) {
        callbacksRef.current.onEnd();
      }
      resetAddOrderStateIfNoFiles();
      releaseLockIfIdle();
    };

    const showRootFallbackNotice = (names: string[]) => {
      if (!names.length) {
        return;
      }
      const visibleNames = names.slice(0, 3).join(', ');
      const files =
        names.length > 3
          ? `${visibleNames} +${names.length - 3}`
          : visibleNames;
      toastRef.current.show(
        tRef.current(
          'upload_folder_fallback',
          'The selected folder is no longer available, so these files were saved to All Files: {{files}}',
          { files }
        ),
        'warning',
        '/files',
        tRef.current('all_files', 'All Files')
      );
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

    // Reset add-order bookkeeping only once no Uppy files remain. Preserved
    // failed files are still keyed by their add order and must keep both their
    // destination mapping and unique order until they are retried or removed.
    const resetAddOrderStateIfNoFiles = () => {
      if (uppy.getFiles().length > 0) return;
      fileOrderIndex = 0;
      addOrderFolderRef.current.clear();
    };

    // A retained failed file keeps its add-time destination on its own file
    // metadata as well as in the shared map. Restore the map entry before a
    // retry if anything cleared it, so switching folders cannot redirect it.
    const rememberRetainedFileDestinations = (files: UploadFile[]) => {
      for (const file of files) {
        const destination = fileDestinationsRef.current.get(file.id);
        const meta = (file.meta ?? {}) as Record<string, unknown>;
        const metaOrder = meta.addedOrder;
        const order =
          destination?.addedOrder ??
          (metaOrder !== undefined && metaOrder !== null && metaOrder !== ''
            ? +metaOrder
            : undefined);
        if (order === undefined || !Number.isFinite(order)) continue;
        if (addOrderFolderRef.current.has(order)) continue;
        const metaFolder = meta.folderId;
        const folderId = destination
          ? destination.id ?? undefined
          : typeof metaFolder === 'string'
            ? metaFolder || undefined
            : folderIdRef.current || undefined;
        addOrderFolderRef.current.set(order, folderId);
      }
    };

    // autoProceed can run several uploads at once (one per add). The batch
    // stays deferred until the last of them settles, so an earlier completion
    // cannot end the deferral while another file is still uploading.
    const hasActiveUploads = () => {
      const state = uppy.getState() as any;
      return Object.keys(state?.currentUploads ?? {}).length > 0;
    };

    // Files/picker uploaders outlive their host only so queued batches can
    // settle. Once the host is gone and nothing is uploading or saving, destroy
    // the detached Uppy instance (and its plugin listeners) instead of leaving
    // it alive for the rest of the tab session.
    let detachedTornDown = false;
    const teardownDetachedIfIdle = () => {
      if (detachedTornDown || hostMountedRef.current) return;
      if (uppyRef.current !== uppy) return;
      if (pendingSettlements > 0) return;
      if (pendingErrorReports > 0) return;
      if (pendingFileIds.size > 0) {
        const files = uppy.getState().files;
        for (const fileId of pendingFileIds) {
          if (!files[fileId]) pendingFileIds.delete(fileId);
        }
      }
      if (pendingFileIds.size > 0) return;
      if (hasActiveUploads()) return;
      detachedTornDown = true;
      try {
        uppy.destroy();
      } catch {
        // A plugin may already have torn the instance down; nothing to do.
      }
      if (uppyRef.current === uppy) {
        uppyRef.current = null;
      }
    };
    teardownDetachedRef.current = teardownDetachedIfIdle;

    const releaseLockIfIdle = () => {
      // Unmount already cleared this uploader's lock. A late completion or
      // save resolving afterwards must not clear a newer uploader's lock.
      if (disposedRef.current) {
        if (!hostMountedRef.current) {
          teardownDetachedIfIdle();
        }
        return;
      }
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

      resetAddOrderStateIfNoFiles();
      releaseLockRef.current(lockOwner);
      if (awaitingEnd) {
        awaitingEnd = false;
        callbacksRef.current.onEnd();
      }
      if (!hostMountedRef.current) {
        teardownDetachedIfIdle();
      }
    };

    // Local uploads bypass the fetch wrapper, so the uploader owns both the
    // deferral and the redirect for their NO_WORKSPACE responses.
    const isLocalUpload = () => transloaditRef.current.length === 0;

    // autoProceed schedules a run for newly added files before that run has a
    // `currentUploads` entry (the timer has not fired, or `upload()` is still
    // in pre-upload validation). A tracked file that has not started uploading
    // yet and is not errored still belongs to the local batch, so an error or
    // completion in an overlapping run must not release the deferral while it
    // waits. Files a previous run failed keep their `.error` flag and are not
    // mistaken for a queued run.
    const hasQueuedLocalUploads = () => {
      if (!isLocalUpload()) {
        return false;
      }
      const state = uppy.getState() as any;
      const inFlight = new Set(
        Object.values(state?.currentUploads ?? {}).flatMap((upload: any) =>
          Array.isArray(upload?.fileIDs) ? upload.fileIDs : []
        )
      );
      return Object.values(state?.files ?? {}).some(
        (file: any) =>
          file &&
          !file.error &&
          !inFlight.has(file.id) &&
          file.progress?.uploadStarted == null &&
          pendingFileIds.has(file.id)
      );
    };

    // A single-file retry runs in its own currentUploads entry. Its terminal
    // upload-success/upload-error can arrive while that entry is still present
    // (Uppy removes it after the plugin step returns), so ignore only that
    // one-file run when deciding whether any sibling upload is still active.
    const hasUnsettledLocalUploads = (settlingRetryFileId?: string) => {
      if (settlingRetryFileId) {
        const state = uppy.getState() as any;
        const hasOtherActiveUploads = Object.values(
          state?.currentUploads ?? {}
        ).some(
          (upload: any) =>
            !Array.isArray(upload?.fileIDs) ||
            upload.fileIDs.length !== 1 ||
            upload.fileIDs[0] !== settlingRetryFileId
        );
        return hasOtherActiveUploads || hasQueuedLocalUploads();
      }
      return hasActiveUploads() || hasQueuedLocalUploads();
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
      resetAddOrderStateIfNoFiles();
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

    // A single-file retry emits no `complete`; once its own one-file run is
    // ignored and no other local upload remains, settle the shared batch. A
    // revoked workspace (or a redirect deferred by another request) still owns
    // the lost-workspace handoff and navigation.
    const settleSingleFileRetry = (fileId: string) => {
      if (hasUnsettledLocalUploads(fileId)) {
        return;
      }
      if (localLostWorkspaceRef.current || isNoWorkspaceRedirectPending()) {
        routeLostLocalBatch();
      } else {
        releaseLocalBatch();
      }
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

    const activeUploadFileIds = () => {
      const currentUploads = uppy.getState().currentUploads ?? {};
      return new Set(
        Object.values(currentUploads).flatMap((upload: any) =>
          Array.isArray(upload?.fileIDs) ? upload.fileIDs : []
        )
      );
    };

    const isInActiveTransloaditUpload = (fileId: string) => {
      if (transloaditRef.current.length === 0) return false;
      return activeUploadFileIds().has(fileId);
    };

    const flushFailedFiles = () => {
      // A lost workspace batch must keep its files (and deferral) until
      // `complete` can report every row that persisted.
      if (isLocalUpload() && localLostWorkspaceRef.current) return;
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
      resetAddOrderStateIfNoFiles();
      releaseLockIfIdle();
    };

    const deferFailedFile = (fileId: string) => {
      pendingFailedFiles.add(fileId);
      // Wait for the synchronous error/upload-error burst to settle before
      // deciding whether the failed file can be removed.
      queueMicrotask(flushFailedFiles);
    };

    // A run can fail before any uploader runs: Transloadit assembly creation,
    // for example, emits `upload-error` and then throws, so Uppy emits `error`
    // and removes the run without ever emitting `complete`. Surfaces that opt
    // into removeFailedFilesOnComplete cannot rely on the `complete` cleanup
    // for those files; drop errored files once no active upload owns them.
    // `flushFailedFiles` still waits for the async upload-error listener to
    // report the message before removing the file.
    const deferFailedFilesFromAbortedRuns = () => {
      if (!removeFailedFilesOnCompleteRef.current) return;
      const activeFileIds = activeUploadFileIds();
      const stateFiles = Object.values(uppy.getState().files ?? {});
      let added = false;
      for (const stateFile of stateFiles as any[]) {
        if (!stateFile?.error || activeFileIds.has(stateFile.id)) continue;
        pendingFailedFiles.add(stateFile.id);
        added = true;
      }
      if (added) queueMicrotask(flushFailedFiles);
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

    // Persist the Transloadit results for a finished assembly. Used by the
    // batch `complete` path and by a successful per-file retry, which Uppy runs
    // without emitting `complete`.
    const saveTransloaditMedia = async (results: Record<string, any[]>) => {
      // Prefer the per-result user_meta folder; derived results can drop it,
      // so fall back to the folder recorded for that result's add order, then
      // to the batch/current folder for results that predate this uploader instance.
      const toSave = collectTransloaditSaves(
        results,
        batchFolderIdRef.current || undefined,
        addOrderFolderRef.current
      ).map((item) => ({
        ...item,
        saveAttemptKey: createSaveAttemptKey(),
      }));

      // Each result is saved on its own. A handled refusal (a 402 whose
      // "Move to billing" dialog the user chose, a 406 trial dialog, a 403
      // NO_WORKSPACE redirect) settles with the server's JSON error
      // envelope. Parsing that envelope and forwarding it would append a
      // media row without `id`/`path` to the composer — previews read
      // `path` and the post payload requires both, so the post is rejected
      // until the user removes it. Keep only rows that actually persisted
      // and name the refused files in a warning.
      //
      // A 2xx response whose body cannot be read (or a dropped connection)
      // does not prove the row was not persisted: the server commits the
      // File row before writing the response. Reconcile those results by
      // their durable save-attempt identity before reporting them as failed
      // so a retry does not duplicate a file that is already there. The
      // identity match also recovers a row whose committed path changed
      // during a cross-provider copy or path canonicalization.
      const findSavedMedia = async (saveAttemptKey: string) => {
        const lookup = (async () => {
          try {
            const response = await fetchRef.current(
              `/files/save-attempt/${encodeURIComponent(saveAttemptKey)}`,
              // A background reconciliation must not trigger a billing dialog
              // or a second rate-limit toast while the batch is settling.
              { suppressPaymentDialog: true, suppressRateLimitToast: true }
            );
            if (response.ok === false) {
              return null;
            }
            const body = await response.json();
            const file = body?.file ?? null;
            return file?.id && file?.path ? file : null;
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

      // `/files/save-media` persists one row per call. A batch that loses
      // workspace membership mid-flight can have already written rows when a
      // later call answers 403 NO_WORKSPACE. Count rows as each call lands and
      // register that counter as the batch's notice flusher. If another save
      // in this batch never settles, the batch overruns its deferral bound and
      // the layout redirects; the flusher reports the rows that already
      // persisted even though the settle-time stash below never runs.
      let savedCount = 0;
      let reportedCount = 0;
      const savedNames: string[] = [];
      let reportedNameCount = 0;
      let settledCount = 0;
      let reportedPending = 0;
      const reportSavedMedia = () => {
        const delta = savedCount - reportedCount;
        if (delta <= 0) {
          return;
        }
        stashNoWorkspaceSavedMedia({
          count: delta,
          names: savedNames.slice(reportedNameCount),
        });
        reportedCount = savedCount;
        reportedNameCount = savedNames.length;
      };
      const reportBatchNotice = () => {
        reportSavedMedia();
        const pending = toSave.length - settledCount;
        if (pending > 0) {
          stashNoWorkspacePendingMedia(pending);
          reportedPending = pending;
        }
      };

      const batch = beginNoWorkspaceBatch(
        NO_WORKSPACE_BATCH_MAX_DEFERRAL_MS,
        reportBatchNotice
      );
      try {
      const settled = await Promise.allSettled(
        toSave.map(async ({ name, path, originalName, order, folderId, saveAttemptKey }) => {
          // The route refuses an empty basename by answering `false` with a
          // 2xx status, so a falsy body is a failed save just like a missing
          // row. Fall back to the original name or URL so the warning still
          // identifies the refused file when the basename is empty.
          const label = name || originalName || path;
          try {
            const init: DeferredNoWorkspaceRedirectInit = {
              method: 'POST',
              deferNoWorkspaceRedirect: true,
              body: JSON.stringify({
                name,
                originalName,
                path,
                saveAttemptKey,
                // Without the folder the server files the row at the
                // library root, so refreshing the open folder never shows
                // the completed upload. A root upload omits the field so
                // the server keeps its existing root behavior.
                ...(folderId ? { folderId } : {}),
              }),
            };
            const response = await fetchRef.current('/files/save-media', init);
            // A 2xx response is the row that persisted; count and name it
            // before the body is parsed so a redirect cannot outrun the
            // handoff.
            if (response.ok !== false) {
              savedCount += 1;
              savedNames.push(originalName || name);
            }

            if (response.ok === false) {
              let noWorkspace = false;
              if (typeof response.clone === 'function') {
                try {
                  const body = await response.clone().json();
                  noWorkspace =
                    response.status === 403 && body?.error === 'NO_WORKSPACE';
                } catch {
                  // A non-JSON refusal is handled by the warning path below.
                }
              }
              if (noWorkspace) {
                return { status: 'noWorkspace' as const, name: label, order, requestedFolderId: folderId };
              }
              return {
                status: 'refused' as const,
                name: label,
                path,
                saveAttemptKey,
                order,
                response,
                httpStatus: response.status,
                requestedFolderId: folderId,
              };
            }

            let file: any;
            try {
              file = await response.json();
            } catch {
              // 2xx: the row persisted, only the response body is unreadable.
              return {
                status: 'unconfirmed' as const,
                name: label,
                path,
                saveAttemptKey,
                order,
                httpStatus: response.status,
                requestedFolderId: folderId,
              };
            }
            // A saved row always carries an id and a path. Anything else is
            // not safe for the composer to render or post.
            if (!file?.id || !file?.path) {
              return { status: 'refused' as const, name: label, path, saveAttemptKey, order, httpStatus: response.status, requestedFolderId: folderId };
            }
            // The server falls back to the owning provider's root when it
            // cannot copy an export into the selected folder; surface its
            // notice instead of silently filing the row elsewhere.
            if (file.notice) {
              toastRef.current.show(file.notice, 'warning');
            }

            return {
              status: 'saved' as const,
              file,
              order,
              requestedFolderId: folderId,
            };
          } catch {
            // The request may have committed before the connection failed.
            return {
              status: 'uncertain' as const,
              name: label,
              path,
              saveAttemptKey,
              order,
              requestedFolderId: folderId,
            };
          } finally {
            settledCount += 1;
          }
        })
      );

      const outcomes = settled.map((result, index) =>
        result.status === 'fulfilled'
          ? result.value
          : {
              status: 'unconfirmed' as const,
              name:
                toSave[index].name ||
                toSave[index].originalName ||
                toSave[index].path,
              path: toSave[index].path,
              saveAttemptKey: toSave[index].saveAttemptKey,
              order: toSave[index].order,
              requestedFolderId: toSave[index].folderId,
            }
      );

      // Confirm unreadable/dropped results against the library so a
      // persisted row is surfaced to the host instead of being announced as
      // lost. A network drop that truly left no row stays a definite save
      // failure (the release behavior); an unreadable 2xx body stays an
      // unconfirmed result that points the user at the Files library.
      // A non-OK response can also arrive after the row committed; probe it
      // when the batch has no unconfirmed results to reconcile (a mixed batch
      // keeps its definite-refusal notice and only probes the unconfirmed
      // files).
      const hasUnconfirmed = outcomes.some(
        (outcome) =>
          outcome.status === 'unconfirmed' || outcome.status === 'uncertain'
      );
      const confirmed = await Promise.all(
        outcomes.map(async (outcome) => {
          if (outcome.status === 'refused') {
            if (!hasUnconfirmed && outcome.saveAttemptKey) {
              const file = await findSavedMedia(outcome.saveAttemptKey);
              if (file) {
                return {
                  status: 'saved' as const,
                  file,
                  order: outcome.order,
                  requestedFolderId: (outcome as any).requestedFolderId,
                };
              }
            }
            return outcome;
          }
          if (
            outcome.status !== 'unconfirmed' &&
            outcome.status !== 'uncertain'
          ) {
            return outcome;
          }
          const file = await findSavedMedia(outcome.saveAttemptKey);
          if (file) {
            return {
              status: 'saved' as const,
              file,
              order: outcome.order,
              requestedFolderId: (outcome as any).requestedFolderId,
            };
          }
          return outcome.status === 'uncertain'
            ? { status: 'refused' as const, name: outcome.name, order: outcome.order }
            : outcome;
        })
      );
      confirmed.sort((a, b) => a.order - b.order);

      const savedRows = confirmed.flatMap((outcome) =>
        outcome.status === 'saved' ? [outcome.file] : []
      );
      // Reconciliation can promote an unconfirmed row to saved; the flusher
      // and the settle-time notice both report the final persisted count.
      savedCount = savedRows.length;
      const displayNameByOrder = new Map(
        toSave.map((item) => [item.order, item.originalName || item.name]),
      );
      savedNames.length = 0;
      for (const outcome of confirmed) {
        if (outcome.status !== 'saved') continue;
        const displayName = displayNameByOrder.get(outcome.order);
        if (displayName) savedNames.push(displayName);
      }
      const refused = confirmed.filter(
        (
          outcome,
        ): outcome is {
          status: 'refused';
          name: string;
          path?: string;
          order: number;
          response?: any;
          httpStatus?: number;
        } => outcome.status === 'refused'
      );
      const unconfirmedNames = confirmed.flatMap((outcome) =>
        outcome.status === 'unconfirmed' ? [outcome.name] : []
      );
      const unfiled = rootFallbackNames(
        confirmed.flatMap((outcome) =>
          outcome.status === 'saved'
            ? [
                {
                  file: outcome.file as SavedMediaRow,
                  requestedFolderId: (outcome as any).requestedFolderId,
                },
              ]
            : []
        )
      );

      const failedForReport = [
        ...refused.map((outcome) => ({
          name: outcome.name,
          ...(outcome.httpStatus !== undefined
            ? { status: outcome.httpStatus }
            : {}),
        })),
        ...confirmed.flatMap((outcome) =>
          outcome.status === 'unconfirmed'
            ? [
                {
                  name: outcome.name,
                  ...((outcome as any).httpStatus !== undefined
                    ? { status: (outcome as any).httpStatus }
                    : {}),
                },
              ]
            : []
        ),
      ];
      if (failedForReport.length > 0) {
        // Report before the disposed check: a navigation or remount while the
        // save was in flight must still leave the durable notice.
        void reportSaveMediaFailures(
          fetchRef.current,
          failedForReport,
          toSave.length
        );
        if (
          savedRows.length > 0 &&
          !hostReportsUploadCompleteRef.current &&
          !callbacksRef.current.onUploadFinished
        ) {
          // The saved rows are billed storage. Hosts that do not persist their
          // own durable completion notice (such as the composer) still need
          // this receipt, because the warning toast above is transient and
          // the host may already have closed. Hosts that record
          // /notifications/upload-complete skip it so the same saved rows do
          // not produce two durable notifications.
          void reportPartialSavedMedia(
            fetchRef.current,
            savedNames,
            savedRows.length
          );
        }
      }

      const lostWorkspace =
        isNoWorkspaceRedirectPending() ||
        confirmed.some((outcome) => outcome.status === 'noWorkspace');
      if (lostWorkspace && savedRows.length > 0) {
        // Record the notice before any callback runs, so a host that
        // navigates in `onUploadSuccess` cannot lose it. The delta also
        // covers a batch whose bound lapsed: the layout may already have
        // flushed the rows saved before this call settled, in which case
        // only the rest is still owed.
        reportSavedMedia();
      }
      return {
        savedRows,
        refused,
        unconfirmedNames,
        unfiled,
        total: toSave.length,
        lostWorkspace,
      };
      } finally {
        endNoWorkspaceBatch(reportBatchNotice, batch);
        // An expired batch may have stashed its unresolved saves before the
        // redirect happened. Once every save has settled that share is no
        // longer pending, even on an exceptional exit after settlement.
        if (reportedPending > 0 && settledCount === toSave.length) {
          clearNoWorkspacePendingMedia(reportedPending);
          reportedPending = 0;
        }
      }
    };

    // Failures a combined completion host receives instead of a standalone
    // save warning. Kept in one place so the batch and retry paths report the
    // same names and copy.
    const saveFailuresForHost = (
      refused: Array<{ name: string }>,
      unconfirmedNames: string[]
    ): UploadFailure[] => [
      ...refused.map((outcome) => ({
        name: outcome.name,
        message: tRef.current(
          'upload_save_failed',
          'Could not save the uploaded media "{{file}}".',
          {
            file: outcome.name,
            interpolation: { escapeValue: false },
          }
        ),
      })),
      ...unconfirmedNames.map((name) => ({
        name,
        message: tRef.current(
          'upload_save_unconfirmed',
          'Could not confirm that {{file}} was saved. It may already be in your Files library; check there before uploading it again.',
          { file: name }
        ),
      })),
    ];

    // Warn before invoking host callbacks so a throwing callback cannot
    // suppress the only signal that part of the batch was not saved.
    const warnSaveOutcomes = async (
      saved: number,
      total: number,
      refused: Array<{ name: string; response?: any }>,
      unconfirmedNames: string[]
    ) => {
      const refusedNames = refused.map((outcome) => outcome.name);
      if (unconfirmedNames.length > 0) {
        const unconfirmedFiles = unconfirmedNames.join(', ');
        let refusal = '';
        if (refused.length > 0) {
          const messages: string[] = [];
          for (const outcome of refused) {
            const fallback = tRef.current(
              'upload_save_failed',
              'Could not save the uploaded media "{{file}}".',
              {
                file: outcome.name,
                interpolation: { escapeValue: false },
              }
            );
            const parsed = outcome.response
              ? await readErrorMessage(outcome.response, fallback)
              : fallback;
            const trimmed = parsed.trim();
            if (trimmed) messages.push(trimmed);
          }
          refusal = messages
            .map((message) =>
              /[.!?]$/.test(message) ? message : `${message}.`
            )
            .join(' ');
        }
        // The toaster shows one notice at a time. A mixed batch must keep
        // the definite refusal and the unconfirmed files in that single
        // notice so neither is dropped.
        let notice: string;
        if (refusal) {
          notice = tRef.current(
            'upload_save_partial_refused',
            'Saved {{saved}} of {{total}} files. {{refusal}} Could not confirm: {{files}}. Check your Files library before uploading them again — they may already be there.',
            {
              saved,
              total,
              refusal,
              files: unconfirmedFiles,
            }
          );
        } else if (total > 1) {
          notice = tRef.current(
            'upload_save_partial_unconfirmed',
            'Saved {{saved}} of {{total}} files. Could not confirm: {{files}}. Check your Files library before uploading them again — they may already be there.',
            {
              saved,
              total,
              files: unconfirmedFiles,
            }
          );
        } else {
          notice = tRef.current(
            'upload_save_unconfirmed',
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
        return;
      }

      if (refusedNames.length === 0) return;
      const refusedList = refusedNames.join(', ');
      toastRef.current.show(
        total > 1
          ? tRef.current(
              'upload_save_partial',
              'Saved {{saved}} of {{total}} files. Could not save: {{files}}',
              {
                saved,
                total,
                files: refusedList,
                interpolation: { escapeValue: false },
              }
            )
          : tRef.current(
              'upload_save_failed',
              'Could not save the uploaded media "{{file}}".',
              {
                file: refusedList,
                interpolation: { escapeValue: false },
              }
            ),
        'warning'
      );
    };

    // Saved rows live in Files even when the composer cannot take them (it was
    // left mid-upload, or the media handler threw). Keep a dismissible toast
    // that points at Files so the result is not only discoverable by hand.
    const reportBatchOutcome = (savedCount: number, failedCount: number) => {
      if (!notifySavedFilesOnPartialFailureRef.current) return;
      if (failedCount === 0) return;
      const uploadFailed = tRef.current('upload_failed', 'Upload failed');
      if (savedCount === 0) {
        toastRef.current.show(uploadFailed, 'warning');
        return;
      }
      toastRef.current.show(
        `${tRef.current('uploaded_n_files', 'Uploaded {{count}} file', {
          count: savedCount,
        })} — ${tRef.current('saved_to_files', 'Saved to Files')} · ${uploadFailed}`,
        'warning',
        '/files',
        tRef.current('open_in_files', 'Open in Files'),
        true
      );
    };

    // Saved media whose host is gone must not vanish into the Files list without
    // a trace. Name the files (first few, then a count) in a sticky notice that
    // survives until dismissed and links straight to the folder the rows were
    // actually filed in. Hosts that passed `lateSaveNotice` keep their bespoke
    // late-save wording; other hosts get the destination-aware notice.
    const notifySavedMediaWithoutHost = (
      savedMedia: any[],
      completedFiles: UploadFile[] = [],
      failedFiles: UploadFile[] = []
    ) => {
      // The sticky toast below is the immediate feedback; the host callback
      // records the durable in-app notification for rows that persisted after
      // the editor unmounted.
      const lateRows = savedMedia.filter(
        (file) =>
          file && typeof file === 'object' && typeof file.id === 'string'
      );
      if (lateRows.length > 0) {
        callbacksRef.current.onLateSavedMedia?.(lateRows);
      }
      if (lateSaveNoticeRef.current) {
        const names = savedMedia
          .map((file) => file?.originalName || file?.name)
          .filter(
            (name): name is string =>
              typeof name === 'string' && name.trim().length > 0
          );
        const shown = names.slice(0, 3);
        const remaining = names.length - shown.length;
        const namedFiles = shown.length
          ? `${shown.join(', ')}${remaining > 0 ? ` (+${remaining})` : ''}`
          : tRef.current('uploaded_n_files', 'Uploaded {{count}} file', {
              count: savedMedia.length,
            });
        const savedFolderIds = new Set(
          savedMedia.map((file) => file?.folderId ?? null)
        );
        const folderId =
          savedFolderIds.size === 1 ? [...savedFolderIds][0] : null;
        const href = folderId
          ? `/files?folderId=${encodeURIComponent(folderId)}`
          : '/files';
        const notice = lateSaveNoticeRef.current;
        toastRef.current.show(
          tRef.current(notice.key, notice.fallback, { files: namedFiles }),
          'success',
          href,
          tRef.current('open_in_files', 'Open in Files'),
          true
        );
        return;
      }

      const saved = savedMedia.filter(
        (file) => file && typeof file === 'object' && typeof file.id === 'string'
      );
      if (saved.length === 0) return;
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
          href =
            destination?.href || `/files?folderId=${encodeURIComponent(folderId)}`;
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

    const deliverSavedMedia = async (
      savedFiles: any[],
      rethrowOnError = false,
      notifyPerFile = false,
      completedFiles: UploadFile[] = [],
      failedFiles: UploadFile[] = [],
      onHostError?: (error: unknown) => void
    ) => {
      const saved = savedFiles.filter(
        (file) =>
          file && typeof file === 'object' && Boolean((file as any).id)
      );
      if (saved.length === 0) return 0;
      // A closed Files page or picker is no longer a delivery target, and
      // neither is a mounted Files page whose user moved to another folder
      // while the batch ran: the rows were saved to the add-time folder, which
      // is no longer on screen, so its refresh cannot show them. Record the
      // destination in a notice that survives either navigation instead.
      const currentFolderId = folderIdRef.current ?? null;
      // Judge the move against the add-time destinations actually recorded for
      // this batch, not each saved row's server folderId: a server-side folder
      // fallback (for example a cross-provider copy failure filing at the root)
      // is reported with a warning while the rows must still reach a host that
      // is watching the same folder. When no add-time snapshot was recorded,
      // keep the mounted host as the delivery target.
      const batchDestinationIds = completedFiles
        .map((file) => fileDestinationsRef.current.get(file.id)?.id)
        .filter((id): id is string | null => id !== undefined);
      const savedInCurrentFolder =
        batchDestinationIds.length === 0 ||
        batchDestinationIds.every(
          (destinationFolderId) =>
            (destinationFolderId ?? null) === currentFolderId
        );
      if (!hostVisible() || !savedInCurrentFolder) {
        notifySavedMediaWithoutHost(saved, completedFiles, failedFiles);
        return saved.length;
      }
      if (notifyPerFile) {
        for (const savedFile of saved) {
          try {
            await callbacksRef.current.onFileUploadSuccess?.(savedFile);
          } catch (error) {
            if (rethrowOnError) throw error;
            notifyHostDeliveryFailed([savedFile]);
            onHostError?.(error);
          }
        }
      }
      let pendingBatch: void | Promise<void>;
      try {
        pendingBatch = callbacksRef.current.onUploadSuccess(saved);
      } catch (error) {
        if (rethrowOnError) throw error;
        // The rows persisted, so keep a dismissible notice that points at
        // Files instead of leaving the result discoverable only by hand.
        const savedNotice = `${tRef.current('uploaded_n_files', 'Uploaded {{count}} file', {
          count: saved.length,
        })} — ${tRef.current('saved_to_files', 'Saved to Files')}`;
        toastRef.current.show(
          savedNotice,
          'warning',
          '/files',
          tRef.current('open_in_files', 'Open in Files'),
          true
        );
        // Multi-file batches also emitted the short warning form historically;
        // keep that trailing notice after the sticky one so consumers reading
        // the short form still see it while the sticky notice stays primary.
        if (saved.length > 1) {
          toastRef.current.show(savedNotice, 'warning');
        }
        onHostError?.(error);
        return saved.length;
      }
      if (pendingBatch && typeof pendingBatch.then === 'function') {
        try {
          await pendingBatch;
        } catch (error) {
          if (rethrowOnError) throw error;
          notifyHostDeliveryFailed(saved);
          onHostError?.(error);
        }
      }
      return saved.length;
    };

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
          !isNoWorkspaceUploadResponse(xhr) &&
          (xhr.status === 0 || xhr.status >= 500),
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
          // Uppy's whole-run error clear every other file queued with it. A
          // removed selection still settles the host's loading state once no
          // other file remains.
          awaitingEnd = true;
          uppy.removeFile(file.id);
          releaseLockIfIdle();
          return;
        }
      }
      const addedOrder = fileOrderIndex++; // Track original order for sorting after upload
      fileDestinationsRef.current.set(file.id, {
        id: folderIdRef.current ?? null,
        name: folderNameRef.current ?? null,
        href: folderHrefRef.current ?? null,
        addedOrder,
      });
      pendingFileIds.add(file.id);
      awaitingEnd = true;
      // Uppy can receive a file after its host has unmounted. A detached
      // uploader has an inert release path, so acquiring the shared lock there
      // would pin the composer until reload. Keep recording metadata so a late
      // save still preserves ordering.
      if (!disposedRef.current) {
        acquireLockRef.current(lockOwner);
      }
      addOrderFolderRef.current.set(addedOrder, folderIdRef.current || undefined);
      uppy.setFileMeta(file.id, {
        addedOrder,
        // Uppy appends allowed meta fields to the FormData verbatim, so
        // `undefined` would be sent as the literal string "undefined".
        folderId: folderIdRef.current ?? '',
        // One durable identity per local upload file, reused by XHRUpload's
        // automatic retries so a committed upload whose response was lost
        // cannot create a second File row or stored object.
        ...(isLocalUpload() ? { saveAttemptKey: createSaveAttemptKey() } : {}),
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
      retryingFileIds.delete(file.id);
      settleFiles([file.id]);
      releaseLockIfIdle();
    });
    uppy.on('error', (_error, file) => {
      if (disposedRef.current) return;
      if (isLocalUpload() && localLostWorkspaceRef.current) {
        // The workspace was revoked mid-upload. Keep the batch's files (and
        // its deferral): a sibling request may already be accepted and store
        // its row after this error, and `complete` needs the remaining file
        // metadata to report every stored row in composer order. It owns the
        // redirect, so neither clear nor release here.
        return;
      }
      if (!preserveFilesOnErrorRef.current) {
        const stateFiles = Object.values(uppy.getState().files ?? {}) as any[];
        const hasFailedFiles = stateFiles.some((stateFile) => stateFile.error);
        if (file?.id) {
          // Some plugins report the failing file directly on the error event.
          deferFailedFile(file.id);
        } else if (!hasFailedFiles && pendingFailedFiles.size === 0) {
          // Uppy's core listener re-emits a per-file `upload-error` here with
          // no file; those files already carry `.error` and are handled by
          // `upload-error`. Only a genuine whole-run failure (no failed file at
          // all) should clear the uploader, because clearing drops every queued
          // and uploading batch along with the failure.
          pendingFailedFiles.clear();
          retryingFileIds.clear();
          try {
            uppy.clear();
          } catch {
            // Transloadit refuses `clear()` while an assembly upload is in
            // flight. Its files stay in Uppy, so the queued batch stays tracked
            // and `releaseLockIfIdle` reconciles only what is actually gone.
          }
          resetAddOrderStateIfNoFiles();
        }
        // The failed file no longer holds the composer lock. Settle just those
        // ids: a second batch that is still queued or uploading is not part of
        // this failure and must keep the lock and host loading state raised
        // until it settles itself.
        settleFiles(stateFiles.filter((stateFile) => stateFile.error).map((stateFile) => stateFile.id));
        // A batch-level rejection (for example a mixed batch rejected during
        // pre-upload validation) has no per-file `.error` flags. Settle the
        // files that belonged to a run that is no longer live and never
        // completed, otherwise the aborted batch keeps its ids tracked forever
        // while `clear()` is refused for another in-flight batch.
        const liveUploadFileIds = new Set(
          Object.values(uppy.getState().currentUploads ?? {}).flatMap(
            (upload: any) => upload.fileIDs as string[]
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
        if (pendingFailedFiles.size > 0 || hasFailedFiles) {
          queueMicrotask(flushFailedFiles);
        }
        releaseLockIfIdle();
      } else {
        // A validation rejection removes its file and produces no `complete`,
        // so release the lock here once nothing is left. A per-file upload
        // failure keeps its sibling in the queue and `complete` releases it.
        awaitingEnd = true;
        releaseLockIfIdle();
        deferFailedFilesFromAbortedRuns();
      }
      // An ordinary error in one overlapping run must not drop the shared
      // NO_WORKSPACE deferral while another run is still active or queued;
      // the last one out owns the release (and any lost-workspace redirect).
      if (!hasUnsettledLocalUploads()) {
        releaseLocalBatch();
      }
    });
    uppy.on('cancel-all', () => {
      // The user (or the host) ended the batch before it could complete;
      // nothing is left to report, so drop the deferral immediately.
      releaseLocalBatch();
    });
    uppy.on('upload-start', () => {
      if (!hostVisible()) return;
      beginLocalBatch();
      batchFolderIdRef.current = folderIdRef.current ?? '';
      callbacksRef.current.onStart();
    });
    uppy.on('upload-error', (file, _error, response) => {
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
        return;
      }
      // The per-file event carries the file that failed; remove only that one.
      // Keep it until the async listener below has reported the server message.
      if (file?.id) {
        filesAwaitingErrorMessage.add(file.id);
        if (!preserveFilesOnErrorRef.current) deferFailedFile(file.id);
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
    uppy.on('upload-retry', (file) => {
      if (!file) return;
      rememberRetainedFileDestinations([file]);
      retryingFileIds.add(file.id);
      // The failed file stayed visible for retry and was already settled from
      // its original batch; the retry is a new transfer that holds the lock.
      pendingFileIds.add(file.id);
      awaitingEnd = true;
      if (!disposedRef.current) {
        acquireLockRef.current(lockOwner);
      }
    });
    // A per-file retry resolves without emitting `complete` (only `retryAll`
    // does), so the retried Transloadit assembly has to be persisted from its
    // own completion event. Normal batches are still saved from `complete`.
    uppy.on('transloadit:complete', (status: any) => {
      if (disposedRef.current) return;
      const assemblyId = status?.assembly_id;
      if (!assemblyId) return;
      const retriedFiles = uppy
        .getFiles()
        .filter(
          (file) =>
            retryingFileIds.has(file.id) &&
            (file as any).transloadit?.assembly === assemblyId
        );
      const retriedFileIds = retriedFiles.map((file) => file.id);
      if (retriedFileIds.length === 0) return;
      rememberRetainedFileDestinations(retriedFiles);
      retriedFileIds.forEach((fileId) => retryingFileIds.delete(fileId));

      if (persistedAssemblyIds.has(assemblyId)) {
        // The batch's `complete` already saved and announced this assembly.
        removeSuccessfulFiles(retriedFileIds);
        return;
      }
      persistedAssemblyIds.add(assemblyId);

      return (async () => {
        try {
          const saved = await saveTransloaditMedia(status.results ?? {});
          await warnSaveOutcomes(
            saved.savedRows.length,
            saved.total,
            saved.refused,
            saved.unconfirmedNames
          );
          if (saved.savedRows.length > 0) {
            const retriedFiles = uppy
              .getFiles()
              .filter((candidate) => retriedFileIds.includes(candidate.id));
            if (hostVisible()) {
              for (const savedFile of saved.savedRows) {
                deliverFileToHost(savedFile);
              }
              deliverBatchToHost(saved.savedRows);
            } else {
              notifySavedMediaWithoutHost(saved.savedRows, retriedFiles, [
                ...saved.refused.map((outcome) => ({ name: outcome.name }) as UploadFile),
                ...saved.unconfirmedNames.map(
                  (name) => ({ name }) as UploadFile
                ),
              ]);
            }
          }
          if (saved.lostWorkspace) {
            markNoWorkspaceRedirectPending();
            if (consumeNoWorkspaceRedirectPending()) {
              navigateToNoWorkspace();
            }
          }
        } finally {
          removeSuccessfulFiles(retriedFileIds);
        }
      })();
    });
    uppy.on('upload-error', async (file, error, response) => {
      if (!file) return;
      pendingErrorReports += 1;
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
        if (hostVisible()) {
          callbacksRef.current.onFileUploadError?.(file, message);
        } else {
          // Uppy's error UI died with the host, and the host callback that used
          // to raise a global warning is no longer a valid delivery target. Keep
          // the failure visible: a dropped upload must not look like a success.
          toastRef.current.show(message, 'warning');
        }
        // Uppy's single-file retryUpload does not emit `complete`, so a failed
        // retry must settle itself. The file stays visible for another try.
        // A preserved Transloadit batch can also end here without a `complete`
        // event, so a preserved failed file must not keep holding the lock.
        if (preserveFilesOnErrorRef.current) {
          const wasRetrying = retryingFileIds.delete(file.id);
          settleFiles([file.id]);
          releaseLockIfIdle();
          if (wasRetrying) {
            settleSingleFileRetry(file.id);
          } else if (
            !localLostWorkspaceRef.current &&
            !hasUnsettledLocalUploads()
          ) {
            releaseLocalBatch();
          }
        } else if (retryingFileIds.delete(file.id)) {
          settleFiles([file.id]);
          releaseLockIfIdle();
          settleSingleFileRetry(file.id);
        }
      } finally {
        // Only now may the failed file be removed. Transloadit removals are
        // still deferred by `isInActiveTransloaditUpload` until the run ends.
        filesAwaitingErrorMessage.delete(file.id);
        pendingErrorReports -= 1;
        if (removeFailedFilesOnCompleteRef.current) {
          deferFailedFilesFromAbortedRuns();
        }
        if (
          !preserveFilesOnErrorRef.current ||
          pendingFailedFiles.has(file.id)
        ) {
          queueMicrotask(flushFailedFiles);
        }
        if (pendingErrorReports === 0) {
          // The detached teardown may have been deferred for this report. Run
          // it after any queued failed-file cleanup so a late failure still
          // shows its notice first.
          queueMicrotask(() => {
            if (!hostMountedRef.current) teardownDetachedIfIdle();
          });
        }
      }
    });
    uppy.on('complete', async (result) => {
      // The owning editor can be gone by the time a slow upload finishes
      // (deleted item, channel switch, composer close). Never deliver media to
      // a store entry that no longer represents this upload, but still report
      // local rows the server already persisted before the host unmounted.
      if (disposedRef.current) {
        const successful = (result.successful ?? []).filter(Boolean);
        const failed = (result.failed ?? []).filter(Boolean);
        if (
          transloaditRef.current.length === 0 &&
          callbacksRef.current.onLateSavedMedia
        ) {
          const savedMedia = successful
            .map((file: any) => file?.response?.body)
            .filter(
              (row: any) =>
                row && typeof row === 'object' && typeof row.id === 'string'
            );
          if (savedMedia.length > 0) {
            notifySavedMediaWithoutHost(savedMedia, successful, failed);
          }
        }
        // This run has completed even though its host is gone. Settle its
        // files so pendingFileIds cannot block deferred teardown; leave failed
        // files in Uppy until their async upload-error reports finish so they
        // can still surface the failure notice before Uppy is destroyed.
        settleFiles([...successful, ...failed].map((file) => file.id));
        if (!hasUnsettledLocalUploads()) {
          releaseLocalBatch();
        }
        teardownDetachedIfIdle();
        return;
      }
      awaitingEnd = true;

      // A later batch may already be queued; remove only this batch's files.
      const successful = (result.successful ?? []).filter(Boolean);
      const failed = (result.failed ?? []).filter(Boolean);
      // This run reached completion, so its files are not an aborted batch even
      // if a later error arrives while they wait for thumbnail cleanup.
      for (const file of [...successful, ...failed]) {
        completedRunFileIds.add(file.id);
      }
      // Keep the lock raised for the whole settlement: removing successful
      // files, saving rows, and handing results to the host are all part of
      // this batch. A second completion raises the count again.
      pendingSettlements += 1;
      let saveWarning: (() => Promise<void> | void) | null = null;
      let hostCallbackError: unknown;
      let hasHostCallbackError = false;
      const recordHostCallbackError = (error: unknown) => {
        if (!hasHostCallbackError) {
          hasHostCallbackError = true;
          hostCallbackError = error;
        }
      };

      try {
        // Uppy retries every file that still carries an error when a later
        // batch starts. When that retry succeeds and the new batch has files
        // of its own, Uppy discards the retry result and `complete` only
        // carries the new batch. Reconcile those successes from Uppy's state
        // so their saved media is delivered instead of being left unattached
        // for another retry.
        const completedIds = new Set(successful.map((file) => file.id));
        const failedIds = new Set(failed.map((file) => file.id));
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
        const successfulFiles = [...successful, ...retriedSuccessful];
        for (const file of successfulFiles) {
          deliveredFileIds.add(file.id);
        }

        removeSuccessfulFiles(successfulFiles.map((file) => file.id));
        if (removeFailedFilesOnCompleteRef.current) {
          // Uppy retries errored files on the next upload; this surface cannot
          // show them, so never leave them behind to be retried invisibly.
          for (const file of failed) {
            if (uppy.getState().files[file.id]) uppy.removeFile(file.id);
          }
        }
        // A failed file is left in place for hosts that preserve it for retry,
        // but its batch has settled and it no longer holds the composer lock.
        settleFiles(failed.map((file) => file.id));

        // Rejecting every file in a selection leaves Uppy with an empty upload
        // run. It still emits `complete` with no files, which must not be
        // reported as a successful batch or read as a Transloadit assembly.
        if (!successful.length && !failed.length) {
          if (isLocalUpload() && localLostWorkspaceRef.current) {
            if (!hasUnsettledLocalUploads()) {
              routeLostLocalBatch();
            }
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
          // assembly was created). There is nothing to save; warn and let the
          // finally block release the lock instead of dereferencing an absent
          // assembly and leaving the composer locked forever.
          // @ts-ignore
          const transloaditResult = result.transloadit?.[0];
          const allRes = transloaditResult?.results;
          if (!allRes) {
            toastRef.current.show(
              tRef.current('upload_failed', 'Upload failed'),
              'warning'
            );
            return;
          }
          const assemblyId = transloaditResult?.assembly_id;
          if (assemblyId && persistedAssemblyIds.has(assemblyId)) {
            // A per-file retry already saved and announced this assembly.
            return;
          }
          if (assemblyId) persistedAssemblyIds.add(assemblyId);
          const {
            savedRows,
            refused,
            unconfirmedNames,
            unfiled,
            total,
            lostWorkspace,
          } = await saveTransloaditMedia(allRes);

          const canCombineNotice = Boolean(callbacksRef.current.onUploadFinished);
          const failures: UploadFailure[] = canCombineNotice
            ? saveFailuresForHost(refused, unconfirmedNames)
            : [];

          // Show the save failure last in the finally block: the toaster keeps
          // only its most recent message, and a host may emit per-file success
          // toasts from the callbacks below. A throwing callback still reaches
          // the finally, so the failure notice is never suppressed. When the
          // host takes the combined completion it owns failure messaging so a
          // success toast cannot erase the refusal.
          saveWarning = canCombineNotice
            ? null
            : () =>
                warnSaveOutcomes(
                  savedRows.length,
                  total,
                  refused,
                  unconfirmedNames
                );

          // Never confirm an empty batch: the host treats the callbacks as proof
          // that at least one result reached Files.
          const failedSaveFiles = [
            ...failed,
            ...refused.map((outcome) => ({ name: outcome.name }) as UploadFile),
            ...unconfirmedNames.map((name) => ({ name }) as UploadFile),
          ];
          if (savedRows.length > 0) {
            if (canCombineNotice) {
              if (
                hostVisible() &&
                !batchSavedOutsideCurrentFolder(successfulFiles)
              ) {
                for (const savedFile of savedRows) {
                  deliverFileToHost(savedFile);
                }
                await callbacksRef.current.onUploadFinished?.(
                  savedRows,
                  failures
                );
              } else {
                notifySavedMediaWithoutHost(
                  savedRows,
                  successfulFiles,
                  failedSaveFiles
                );
              }
            } else {
              // Keep the existing saved-to-Files notice for a throwing host
              // callback, then propagate the error from this handler's finally
              // so the composer lock is still released.
              const savedCount = await deliverSavedMedia(
                savedRows,
                refused.length > 0 || unconfirmedNames.length > 0,
                true,
                successfulFiles,
                failedSaveFiles,
                recordHostCallbackError
              );
              if (
                hostVisible() &&
                refused.length === 0 &&
                unconfirmedNames.length === 0
              ) {
                reportBatchOutcome(savedCount, failed.length);
              }
            }
          } else if (canCombineNotice) {
            if (hostVisible()) {
              await callbacksRef.current.onUploadFinished?.(savedRows, failures);
            }
          } else if (refused.length === 0 && unconfirmedNames.length === 0) {
            reportBatchOutcome(0, failed.length);
          }
          showRootFallbackNotice(unfiled);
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

        if (disposedRef.current) {
          const savedMedia = sortedSuccessful
            .map((p) => p.response?.body)
            .filter(
              (row: any) =>
                row && typeof row === 'object' && typeof row.id === 'string'
            );
          if (savedMedia.length > 0) {
            notifySavedMediaWithoutHost(savedMedia, sortedSuccessful, failed);
          }
          if (!hasUnsettledLocalUploads()) {
            releaseLocalBatch();
          }
          return;
        }
        if (localBatchFinishedRef.current) {
          // The upload itself already reported the lost workspace and released
          // the batch; there is nothing left to hand to the host.
          return;
        }
        const persisted = sortedSuccessful
          .map((p) => p.response?.body)
          .filter(Boolean);
        const localLost =
          localLostWorkspaceRef.current || isNoWorkspaceRedirectPending();
        resetAddOrderStateIfNoFiles();
        if (localLost) {
          // Wait for the last concurrent upload; it reports every stored row
          // and owns the redirect.
          if (!hasUnsettledLocalUploads()) {
            routeLostLocalBatch();
          }
          return;
        }
        const savedMedia = sortedSuccessful
          .map((p) => p.response?.body)
          .filter(Boolean);
        const savedCount = await deliverSavedMedia(
          savedMedia,
          false,
          false,
          sortedSuccessful,
          failed
        );
        // These rows are with the host now. A later row in this batch losing
        // the workspace must not hand them over a second time.
        for (const body of savedMedia) {
          localReportedRef.current.add(reportedKey(body));
        }
        // A successful file without a persisted row was not saved, so it
        // counts as failed rather than being silently dropped.
        reportBatchOutcome(
          savedCount,
          failed.length + (sortedSuccessful.length - savedCount)
        );
        showRootFallbackNotice(
          rootFallbackNames(
            sortedSuccessful
              .filter((p) => p.response?.body)
              .map((p) => ({
                file: p.response.body as SavedMediaRow,
                requestedFolderId: (p.meta as any)?.folderId ?? '',
              }))
          )
        );
        if (!hasUnsettledLocalUploads()) {
          releaseLocalBatch();
        }
      } catch (error) {
        if (!disposedRef.current) {
          toastRef.current.show(
            tRef.current(
              'upload_complete_failed',
              'The upload finished, but the files could not be added. Check the Files page before trying again.'
            ),
            'warning'
          );
        }
        throw error;
      } finally {
        if (saveWarning) {
          await saveWarning();
        }
        pendingSettlements -= 1;
        resetAddOrderStateIfNoFiles();
        flushFailedFiles();
        // Release only after this batch's rows are handed to the host and no
        // queued batch, in-flight save, or held file remains.
        releaseLockIfIdle();
        if (hasHostCallbackError) {
          throw hostCallbackError;
        }
      }
    });
    uppy.on('postprocess-complete' as any, async (file: UploadFile | undefined) => {
      // A Transloadit per-file retry ends without a `complete` event. Its
      // terminal event is `postprocess-complete`, after encoding produced the
      // results this uploader still has to save to the library.
      if (!file || transloaditRef.current.length === 0) return;
      if (!retryingFileIds.has(file.id)) return;
      rememberRetainedFileDestinations([file]);

      const plugin = (
        typeof uppy.getPlugin === 'function'
          ? uppy.getPlugin('Transloadit')
          : undefined
      ) as
        | {
            getAssembly?: () =>
              | { ok?: string; results?: Record<string, any[]> }
              | undefined;
          }
        | undefined;
      // Capture the assembly synchronously: the plugin clears it once its
      // postprocessor returns, while the save below is still in flight.
      const assembly = plugin?.getAssembly?.();
      if (assembly?.ok !== 'ASSEMBLY_COMPLETE') {
        // A failed retry keeps its file for another attempt; the transfer it
        // armed still has to settle so the composer unlocks.
        retryingFileIds.delete(file.id);
        settleFiles([file.id]);
        releaseLockIfIdle();
        return;
      }

      let retryWarning: (() => Promise<void> | void) | null = null;
      try {
        const {
          savedRows,
          refused,
          unconfirmedNames,
          unfiled,
          total,
          lostWorkspace,
        } = await saveTransloaditMedia(assembly.results ?? {});
        const canCombineNotice = Boolean(callbacksRef.current.onUploadFinished);
        const failures = canCombineNotice
          ? saveFailuresForHost(refused, unconfirmedNames)
          : [];
        retryWarning = canCombineNotice
          ? null
          : () =>
              warnSaveOutcomes(
                savedRows.length,
                total,
                refused,
                unconfirmedNames
              );
        const failedFiles = [
          ...refused.map((outcome) => ({ name: outcome.name }) as UploadFile),
          ...unconfirmedNames.map((name) => ({ name }) as UploadFile),
        ];
        if (hostVisible()) {
          for (const savedFile of savedRows) {
            deliverFileToHost(savedFile, file);
          }
          if (canCombineNotice) {
            // A retry is a completed Transloadit batch, so the host gets the
            // same combined completion contract as the `complete` path: saved
            // rows plus any save failures in one callback.
            try {
              await callbacksRef.current.onUploadFinished?.(
                savedRows,
                failures
              );
            } catch {
              if (savedRows.length > 0) {
                notifyHostDeliveryFailed(savedRows);
              } else if (!disposedRef.current) {
                toastRef.current.show(
                  tRef.current('upload_failed', 'Upload failed'),
                  'warning'
                );
              }
            }
          } else if (savedRows.length > 0) {
            deliverBatchToHost(savedRows);
          }
        } else if (savedRows.length > 0) {
          notifySavedMediaWithoutHost(savedRows, [file], failedFiles);
        }
        showRootFallbackNotice(unfiled);
        if (lostWorkspace) {
          markNoWorkspaceRedirectPending();
          if (consumeNoWorkspaceRedirectPending()) {
            navigateToNoWorkspace();
          }
        }
      } finally {
        if (retryWarning) {
          await retryWarning();
        }
        retryingFileIds.delete(file.id);
        removeSuccessfulFiles([file.id]);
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
      // A batch may have been removed while this request was in flight (for
      // example by an explicit host clear). Keep the response for `complete`
      // instead of throwing on missing state, so the surviving batch is still
      // delivered.
      const fileState = uppy.getState().files[file.id];
      if (!fileState) return;
      // @ts-ignore
      uppy.setFileState(file.id, {
        // @ts-ignore
        progress: fileState.progress,
        // @ts-ignore
        uploadURL: response.body.Location,
        response: response,
        isPaused: false,
      });
      if (transloaditRef.current.length === 0) {
        if (hostVisible()) {
          deliverFileToHost(response.body, file);
        }
        // Uppy's single-file retryUpload never emits `complete`, so the batch
        // completion callback would never see a saved retry. Forward the saved
        // row here so it still produces the persistent, destination-naming
        // upload notice.
        if (preserveFilesOnErrorRef.current && retryingFileIds.delete(file.id)) {
          removeSuccessfulFiles([file.id]);
          if (response.body?.id) {
            if (hostVisible()) {
              deliverBatchToHost([response.body]);
            } else {
              notifySavedMediaWithoutHost([response.body], [file]);
            }
            // The row reached the host above; remember it so a lost-workspace
            // settlement (now or from a later sibling) does not hand it over
            // a second time.
            localReportedRef.current.add(reportedKey(response.body));
          }
          settleSingleFileRetry(file.id);
        }
      }
    });
    uppyRef.current = uppy;
  }

  return uppyRef.current;
}
