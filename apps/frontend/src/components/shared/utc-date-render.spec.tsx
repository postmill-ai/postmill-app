import React from 'react';
import dayjs from 'dayjs';
import 'dayjs/locale/de';
import i18next from 'i18next';
import { afterEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { UtcToLocalDateRender } from '@postmill-ai/react/helpers/utc.date.render';

describe('UtcToLocalDateRender', () => {
  const originalLanguage = i18next.resolvedLanguage;

  afterEach(() => {
    dayjs.locale('en');
    i18next.resolvedLanguage = originalLanguage;
  });

  it('formats localized dayjs tokens in the selected UI language', () => {
    dayjs.locale('en');
    i18next.resolvedLanguage = 'de';

    render(<UtcToLocalDateRender date="2026-03-09T12:00:00Z" format="L" />);

    expect(screen.getByText('09.03.2026')).toBeTruthy();
    expect(dayjs.locale()).toBe('en');
  });

  it('formats month names in the selected UI language', () => {
    dayjs.locale('en');
    i18next.resolvedLanguage = 'de';

    render(<UtcToLocalDateRender date="2026-03-09T12:00:00Z" format="MMM D, YYYY" />);

    expect(screen.getByText('März 9, 2026')).toBeTruthy();
    expect(dayjs.locale()).toBe('en');
  });
});
