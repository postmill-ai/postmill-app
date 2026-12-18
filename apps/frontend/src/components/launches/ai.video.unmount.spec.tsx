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

import { AiVideo } from './ai.video';

type ModalConfig = { title: string; children: (close: () => void) => React.ReactNode };

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const errorResponse = (status: number, body: unknown = { error: 'failed' }) =>
  ({
    ok: false,
    status,
    clone: () => ({ json: async () => body }) as Response,
    json: async () => body,
  }) as Response;

beforeEach(() => {
  toastShow.mockClear();
  fetchMock.mockReset();
  openModal.mockClear();
  acquireLock.mockClear();
  releaseLock.mockClear();
});

afterEach(cleanup);

describe('AiVideo lock lifetime across modal close', () => {
  it('keeps the composer locked and loading until the generation request settles', async () => {
    const request = deferred<Response>();
    fetchMock.mockReturnValueOnce(request.promise);

    render(<AiVideo value="" onChange={vi.fn()} />);
    fireEvent.click(screen.getByText('AI Video'));
    await waitFor(() => expect(openModal).toHaveBeenCalledTimes(1));
    const config = openModal.mock.calls[0][0] as ModalConfig;
    const modal = render(<>{config.children(vi.fn())}</>);

    fireEvent.change(
      screen.getByPlaceholderText('Describe the video you want to generate...'),
      { target: { value: 'a cat' } }
    );
    fireEvent.click(screen.getByText('Generate'));

    expect(acquireLock).toHaveBeenCalledWith(expect.any(String));
    expect(releaseLock).not.toHaveBeenCalled();
    expect(screen.getByText('AI Video').parentElement?.className).toContain('invisible');

    // close() unmounts the modal while POST /media/generate-video is in flight.
    modal.rerender(<>{null}</>);

    expect(releaseLock).not.toHaveBeenCalled();
    expect(screen.getByText('AI Video').parentElement?.className).toContain('invisible');

    await act(async () => {
      request.resolve(errorResponse(500));
      await request.promise;
    });

    await waitFor(() =>
      expect(releaseLock).toHaveBeenCalledWith(acquireLock.mock.calls[0][0])
    );
    await waitFor(() =>
      expect(screen.getByText('AI Video').parentElement?.className).not.toContain('invisible')
    );
  });
});
