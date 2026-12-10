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
