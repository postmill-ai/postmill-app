import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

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

const heldLocks = new Set<string>();
const acquireLock = vi.fn((owner: string) => {
  heldLocks.add(owner);
});
const releaseLock = vi.fn((owner: string) => {
  heldLocks.delete(owner);
});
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
  const modal = render(<>{config.children(vi.fn())}</>);
  return { config, modal };
};

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const imageResponse = (id: string) =>
  ({
    ok: true,
    status: 200,
    json: async () => ({ id, path: `/${id}.png` }),
  }) as Response;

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
  heldLocks.clear();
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
    // The composer lock is acquired and released for this modal only.
    expect(acquireLock).toHaveBeenCalledWith(expect.any(String));
    expect(releaseLock).toHaveBeenLastCalledWith(expect.any(String));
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

describe('AiImage lock ownership across modal replacements', () => {
  it('keeps a replacement operation locked when a deferred request at the same position settles', async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    fetchMock
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const { config, modal } = await openImageModal();
    await submitPrompt();

    const firstOwner = acquireLock.mock.calls[0][0];
    expect(heldLocks.has(firstOwner)).toBe(true);

    // Close the old modal, then mount a replacement at the same tree position.
    modal.rerender(<>{null}</>);
    modal.rerender(<>{config.children(vi.fn())}</>);
    await submitPrompt();

    const secondOwner = acquireLock.mock.calls[1][0];
    expect(secondOwner).not.toBe(firstOwner);
    expect(heldLocks.has(secondOwner)).toBe(true);

    await act(async () => {
      first.resolve(imageResponse('first'));
      await first.promise;
    });
    await waitFor(() => expect(releaseLock).toHaveBeenCalledWith(firstOwner));

    // The old request settled, but the replacement request is still in flight.
    expect(heldLocks.has(secondOwner)).toBe(true);

    await act(async () => {
      second.resolve(imageResponse('second'));
      await second.promise;
    });
    await waitFor(() => expect(releaseLock).toHaveBeenCalledWith(secondOwner));
    expect(heldLocks.size).toBe(0);
  });
});

describe('AiImage style selection', () => {
  it('renders style choices as focusable buttons that update the selected style', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'file-1', path: '/uploads/image.png' }),
    } as Response);
    await openImageModal();

    const realistic = screen.getByRole('button', { name: 'Realistic' });
    const cartoon = screen.getByRole('button', { name: 'Cartoon' });
    expect(realistic.getAttribute('aria-pressed')).toBe('true');
    expect(cartoon.getAttribute('aria-pressed')).toBe('false');

    cartoon.focus();
    expect(document.activeElement).toBe(cartoon);
    fireEvent.click(cartoon);
    expect(realistic.getAttribute('aria-pressed')).toBe('false');
    expect(cartoon.getAttribute('aria-pressed')).toBe('true');

    await submitPrompt();

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const request = fetchMock.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(request.body as string).prompt).toContain('Cartoon');
  });
});
