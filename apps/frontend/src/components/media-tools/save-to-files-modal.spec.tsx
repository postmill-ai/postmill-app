import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';

const mockToast = vi.fn();
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockToast }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/shared/provider-icon', () => ({ default: (): null => null }));

const mockCloseAll = vi.fn();
const mockOpenModal = vi.fn();
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ closeAll: mockCloseAll, openModal: mockOpenModal }),
}));

const mockFetch = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));

import { SaveToFilesModal } from './save-to-files-modal';

const jsonResponse = (ok: boolean, body: unknown) =>
  ({ ok, json: async () => body, text: async () => JSON.stringify(body) }) as unknown as Response;

const folders = [
  {
    id: 'archive',
    name: 'Archive',
    parentId: null as null,
    children: [] as never[],
    storageProvider: { type: 's3', name: 'S3' },
    _count: { files: 3 },
  },
];

const renderModal = (props: Partial<React.ComponentProps<typeof SaveToFilesModal>> = {}) =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <SaveToFilesModal
        url="https://cdn.example/item.png"
        name="item.png"
        source="magnific"
        type="icon"
        downloadLocation="123"
        {...props}
      />
    </SWRConfig>
  );

beforeEach(() => {
  mockToast.mockReset();
  mockCloseAll.mockReset();
  mockOpenModal.mockReset();
  mockFetch.mockReset();
  mockFetch.mockImplementation(async (input: string) => {
    if (input === '/files/folders') return jsonResponse(true, folders);
    return jsonResponse(true, { id: 'file-1', path: 'file-1.png' });
  });
});

afterEach(() => cleanup());

describe('SaveToFilesModal', () => {
  it('surfaces the actionable backend error when importing into an unmounted folder', async () => {
    mockFetch.mockImplementation(async (input: string) => {
      if (input === '/files/folders') return jsonResponse(true, folders);
      if (input === '/files/import') {
        return jsonResponse(false, {
          statusCode: 400,
          message: 'This folder belongs to an unmounted storage provider. Remount it or move the files first.',
          error: 'Bad Request',
        });
      }
      return jsonResponse(true, {});
    });

    renderModal();
    fireEvent.click(await screen.findByText('Archive'));
    fireEvent.click(screen.getByText('Save File'));

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        'This folder belongs to an unmounted storage provider. Remount it or move the files first.',
        'warning'
      )
    );
    const importCall = mockFetch.mock.calls.find(([url]) => url === '/files/import');
    expect(importCall).toBeDefined();
    expect(JSON.parse(importCall![1].body)).toMatchObject({ folderId: 'archive' });
    expect(mockCloseAll).not.toHaveBeenCalled();
  });

  it('surfaces an actionable error from the blob upload path too', async () => {
    mockFetch.mockImplementation(async (input: string) => {
      if (input === '/files/folders') return jsonResponse(true, folders);
      if (input === '/files/upload-simple') {
        return jsonResponse(false, {
          statusCode: 400,
          message: 'This folder belongs to an unmounted storage provider. Remount it or move the files first.',
          error: 'Bad Request',
        });
      }
      return jsonResponse(true, {});
    });

    renderModal({ uploadBlob: async () => new Blob(['png'], { type: 'image/png' }) });
    fireEvent.click(await screen.findByText('Archive'));
    fireEvent.click(screen.getByText('Save File'));

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        'This folder belongs to an unmounted storage provider. Remount it or move the files first.',
        'warning'
      )
    );
  });

  it('falls back to the generic message when the failure body has no usable error', async () => {
    mockFetch.mockImplementation(async (input: string) => {
      if (input === '/files/folders') return jsonResponse(true, folders);
      if (input === '/files/import') {
        return {
          ok: false,
          json: async () => {
            throw new Error('not json');
          },
          text: async () => '',
        } as unknown as Response;
      }
      return jsonResponse(true, {});
    });

    renderModal();
    fireEvent.click(screen.getByText('Save File'));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('Failed to save file', 'warning'));
  });
});
