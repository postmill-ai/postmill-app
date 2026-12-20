import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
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

const CATEGORY_LABELS: Array<[string, string]> = [
  ['post_published', 'Post published'],
  ['post_failed', 'Post failed'],
  ['channels', 'Channel issues'],
  ['comments', 'Replies'],
  ['budget', 'AI budget'],
  ['media', 'Media jobs'],
  ['announcements', 'Announcements'],
  ['streak', 'Streak reminders'],
  ['agent', 'Agent briefs'],
  ['analytics', 'Analytics alerts'],
];

const CATEGORY_KEYS = CATEGORY_LABELS.map(([key]) => key) as Array<
  NotificationPreferences['categories'] extends Record<infer K, unknown>
    ? K
    : never
>;

const CHANNEL_LABELS = ['Email', 'Push', 'In-app'];

const prefs = (): NotificationPreferences => ({
  masters: { email: true, push: true, inApp: true },
  categories: Object.fromEntries(
    CATEGORY_KEYS.map((category) => [
      category,
      { email: true, push: false, inApp: true },
    ])
  ) as NotificationPreferences['categories'],
  digestFrequency: 'instant',
});

const response = (body: unknown, ok = true) => ({
  ok,
  json: vi.fn(async () => body),
});

type PendingSave = {
  patch: unknown;
  resolve: (value: ReturnType<typeof response>) => void;
};

const renderPanel = () =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <NotificationPreferencesPanel />
    </SWRConfig>
  );

const checkboxes = () =>
  Array.from(
    document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
  );

beforeEach(() => {
  fetchMock.mockReset();
  showMock.mockReset();
});

afterEach(cleanup);

describe('NotificationPreferencesPanel accessibility', () => {
  beforeEach(() => {
    fetchMock.mockResolvedValue(response(prefs()));
  });

  it('gives every master and category switch a unique accessible name', async () => {
    renderPanel();

    await screen.findByRole('heading', { name: 'Notifications' });

    expect(screen.getAllByRole('checkbox')).toHaveLength(
      CHANNEL_LABELS.length + CATEGORY_LABELS.length * CHANNEL_LABELS.length
    );

    // Master switches sit under the "Channels" heading, so their accessible
    // names are scoped to that section and the delivery channel.
    for (const channel of CHANNEL_LABELS) {
      expect(
        screen.getByRole('checkbox', { name: `Channels ${channel}` })
      ).toBeDefined();
    }

    // Category switches pair the category with the delivery channel.
    for (const [, category] of CATEGORY_LABELS) {
      for (const channel of CHANNEL_LABELS) {
        expect(
          screen.getByRole('checkbox', { name: `${category} ${channel}` })
        ).toBeDefined();
      }
    }
  }, 20_000);

  it('shows a visible focus indicator on the rendered switch', async () => {
    renderPanel();

    await screen.findByRole('heading', { name: 'Notifications' });

    for (const checkbox of screen.getAllByRole('checkbox')) {
      const track = checkbox.parentElement?.querySelector('div');
      expect(track).toBeTruthy();
      expect(track?.className).toContain('peer-focus-visible:ring-2');
      expect(track?.className).toContain('peer-focus-visible:ring-btnPrimary');
      expect(track?.className).not.toContain('peer-focus:outline-hidden');
    }
  });
});

describe('NotificationPreferencesPanel concurrent saves', () => {
  it('serializes rapid toggles and keeps the latest choice after an older response', async () => {
    let server = prefs();
    const pending: PendingSave[] = [];
    fetchMock.mockImplementation(
      (url: string, options?: { method?: string; body?: string }) => {
        if (!options || options.method !== 'POST') {
          return Promise.resolve(response(server));
        }
        return new Promise((resolve) => {
          pending.push({ patch: JSON.parse(options.body!), resolve });
        });
      }
    );

    renderPanel();
    await waitFor(() => expect(checkboxes()).toHaveLength(33));

    const emailMaster = checkboxes()[0];
    expect(emailMaster.checked).toBe(true);

    fireEvent.click(emailMaster);
    await waitFor(() => expect(pending).toHaveLength(1));
    expect(pending[0].patch).toEqual({ masters: { email: false } });
    expect(fetchMock).toHaveBeenCalledTimes(2); // initial GET + first POST

    // The user flips it back on while the first save is still in flight. The
    // second request must queue behind the first, not race it.
    fireEvent.click(emailMaster);
    expect(emailMaster.checked).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(pending).toHaveLength(1);

    server = {
      ...server,
      masters: { ...server.masters, email: false },
    };
    await act(async () => {
      pending.shift()!.resolve(response(server));
    });

    await waitFor(() => expect(pending).toHaveLength(1));
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(pending[0].patch).toEqual({ masters: { email: true } });

    server = {
      ...server,
      masters: { ...server.masters, email: true },
    };
    await act(async () => {
      pending.shift()!.resolve(response(server));
    });

    await waitFor(() => expect(emailMaster.checked).toBe(true));
    expect(showMock).toHaveBeenLastCalledWith('Settings Updated', 'success');
  });

  it('sends only the changed category channel', async () => {
    const server = prefs();
    const pending: PendingSave[] = [];
    fetchMock.mockImplementation(
      (url: string, options?: { method?: string; body?: string }) => {
        if (!options || options.method !== 'POST') {
          return Promise.resolve(response(server));
        }
        return new Promise((resolve) => {
          pending.push({ patch: JSON.parse(options.body!), resolve });
        });
      }
    );

    renderPanel();
    await waitFor(() => expect(checkboxes()).toHaveLength(33));

    // Masters occupy the first three checkboxes; the next three are
    // post_published email/push/inApp.
    fireEvent.click(checkboxes()[3]);
    await waitFor(() => expect(pending).toHaveLength(1));

    expect(pending[0].patch).toEqual({
      categories: { post_published: { email: false } },
    });

    await act(async () => {
      pending.shift()!.resolve(
        response({
          ...server,
          categories: {
            ...server.categories,
            post_published: { email: false, push: false, inApp: true },
          },
        })
      );
    });

    await waitFor(() => expect(checkboxes()[3].checked).toBe(false));
  });

  it('rolls optimistic edits back to the persisted state when a save fails', async () => {
    const server = prefs();
    fetchMock.mockImplementation(
      (url: string, options?: { method?: string; body?: string }) => {
        if (!options || options.method !== 'POST') {
          return Promise.resolve(response(server));
        }
        return Promise.resolve(response({}, false));
      }
    );

    renderPanel();
    await waitFor(() => expect(checkboxes()).toHaveLength(33));

    const emailMaster = checkboxes()[0];
    fireEvent.click(emailMaster);
    expect(emailMaster.checked).toBe(false);

    await waitFor(() =>
      expect(showMock).toHaveBeenCalledWith('Failed to save', 'warning')
    );
    await waitFor(() => expect(emailMaster.checked).toBe(true));
  });
});
