import React from 'react';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MergeEditor } from './merge-editor';
import { useReplicateStore } from './replicate.store';

const fetchMock = vi.hoisted(() => vi.fn());
const picker = vi.hoisted(() => ({ config: null as any }));
const show = vi.hoisted(() => vi.fn());

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_key: string, fallback: string, vars?: Record<string, unknown>) =>
      vars ? fallback.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(vars[k])) : fallback,
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: vi.fn(), openConfirmModal: vi.fn() }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show }),
}));
vi.mock('@postmill-ai/frontend/components/media-tools/use-media-picker', () => ({
  useMediaPicker: (config: any) => {
    picker.config = config;
    return { open: vi.fn(), element: null as null };
  },
}));
vi.mock('./players/video-player', () => ({ VideoPlayer: (): null => null }));

const renderEditor = () => render(<MergeEditor />);

const addClip = (fileId: string) =>
  act(() => picker.config.onSelect({ type: 'video', fileId }));

describe('MergeEditor', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    show.mockClear();
    useReplicateStore.setState({ saveFolderId: 'folder-1' });
  });

  afterEach(() => {
    cleanup();
  });

  it('shows the localized rate-limit notice when Merge is throttled', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 429,
      json: async () => ({ statusCode: 429, message: 'ThrottlerException: Too Many Requests' }),
    });
    renderEditor();
    addClip('file-1');
    fireEvent.click(screen.getByRole('button', { name: 'Merge' }));

    const error = await screen.findByText(/too many requests/i);
    expect(error.textContent).toMatch(/too many requests/i);
    expect(error.textContent).not.toContain('ThrottlerException');
  });

  it('keeps a specific 429 reason instead of the generic notice', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 429,
      json: async () => ({ statusCode: 429, message: 'Merge provider is rate limited' }),
    });
    renderEditor();
    addClip('file-1');
    fireEvent.click(screen.getByRole('button', { name: 'Merge' }));

    expect((await screen.findByText('Merge provider is rate limited')).textContent).toBe(
      'Merge provider is rate limited'
    );
  });
});
