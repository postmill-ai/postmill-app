'use client';

import React, { forwardRef, useCallback, useImperativeHandle, useRef, useState } from 'react';
import clsx from 'clsx';
import {
  useUppyUploader,
  type UploadFailure,
} from '@postmill-ai/frontend/components/files/new.uploader';
import { useUploadCompletionNotice } from '@postmill-ai/frontend/components/files/use-upload-completion-notice';
import { Dashboard } from '@uppy/react';
import { PlusIcon } from '@postmill-ai/frontend/components/ui/icons';
import { UPLOAD_ALLOWED_MIME_TYPES } from '@postmill-ai/helpers/upload-limits.client';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import type { UploadedFile } from '@postmill-ai/frontend/components/files/upload.types';

export type { UploadedFile };

export interface FileUploaderHandle {
  /** Open the hidden file picker, so another control can drive this uploader. */
  open: () => void;
}

export const FileUploader = forwardRef<FileUploaderHandle, {
  folderId: string | null;
  /**
   * Full path of `folderId`, used by the post-unmount notice to name where the
   * finished rows were filed (e.g. "Brand assets / Logos").
   */
  folderName?: string | null;
  folderHref?: string | null;
  /**
   * Called with the saved rows and any files the server refused, so the host
   * can say where the batch landed — the upload can finish after the browser
   * has moved to another folder — and can combine both outcomes in one notice.
   */
  onUploadComplete: (files: UploadedFile[], failures?: UploadFailure[]) => void;
  variant?: 'default' | 'header';
}>(function FileUploader({ folderId, folderName, folderHref, onUploadComplete, variant = 'default' }, ref) {
  const uploaderRef = useRef<HTMLInputElement>(null);
  const [loading, setLoading] = useState(false);
  const t = useT();
  const notifyUploadComplete = useUploadCompletionNotice();

  const uppy = useUppyUploader({
    folderId,
    folderName,
    folderHref,
    cancelOnUnmount: false,
    // FileManager.handleUploadComplete and onLateSavedMedia both record the
    // durable /notifications/upload-complete notice for saved rows, including
    // a partially failed Transloadit batch.
    hostReportsUploadComplete: true,
    allowedFileTypes: Array.from(UPLOAD_ALLOWED_MIME_TYPES).join(','),
    onUploadSuccess: async (files) => {
      onUploadComplete((files ?? []) as UploadedFile[]);
    },
    onUploadFinished: async (files, failures) => {
      onUploadComplete((files ?? []) as UploadedFile[], failures);
    },
    // The Files host can be unmounted or looking at another folder by the
    // time a batch settles. Its onUploadComplete callback is no longer a valid
    // delivery target, so record the durable notification here instead.
    onLateSavedMedia: (files) => {
      void notifyUploadComplete(files as UploadedFile[]);
    },
    onStart: () => setLoading(true),
    onEnd: () => setLoading(false),
  });

  useImperativeHandle(ref, () => ({
    open: () => uploaderRef.current?.click(),
  }), []);

  const handleFileSelect = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;
    setLoading(true);

    for (const file of files) {
      uppy.addFile(file);
    }

    if (e.target) e.target.value = '';
  }, [uppy]);

  const isHeader = variant === 'header';

  return (
    <div className={isHeader ? '' : 'mb-[10px]'}>
      <div className={clsx('flex items-center gap-[8px]', isHeader && 'flex-row-reverse')}>
        <button
          disabled={loading}
          onClick={() => uploaderRef.current?.click()}
          className={clsx(
            'relative cursor-pointer flex gap-[8px] h-[36px] px-[14px] justify-center items-center rounded-[8px] text-[13px] transition-all',
            isHeader
              ? 'bg-[#2B5CD3] text-white hover:opacity-90'
              : 'bg-btnSimple text-textColor hover:bg-boxHover'
          )}
        >
          {loading ? (
            <div className="w-[14px] h-[14px] border-2 border-white border-t-transparent rounded-full animate-spin" />
          ) : (
            <PlusIcon size={14} />
          )}
          <span className={loading ? 'invisible' : ''}>{t('upload', 'Upload')}</span>
        </button>
        <input
          ref={uploaderRef}
          type="file"
          onChange={handleFileSelect}
          className="hidden"
          multiple
        />
        <div className="flex-1 h-[36px] relative overflow-hidden uppyChange">
          <div className="absolute left-0 top-0 w-full h-full">
            <Dashboard
              uppy={uppy}
              id="file-manager-uploader"
              showProgressDetails
              hideUploadButton
              hideRetryButton
              hidePauseResumeButton
              hideCancelButton
              hideProgressAfterFinish
              height={36}
            />
          </div>
        </div>
      </div>
    </div>
  );
});
