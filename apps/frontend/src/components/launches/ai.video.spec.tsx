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

import { AiVideo } from './ai.video';

type ModalConfig = { title: string; children: (close: () => void) => React.ReactNode };

const openVideoModal = async () => {
  render(<AiVideo value="" onChange={vi.fn()} />);
  fireEvent.click(screen.getByText('AI Video'));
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
  heldLocks.clear();
});

afterEach(cleanup);

describe('AiVideo budget refusals', () => {
  it.each(['org_budget_exceeded', 'provider_budget_exceeded'])(
    'shows localized budget copy with an Open settings link for %s',
    async (reason) => {
      fetchMock.mockResolvedValue(
        errorResponse(429, {
          statusCode: 429,
          error: 'BudgetExceeded',
          message: reason,
        })
      );

      await openVideoModal();
      await submitPrompt();

      await waitFor(() =>
        expect(toastShow).toHaveBeenCalledWith(
          'AI budget exceeded — contact your admin to increase limits.',
          'warning',
          '/settings/ai/llm-providers',
          'Open settings'
        )
      );
      expect(toastShow).not.toHaveBeenCalledWith('BudgetExceeded', 'warning');
      expect(toastShow).not.toHaveBeenCalledWith(reason, 'warning');
    }
  );
});

describe('AiVideo lock ownership across modal replacements', () => {
  it('keeps a replacement operation locked when a deferred request at the same position settles', async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    fetchMock
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const { config, modal } = await openVideoModal();
    await submitPrompt();

    const firstOwner = acquireLock.mock.calls[0][0];
    expect(heldLocks.has(firstOwner)).toBe(true);

    // close() unmounts the old modal while its request is still in flight.
    modal.rerender(<>{null}</>);
    modal.rerender(<>{config.children(vi.fn())}</>);
    await submitPrompt();

    const secondOwner = acquireLock.mock.calls[1][0];
    expect(secondOwner).not.toBe(firstOwner);
    expect(heldLocks.has(secondOwner)).toBe(true);

    await act(async () => {
      first.resolve(errorResponse(500));
      await first.promise;
    });
    await waitFor(() => expect(releaseLock).toHaveBeenCalledWith(firstOwner));
    await waitFor(() => expect(toastShow).toHaveBeenCalledWith('failed', 'warning'));

    // The old request settled, but the replacement request is still in flight.
    expect(heldLocks.has(secondOwner)).toBe(true);

    await act(async () => {
      second.resolve(errorResponse(500));
      await second.promise;
    });
    await waitFor(() => expect(releaseLock).toHaveBeenCalledWith(secondOwner));
    expect(heldLocks.size).toBe(0);
  });
});
