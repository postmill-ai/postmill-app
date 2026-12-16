import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';

const uppyProps = vi.hoisted(() => ({ current: null as any }));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/files/new.uploader', () => ({
  useUppyUploader: (props: any) => {
    uppyProps.current = props;
    return {};
  },
}));
vi.mock('@uppy/react', () => ({
  Dashboard: () => <div data-testid="dashboard" />,
}));
vi.mock('@postmill-ai/frontend/components/ui/icons', () => ({
  PlusIcon: () => <span data-testid="plus-icon" />,
}));

import { FileUploader } from './file-uploader';

beforeEach(() => {
  uppyProps.current = null;
  cleanup();
});

describe('FileUploader', () => {
  it('hands the saved rows to onUploadComplete', async () => {
    const onUploadComplete = vi.fn();
    render(
      <FileUploader
        folderId="d1"
        onUploadComplete={onUploadComplete}
      />
    );

    expect(screen.getByTestId('dashboard')).toBeTruthy();
    const rows = [{ id: 'f1', folderId: 'd1' }];
    uppyProps.current.onUploadSuccess(rows);

    await waitFor(() => expect(onUploadComplete).toHaveBeenCalledWith(rows));
  });

  it('passes the saved rows with their destination folder to the host', async () => {
    const onUploadComplete = vi.fn();
    render(
      <FileUploader folderId="folder-b" onUploadComplete={onUploadComplete} />
    );

    const saved = [
      { id: 'file-1', folderId: 'folder-a' },
      { id: 'file-2', folderId: 'folder-a' },
    ];
    uppyProps.current.onUploadSuccess(saved);

    await waitFor(() => expect(onUploadComplete).toHaveBeenCalledWith(saved));
  });

  it('passes an empty list when the batch returned no rows', async () => {
    const onUploadComplete = vi.fn();
    render(<FileUploader folderId={null} onUploadComplete={onUploadComplete} />);

    uppyProps.current.onUploadSuccess(undefined);

    await waitFor(() => expect(onUploadComplete).toHaveBeenCalledWith([]));
  });
});
