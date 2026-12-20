import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';

const uppyProps = vi.hoisted(() => ({
  current: null as any,
  addFile: vi.fn(),
}));

const mockFetch = vi.fn();
const mockMutate = vi.fn();

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));
vi.mock('swr', async (importOriginal) => ({
  ...(await importOriginal<typeof import('swr')>()),
  useSWRConfig: () => ({ mutate: mockMutate }),
}));
vi.mock('@postmill-ai/frontend/components/files/new.uploader', () => ({
  useUppyUploader: (props: any) => {
    uppyProps.current = props;
    return { addFile: uppyProps.addFile };
  },
}));
vi.mock('@uppy/react', () => ({
  Dashboard: () => <div data-testid="dashboard" />,
}));
vi.mock('@postmill-ai/frontend/components/ui/icons', () => ({
  PlusIcon: () => <span data-testid="plus-icon" />,
}));

import { FileUploader, type FileUploaderHandle } from './file-uploader';

beforeEach(() => {
  uppyProps.current = null;
  uppyProps.addFile.mockReset();
  mockFetch.mockReset();
  mockMutate.mockReset();
  mockFetch.mockResolvedValue({ ok: true });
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
    expect(uppyProps.current.hostReportsUploadComplete).toBe(true);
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

  it('records the durable upload notice when a late save skips the host callback', async () => {
    const onUploadComplete = vi.fn();
    render(
      <FileUploader folderId="folder-b" onUploadComplete={onUploadComplete} />
    );

    uppyProps.current.onLateSavedMedia([
      { id: 'file-1', folderId: 'folder-a' },
      { id: 'file-2', folderId: 'folder-a' },
    ]);

    await waitFor(() =>
      expect(
        mockFetch.mock.calls.some(
          ([url]) => url === '/notifications/upload-complete'
        )
      ).toBe(true)
    );
    const call = mockFetch.mock.calls.find(
      ([url]) => url === '/notifications/upload-complete'
    );
    expect(call?.[1]).toMatchObject({ method: 'POST' });
    expect(JSON.parse(call?.[1].body)).toEqual({
      destinations: [{ folderId: 'folder-a', fileCount: 2 }],
    });
    expect(onUploadComplete).not.toHaveBeenCalled();
  });

  it('opens its file picker through the imperative handle', () => {
    const ref = React.createRef<FileUploaderHandle>();
    render(<FileUploader ref={ref} folderId={null} onUploadComplete={vi.fn()} />);

    const input = screen.getByRole('button', { name: /Upload/ }).parentElement!
      .querySelector('input[type="file"]') as HTMLInputElement;
    const click = vi.spyOn(input, 'click').mockImplementation(() => {});
    act(() => ref.current?.open());

    expect(click).toHaveBeenCalledTimes(1);
    click.mockRestore();
  });

  it('adds every chosen file to the uploader from the hidden input', () => {
    render(<FileUploader folderId={null} onUploadComplete={vi.fn()} />);

    const input = screen.getByRole('button', { name: /Upload/ }).parentElement!
      .querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(['x'], 'x.png', { type: 'image/png' });
    // `files` is read-only in jsdom, so stub the FileList shape React reads.
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    fireEvent.change(input);

    expect(uppyProps.addFile).toHaveBeenCalledWith(file);
  });
});
