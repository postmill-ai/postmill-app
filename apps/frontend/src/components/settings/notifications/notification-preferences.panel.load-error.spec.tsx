import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NotificationPreferences,
  NotificationPreferencesPanel,
} from './notification-preferences.panel';

const fetchMock = vi.fn();
const showMock = vi.fn();

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: showMock }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

const CATEGORY_KEYS = [
  'post_published',
  'post_failed',
  'channels',
  'comments',
  'budget',
  'media',
  'announcements',
  'streak',
  'agent',
  'analytics',
] as const;

const prefs = (): NotificationPreferences => ({
  masters: { email: true, push: true, inApp: true },
  categories: Object.fromEntries(
    CATEGORY_KEYS.map((category) => [category, { email: true, push: false, inApp: true }])
  ) as NotificationPreferences['categories'],
  digestFrequency: 'instant',
});

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <SWRConfig
    value={{
      provider: () => new Map(),
      dedupingInterval: 0,
      shouldRetryOnError: false,
    }}
  >
    {children}
  </SWRConfig>
);

beforeEach(() => {
  fetchMock.mockReset();
  showMock.mockReset();
});

afterEach(cleanup);

describe('NotificationPreferencesPanel initial load failures', () => {
  it('shows the loading state while the first request is unresolved, then the error UI once it fails', async () => {
    let finishInitial!: (value: unknown) => void;
    fetchMock.mockReturnValue(
      new Promise((resolve) => {
        finishInitial = resolve;
      })
    );

    render(<NotificationPreferencesPanel />, { wrapper });

    expect(await screen.findByText('Loading')).toBeTruthy();

    await act(async () => {
      finishInitial({ ok: false, json: async () => ({}) });
    });

    expect(await screen.findByText('Failed to load preferences')).toBeTruthy();
    expect(screen.queryByText('Loading')).toBeNull();
  });

  it('retries from the error UI and renders the preferences when the request succeeds', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, json: async () => ({}) });

    render(<NotificationPreferencesPanel />, { wrapper });

    const retry = await screen.findByRole('button', { name: 'Try again' });
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => prefs() });
    fireEvent.click(retry);

    await waitFor(() =>
      expect(document.querySelectorAll('input[type="checkbox"]')).toHaveLength(33)
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenLastCalledWith('/notifications/preferences');
  });
});
