import React from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';

const hoisted = vi.hoisted(() => ({
  uploaderProps: undefined as
    | {
        onUploadSuccess: (files: { id: string; folderId?: string | null }[]) => void;
      }
    | undefined,
}));

vi.mock('@uppy/react', () => ({ Dashboard: () => null }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/files/new.uploader', () => ({
  useUppyUploader: (props: typeof hoisted.uploaderProps) => {
    hoisted.uploaderProps = props;
    return {
      addFile: vi.fn(),
    };
  },
}));

import { FileUploader } from './file-uploader';

beforeEach(() => {
  hoisted.uploaderProps = undefined;
});

describe('FileUploader', () => {
  it('hands the saved rows to the host on completion', async () => {
    const onUploadComplete = vi.fn();
    render(<FileUploader folderId="folder-7" onUploadComplete={onUploadComplete} />);

    expect(screen.getByText('Upload')).toBeTruthy();
    const saved = [{ id: 'file-1', folderId: 'folder-7' }];
    await act(async () => {
      hoisted.uploaderProps!.onUploadSuccess(saved);
    });

    expect(onUploadComplete).toHaveBeenCalledWith(saved);
  });
});
