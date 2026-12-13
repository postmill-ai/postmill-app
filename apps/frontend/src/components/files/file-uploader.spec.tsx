import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, act } from '@testing-library/react';

const { mockUploaderProps } = vi.hoisted(() => ({
  mockUploaderProps: { current: null as any },
}));

vi.mock('@postmill-ai/frontend/components/files/new.uploader', () => ({
  useUppyUploader: (props: any) => {
    mockUploaderProps.current = props;
    return { id: 'uppy' };
  },
}));

vi.mock('@uppy/react', () => ({
  Dashboard: () => <div />,
}));

vi.mock('@postmill-ai/helpers/upload-limits.client', () => ({
  UPLOAD_ALLOWED_MIME_TYPES: new Set(['image/png']),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

import { FileUploader } from './file-uploader';

beforeEach(() => {
  mockUploaderProps.current = null;
});

describe('FileUploader completion contract', () => {
  it('hands the saved rows (with their destination folder) to the host', async () => {
    const onUploadComplete = vi.fn();
    render(
      <FileUploader folderId="folder-b" onUploadComplete={onUploadComplete} />
    );

    const saved = [
      { id: 'file-1', folderId: 'folder-a' },
      { id: 'file-2', folderId: 'folder-a' },
    ];
    await act(async () => {
      await mockUploaderProps.current.onUploadSuccess(saved);
    });

    expect(onUploadComplete).toHaveBeenCalledWith(saved);
  });
});
