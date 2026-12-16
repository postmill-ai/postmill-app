import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import {
  act,
  render,
  screen,
  fireEvent,
  cleanup,
  waitFor,
} from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_key: string, fallback: string, vars?: Record<string, unknown>) =>
      vars
        ? fallback.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(vars[k]))
        : fallback,
}));

const toastShow = vi.fn();
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: toastShow }),
}));

const fetchMock = vi.fn();
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

const beginPendingOperation = vi.fn();
const endPendingOperation = vi.fn();
vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (
    selector: (state: {
      beginPendingOperation: typeof beginPendingOperation;
      endPendingOperation: typeof endPendingOperation;
    }) => unknown
  ) => selector({ beginPendingOperation, endPendingOperation }),
}));

const openModal = vi.fn();
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal }),
}));

import { AiVideo } from './ai.video';

type ModalConfig = {
  title: string;
  children: (close: () => void) => React.ReactNode;
};

const openVideoModal = async () => {
  render(<AiVideo value="" onChange={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'AI Video' }));
  await waitFor(() => expect(openModal).toHaveBeenCalledTimes(1));
  const config = openModal.mock.calls[0][0] as ModalConfig;
  const modal = render(<>{config.children(vi.fn())}</>);
  return { config, modal };
};

const submitPrompt = async () => {
  fireEvent.change(
    screen.getByPlaceholderText('Describe the video you want to generate...'),
    { target: { value: 'a cat' } }
  );
  fireEvent.click(screen.getByText('Generate'));
};

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const errorResponse = (status: number) =>
  ({ ok: false, status, json: async () => ({ error: 'failed' }) }) as Response;

beforeEach(() => {
  toastShow.mockClear();
  fetchMock.mockReset();
  openModal.mockClear();
  beginPendingOperation.mockClear();
  endPendingOperation.mockClear();
});

afterEach(cleanup);

describe('AiVideo lock ownership across modal replacements', () => {
  it('keeps a replacement operation locked when a deferred request at the same position settles', async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    fetchMock
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const { config, modal } = await openVideoModal();
    await submitPrompt();

    const firstId = beginPendingOperation.mock.calls[0][0];

    // Close the old modal, then mount a replacement at the same tree position.
    modal.rerender(<>{null}</>);
    modal.rerender(<>{config.children(vi.fn())}</>);
    await submitPrompt();

    const secondId = beginPendingOperation.mock.calls[1][0];
    expect(secondId).not.toBe(firstId);

    await act(async () => {
      first.resolve(errorResponse(500));
      await first.promise;
    });
    await waitFor(() => expect(endPendingOperation).toHaveBeenCalledWith(firstId));
    expect(endPendingOperation).not.toHaveBeenCalledWith(secondId);

    await act(async () => {
      second.resolve(errorResponse(500));
      await second.promise;
    });
    await waitFor(() => expect(endPendingOperation).toHaveBeenCalledWith(secondId));
  });
});
