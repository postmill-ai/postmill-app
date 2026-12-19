import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockFetch } = vi.hoisted(() => ({ mockFetch: vi.fn() }));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));
vi.mock('@postmill-ai/helpers/utils/timer', () => ({
  timer: () => Promise.resolve(),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/layout/loading', () => ({
  LoadingComponent: () => <div data-testid="spinner" />,
}));

import { FinishTrial } from './finish.trial';

const response = (ok: boolean, status: number, body: unknown = {}) => ({
  ok,
  status,
  json: vi.fn().mockResolvedValue(body),
});

const FALLBACK = 'An unexpected error occurred. Please try again.';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('FinishTrial', () => {
  it('shows the translated fallback for a 5xx and never polls', async () => {
    mockFetch.mockResolvedValue(
      response(false, 500, { statusCode: 500, message: 'Internal server error' })
    );

    render(<FinishTrial close={vi.fn()} />);

    await waitFor(() => expect(screen.getByText(FALLBACK)).toBeTruthy());
    expect(screen.queryByText('Internal server error')).toBeNull();
    expect(screen.queryByTestId('spinner')).toBeNull();
    expect(
      mockFetch.mock.calls.some(([url]) => url === '/billing/is-trial-finished')
    ).toBe(false);
  });

  it('shows the server message for a 4xx', async () => {
    mockFetch.mockResolvedValue(
      response(false, 400, {
        statusCode: 400,
        message: 'No payment customer found for this organization',
      })
    );

    render(<FinishTrial close={vi.fn()} />);

    await waitFor(() =>
      expect(
        screen.getByText('No payment customer found for this organization')
      ).toBeTruthy()
    );
    expect(screen.queryByTestId('spinner')).toBeNull();
    expect(
      mockFetch.mock.calls.some(([url]) => url === '/billing/is-trial-finished')
    ).toBe(false);
  });

  it('shows the retry UI and stops polling when the status poll returns a 500', async () => {
    let finishCalls = 0;
    let polls = 0;
    mockFetch.mockImplementation(async (url: string) => {
      if (url === '/billing/finish-trial') {
        finishCalls += 1;
        return response(true, 200, { finish: true });
      }
      if (url === '/billing/is-trial-finished') {
        polls += 1;
        return polls === 1
          ? response(false, 500, { message: 'Internal server error' })
          : response(true, 200, { finished: true });
      }
      throw new Error(`unexpected url ${url}`);
    });

    render(<FinishTrial close={vi.fn()} />);

    await waitFor(() => expect(screen.getByText(FALLBACK)).toBeTruthy());
    expect(screen.queryByTestId('spinner')).toBeNull();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(finishCalls).toBe(1);
    expect(polls).toBe(1);

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    await waitFor(() =>
      expect(
        screen.getByText(
          'You trial has been successfully finished and you have been charged.'
        )
      ).toBeTruthy()
    );
    expect(finishCalls).toBe(2);
    expect(polls).toBe(2);
  });

  it('retries after a failure and shows success once the poll reports finished', async () => {
    let finishCalls = 0;
    let polls = 0;
    mockFetch.mockImplementation(async (url: string) => {
      if (url === '/billing/finish-trial') {
        finishCalls += 1;
        return finishCalls === 1
          ? response(false, 500, { message: 'Internal server error' })
          : response(true, 200, { finish: true });
      }
      if (url === '/billing/is-trial-finished') {
        polls += 1;
        return response(true, 200, { finished: polls >= 2 });
      }
      throw new Error(`unexpected url ${url}`);
    });

    render(<FinishTrial close={vi.fn()} />);

    await waitFor(() => expect(screen.getByText(FALLBACK)).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    await waitFor(() =>
      expect(
        screen.getByText(
          'You trial has been successfully finished and you have been charged.'
        )
      ).toBeTruthy()
    );
    expect(finishCalls).toBe(2);
    expect(polls).toBe(2);
  });
});
