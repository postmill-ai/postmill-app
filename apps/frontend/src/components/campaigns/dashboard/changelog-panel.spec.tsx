import React from 'react';
import { render, screen } from '@testing-library/react';
import dayjs from 'dayjs';
import 'dayjs/locale/de';
import i18next from 'i18next';
import { ChangelogPanel } from './changelog-panel';

const mockT = (_key: string, fallback: string, params?: Record<string, any>) =>
  Object.entries(params || {})
    .filter(([key]) => key !== 'interpolation')
    .reduce((text, [key, value]) => {
      const raw = String(value);
      const escaped =
        params?.interpolation?.escapeValue === false
          ? raw
          : raw.replaceAll('&', '&amp;').replaceAll("'", '&#39;').replaceAll('/', '&#x2F;');
      return text.replaceAll(`{{${key}}}`, escaped);
    }, fallback);

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => mockT,
}));

const log = (overrides: Record<string, any>) => ({
  id: 'log-1',
  action: 'campaign.item.add',
  details: JSON.stringify({ itemName: 'Spring/Summer' }),
  createdAt: new Date('2026-01-02T03:04:05Z').toISOString(),
  user: { name: "O'Brien & Co" },
  ...overrides,
});

describe('ChangelogPanel', () => {
  it('uses the translated teammate fallback instead of an email or user id', () => {
    render(
      <ChangelogPanel
        logs={[log({ user: { name: null, email: 'private@example.com' }, userId: 'user-1' })]}
      />
    );

    expect(screen.getByText('Team member added this campaign to Spring/Summer')).toBeTruthy();
    expect(screen.queryByText(/private@example.com|user-1/)).toBeNull();
  });

  it('renders interpolated user and item text literally instead of HTML entities', () => {
    render(<ChangelogPanel logs={[log({})]} />);

    expect(screen.getByText("O'Brien & Co added this campaign to Spring/Summer")).toBeTruthy();
    expect(screen.queryByText(/&amp;|&#39;|&#x2F;/)).toBeNull();
  });

  it('renders relative activity dates in the selected UI language', () => {
    const originalLanguage = i18next.resolvedLanguage;
    dayjs.locale('en');
    i18next.resolvedLanguage = 'de';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-02T03:09:05Z'));

    try {
      render(<ChangelogPanel logs={[log({})]} />);

      expect(screen.getByText('vor 5 Minuten')).toBeTruthy();
      expect(dayjs.locale()).toBe('en');
    } finally {
      vi.useRealTimers();
      dayjs.locale('en');
      i18next.resolvedLanguage = originalLanguage;
    }
  });
});

describe('ChangelogPanel full date localization', () => {
  const originalLanguage = i18next.resolvedLanguage;

  beforeEach(() => {
    // The tooltip must not depend on the global Dayjs locale, which the app only
    // sets when the calendar has been visited.
    dayjs.locale('en');
    i18next.resolvedLanguage = 'de';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-09T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    dayjs.locale('en');
    i18next.resolvedLanguage = originalLanguage;
  });

  it('renders the tooltip date in the selected UI language', () => {
    // Use a local wall time so the activity date is March 7 in every host zone;
    // the tooltip intentionally renders true instants in local time.
    const createdAt = new Date(2026, 2, 7, 12).toISOString();
    render(<ChangelogPanel logs={[log({ createdAt })]} />);

    expect(screen.getByTitle(/7\. März 2026/)).toBeTruthy();
    expect(screen.queryByTitle(/Mar 7, 2026/)).toBeNull();
    expect(dayjs.locale()).toBe('en');
  });
});
