import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_key: string, fallback: string, vars?: Record<string, unknown>) =>
      vars ? fallback.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(vars[k])) : fallback,
}));

const toastShow = vi.fn();
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: toastShow }),
}));

const fetchMock = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

const acquireLock = vi.fn();
const releaseLock = vi.fn();
vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (
    selector: (state: {
      acquireLock: typeof acquireLock;
      releaseLock: typeof releaseLock;
    }) => unknown
  ) => selector({ acquireLock, releaseLock }),
}));

const openModal = vi.fn();
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal }),
}));

import { AiImage } from './ai.image';

type ModalConfig = { title: string; children: (close: () => void) => React.ReactNode };

const openImageModal = async () => {
  render(<AiImage value="" onChange={vi.fn()} />);
  fireEvent.click(screen.getByText('AI Image'));
  await waitFor(() => expect(openModal).toHaveBeenCalledTimes(1));
  const config = openModal.mock.calls[0][0] as ModalConfig;
  render(<>{config.children(vi.fn())}</>);
};

const submitPrompt = async () => {
  fireEvent.change(
    screen.getByPlaceholderText('Describe the image you want to generate'),
    { target: { value: 'a cat' } }
  );
  fireEvent.click(screen.getByText('Generate'));
};

const errorResponse = (status: number) =>
  ({ ok: false, status, json: async () => ({ message: 'storage' }) }) as Response;

beforeEach(() => {
  toastShow.mockClear();
  fetchMock.mockReset();
  openModal.mockClear();
  acquireLock.mockClear();
  releaseLock.mockClear();
});

afterEach(cleanup);

describe('AiImage generation failures', () => {
  it('reports a storage-cap 402 as a storage problem instead of a generic failure', async () => {
    fetchMock.mockResolvedValue(errorResponse(402));
    await openImageModal();
    await submitPrompt();

    await waitFor(() =>
      expect(toastShow).toHaveBeenCalledWith(
        'Your storage is full, so the generated image cannot be saved. Free up space or add storage in Billing.',
        'warning'
      )
    );
    // The composer lock is released either way.
    expect(releaseLock).toHaveBeenLastCalledWith(expect.stringMatching(/^ai-image:/));
  });

  it('keeps the generic failure message for any other error status', async () => {
    fetchMock.mockResolvedValue(errorResponse(500));
    await openImageModal();
    await submitPrompt();

    await waitFor(() =>
      expect(toastShow).toHaveBeenCalledWith('Failed to generate image', 'warning')
    );
  });
});
