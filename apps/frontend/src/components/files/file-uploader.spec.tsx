import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, fireEvent, screen } from '@testing-library/react';

const captured = vi.hoisted(() => ({
  props: undefined as
    | undefined
    | {
        folderId?: string | null;
        onUploadSuccess: (files: { id?: string; folderId?: string | null }[]) => void;
      },
  addFile: vi.fn(),
}));

vi.mock('@postmill-ai/frontend/components/files/new.uploader', () => ({
  useUppyUploader: (props: {
    folderId?: string | null;
    onUploadSuccess: (files: { id?: string; folderId?: string | null }[]) => void;
  }) => {
    captured.props = props;
    return { addFile: captured.addFile };
  },
}));
vi.mock('@uppy/react', () => ({
  Dashboard: () => <div data-testid="dashboard" />,
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

import { FileUploader } from './file-uploader';

beforeEach(() => {
  captured.props = undefined;
  captured.addFile.mockReset();
});
afterEach(cleanup);

describe('FileUploader completion', () => {
  it('hands the saved rows to its host instead of a bare signal', () => {
    const onUploadComplete = vi.fn();
    render(<FileUploader folderId="d1" onUploadComplete={onUploadComplete} />);

    // The upload is filed into the folder that was open when the file was
    // added, so the host needs the rows to say where they landed.
    expect(captured.props?.folderId).toBe('d1');

    const rows = [{ id: 'f1', folderId: 'd1' }];
    captured.props!.onUploadSuccess(rows);

    expect(onUploadComplete).toHaveBeenCalledTimes(1);
    expect(onUploadComplete).toHaveBeenCalledWith(rows);
  });

  it('completes with an empty batch when the uploader reports none', () => {
    const onUploadComplete = vi.fn();
    render(<FileUploader folderId={null} onUploadComplete={onUploadComplete} />);

    captured.props!.onUploadSuccess(undefined as unknown as []);

    expect(onUploadComplete).toHaveBeenCalledWith([]);
  });

  it('adds every chosen file to the uploader from the hidden input', () => {
    render(<FileUploader folderId={null} onUploadComplete={vi.fn()} />);

    const input = screen.getByRole('button', { name: /Upload/ }).parentElement!
      .querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(['x'], 'x.png', { type: 'image/png' });
    // `files` is read-only in jsdom, so stub the FileList shape React reads.
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    fireEvent.change(input);

    expect(captured.addFile).toHaveBeenCalledWith(file);
  });
});
