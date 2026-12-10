import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import dayjs from 'dayjs';
import 'dayjs/locale/de';
import i18next from 'i18next';
import { AnalyticsFreshness } from './analytics-freshness';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_k: string, d: string, vars?: Record<string, unknown>) =>
      vars ? d.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(vars[k])) : d,
}));

const originalLanguage = i18next.resolvedLanguage;

describe('AnalyticsFreshness localization', () => {
  beforeEach(() => {
    // Pin the timezone and the global Dayjs locale so the spec only observes
    // changes the component makes from the selected UI language.
    window.localStorage.setItem('timezone', 'America/Los_Angeles');
    dayjs.locale('en');
    i18next.resolvedLanguage = 'de';
  });

  afterEach(() => {
    window.localStorage.removeItem('timezone');
    dayjs.locale('en');
    i18next.resolvedLanguage = originalLanguage;
  });

  it('formats the exact tooltip in the selected UI language', () => {
    const { container } = render(
      <AnalyticsFreshness lastSyncedAt="2026-03-05T15:04:00Z" />
    );

    const tooltip = container
      .querySelector('[data-tooltip-content]')
      ?.getAttribute('data-tooltip-content');

    expect(tooltip).toBe('5. März 2026 07:04 PST');
    expect(dayjs.locale()).toBe('en');
  });

  it('formats the relative time in the selected UI language', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-05T15:05:00Z'));

    try {
      render(<AnalyticsFreshness lastSyncedAt="2026-03-05T15:00:00Z" />);

      expect(screen.getByText('Updated vor 5 Minuten')).toBeTruthy();
      expect(dayjs.locale()).toBe('en');
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts relative days by elapsed time, not the user timezone offset', () => {
    // Asia/Kolkata is +05:30. The zoned instance used for the tooltip would
    // subtract that offset from the 36-hour diff and round down to one day.
    window.localStorage.setItem('timezone', 'Asia/Kolkata');
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-09T12:00:00Z'));

    try {
      render(<AnalyticsFreshness lastSyncedAt="2026-03-08T00:00:00Z" />);

      expect(screen.getByText('Updated vor 2 Tagen')).toBeTruthy();
      expect(dayjs.locale()).toBe('en');
    } finally {
      vi.useRealTimers();
    }
  });
});
