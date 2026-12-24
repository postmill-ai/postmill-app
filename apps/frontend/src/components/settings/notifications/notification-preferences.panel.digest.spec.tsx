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

const categories = Object.fromEntries(
  [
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
  ].map((key) => [key, { email: true, push: false, inApp: true }])
) as NotificationPreferences['categories'];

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

describe('NotificationPreferencesPanel digest frequency', () => {
  it('names the digest frequency select from its visible heading', async () => {
    const { NotificationPreferencesPanel } = await import(
      './notification-preferences.panel'
    );
    render(<NotificationPreferencesPanel />, { wrapper });

    await screen.findByRole('heading', { name: 'Notifications' });

    const select = screen.getByRole('combobox', { name: 'Digest' });
    expect(select).toBeDefined();
    expect(select.getAttribute('aria-labelledby')).toBe(
      screen.getByRole('heading', { name: 'Digest' }).id
    );
  });

  it('shows a visible focus ring on the digest frequency select', async () => {
    const { NotificationPreferencesPanel } = await import(
      './notification-preferences.panel'
    );
    render(<NotificationPreferencesPanel />, { wrapper });

    await screen.findByRole('heading', { name: 'Notifications' });

    const select = screen.getByRole('combobox', { name: 'Digest' });
    expect(select.className).toContain('focus-visible:ring-2');
    expect(select.className).toContain('focus-visible:ring-btnPrimary');
    expect(select.className).toContain('focus-visible:ring-offset-2');
    expect(select.className).toContain(
      'focus-visible:ring-offset-newBgColorInner'
    );
  });
});
