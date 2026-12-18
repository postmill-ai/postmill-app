import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import type { FileItem } from './file-manager';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  push: vi.fn(),
  open: vi.fn(),
  show: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => mocks.fetch }));
vi.mock('@postmill-ai/react/helpers/use.media.directory', () => ({
  useMediaDirectory: () => ({ set: (path: string) => path }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({ useToaster: () => ({ show: mocks.show }) }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock('@postmill-ai/frontend/components/media-tools/open-in-designer', () => ({
  openInDesigner: mocks.open,
}));

import { useOpenFileInDesigner } from './use-open-file-in-designer';

const file = (overrides: Partial<FileItem> = {}): FileItem => ({
  id: 'file-1', name: 'logo.png', originalName: 'logo.png', path: '/uploads/logo.png',
  thumbnail: null, alt: null, thumbnailTimestamp: null, fileSize: 10, type: 'image',
  tags: null, description: null, folderId: null, createdAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({ id: 'design-1' }) });
});

describe('useOpenFileInDesigner usage', () => {
  it('records a raw media handoff after preparing Designer navigation', async () => {
    const { result } = renderHook(() => useOpenFileInDesigner());
    await result.current.openFile(file());

    expect(mocks.open).toHaveBeenCalled();
    expect(mocks.fetch).toHaveBeenCalledWith('/files/file-1/usage', expect.objectContaining({
      method: 'POST', body: expect.stringContaining('"action":"open_in_designer"'),
    }));
  });

  it('records a design only after a valid import response', async () => {
    const { result } = renderHook(() => useOpenFileInDesigner());
    await act(async () => {
      await result.current.openFile(file({
        name: 'snapshot.pdesign', path: '/uploads/snapshot.pdesign', type: 'document',
        metadata: { kind: 'design', mode: 'image' },
      }));
    });

    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/media/designer?designId=design-1'));
    expect(mocks.fetch).toHaveBeenNthCalledWith(1, '/media/designs/import-library', expect.anything());
    expect(mocks.fetch).toHaveBeenNthCalledWith(2, '/files/file-1/usage', expect.anything());
  });

  it('does not record an invalid import response', async () => {
    mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({}) });
    const { result } = renderHook(() => useOpenFileInDesigner());
    await act(async () => {
      await result.current.openFile(file({
        name: 'snapshot.pdesign', path: '/uploads/snapshot.pdesign', type: 'document',
        metadata: { kind: 'design', mode: 'image' },
      }));
    });

    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.push).not.toHaveBeenCalled();
    expect(mocks.show).toHaveBeenCalledWith('Failed to open design', 'warning');
  });
});
