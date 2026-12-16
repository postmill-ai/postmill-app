import { render, screen } from '@testing-library/react';
import { SWRConfig } from 'swr';
import type { NotificationPreferences } from './notification-preferences.panel';

const mockFetchFn = vi.fn();
const mockToasterShow = vi.fn();
const mockT = vi.fn((_key: string, fallback?: string) => fallback ?? _key);

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetchFn,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockToasterShow }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => mockT,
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

const CHANNEL_LABELS = ['Email', 'Push', 'In-app'];

const categories = Object.fromEntries(
  CATEGORY_LABELS.map(([key]) => [key, { email: true, push: false, inApp: true }])
);

const preferences: NotificationPreferences = {
  masters: { email: true, push: true, inApp: true },
  categories,
  digestFrequency: 'instant',
};

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
    {children}
  </SWRConfig>
);

beforeEach(() => {
  vi.clearAllMocks();
  mockFetchFn.mockResolvedValue({ ok: true, json: async () => preferences });
});

describe('NotificationPreferencesPanel accessibility', () => {
  it('gives every master and category switch a unique accessible name', async () => {
    const { NotificationPreferencesPanel } = await import(
      './notification-preferences.panel'
    );
    render(<NotificationPreferencesPanel />, { wrapper });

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
    const { NotificationPreferencesPanel } = await import(
      './notification-preferences.panel'
    );
    render(<NotificationPreferencesPanel />, { wrapper });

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
