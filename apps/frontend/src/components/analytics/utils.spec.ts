import { afterEach, describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import i18next from 'i18next';
import { SUPPORTED_LANGUAGES } from '@postmill-ai/helpers/translation/languages';
import ar from '@postmill-ai/react/translation/locales/ar/translation.json';
import en from '@postmill-ai/react/translation/locales/en/translation.json';
import {
  ALERT_METRICS,
  formatCompactNumber,
  formatPercent,
  formatBestTimeSample,
  formatBestTimeSlot,
  formatBestTimeZone,
  hasBestTimeSlot,
  hasEnoughBestTimeSample,
  isAlertMetric,
  normalizePostDetailResponse,
} from './utils';

describe('formatCompactNumber', () => {
  it('formats 0', () => {
    expect(formatCompactNumber(0)).toBe('0');
  });

  it('formats numbers below 1000', () => {
    expect(formatCompactNumber(500)).toBe('500');
    expect(formatCompactNumber(999)).toBe('999');
  });

  it('formats 1000 as 1K', () => {
    expect(formatCompactNumber(1000)).toBe('1.0K');
  });

  it('formats 1500 as 1.5K', () => {
    expect(formatCompactNumber(1500)).toBe('1.5K');
  });

  it('promotes 999_999 to 1.0M rather than the wider 1000.0K', () => {
    // The whole point is fitting a narrow tile; "1000.0K" is six glyphs where
    // "1.0M" is four, so the naive threshold defeated itself.
    expect(formatCompactNumber(999_999)).toBe('1.0M');
    expect(formatCompactNumber(999_499)).toBe('999.5K');
    expect(formatCompactNumber(999_999_999)).toBe('1.0B');
  });

  it('formats 1_000_000 as 1.0M', () => {
    expect(formatCompactNumber(1_000_000)).toBe('1.0M');
  });

  it('formats 1_500_000 as 1.5M', () => {
    expect(formatCompactNumber(1_500_000)).toBe('1.5M');
  });

  it('formats 1_000_000_000 as 1.0B', () => {
    expect(formatCompactNumber(1_000_000_000)).toBe('1.0B');
  });

  it('formats 2_500_000_000 as 2.5B', () => {
    expect(formatCompactNumber(2_500_000_000)).toBe('2.5B');
  });

  it('compacts negatives too, so they fit the same tile', () => {
    expect(formatCompactNumber(-500)).toBe('-500');
    expect(formatCompactNumber(-1_500)).toBe('-1.5K');
    expect(formatCompactNumber(-2_000_000)).toBe('-2.0M');
  });
});

describe('formatPercent', () => {
  it('formats 0', () => {
    expect(formatPercent(0)).toBe('0.0%');
  });

  it('formats 50', () => {
    expect(formatPercent(50)).toBe('50.0%');
  });

  it('formats 100', () => {
    expect(formatPercent(100)).toBe('100.0%');
  });

  it('rounds to one decimal place', () => {
    expect(formatPercent(12.345)).toBe('12.3%');
  });

  it('formats negative percentages', () => {
    expect(formatPercent(-25.5)).toBe('-25.5%');
  });

  it('formats small percentages', () => {
    expect(formatPercent(0.1)).toBe('0.1%');
  });
});

describe('best-time formatting', () => {
  afterEach(() => window.localStorage.clear());

  const createTranslator = async (
    locale: string,
    translation?: Record<string, unknown>,
  ) => {
    const instance = i18next.createInstance();
    await instance.init({
      lng: locale,
      fallbackLng: 'en',
      defaultNS: 'translation',
      resources: translation ? { [locale]: { translation } } : {},
    });
    return instance.t;
  };

  it('formats full translated days and 12-hour times without escaping values', async () => {
    window.localStorage.setItem('isUS', 'US');
    const t = await createTranslator('en');
    expect(formatBestTimeSlot(t, { day: 1, hour: 4 })).toBe('Monday · 4:00 AM');
    expect(formatBestTimeSlot(t, { day: 0, hour: 0 })).toBe('Sunday · 12:00 AM');
    expect(formatBestTimeSlot(t, { day: 6, hour: 20 })).toBe('Saturday · 8:00 PM');
    expect(formatBestTimeZone(t, 'America/Los_Angeles')).toBe(
      'America/Los_Angeles time',
    );
    expect(formatBestTimeSlot(t, { day: 1, hour: 9 })).toBe('Monday · 9:00 AM');
  });

  it('uses the date picker 24-hour style outside the US rule', async () => {
    window.localStorage.setItem('isUS', 'GLOBAL');
    const t = await createTranslator('en');
    expect(formatBestTimeSlot(t, { day: 1, hour: 4 })).toBe('Monday · 04:00');
    expect(formatBestTimeSlot(t, { day: 0, hour: 0 })).toBe('Sunday · 00:00');
    expect(formatBestTimeSlot(t, { day: 6, hour: 20 })).toBe('Saturday · 20:00');
  });

  it('detects nullable best-time slots', () => {
    expect(hasBestTimeSlot({ day: null, hour: null })).toBe(false);
    expect(hasBestTimeSlot({ day: 1, hour: null })).toBe(false);
    expect(hasBestTimeSlot({ day: 1, hour: 4 })).toBe(true);
  });

  it('does not escape apostrophes in nested translated values', async () => {
    window.localStorage.setItem('isUS', 'US');
    const t = await createTranslator('en', {
      monday: "Monday's",
      best_time_hour: '{{hour}}:00 {{period}}',
      best_time_slot: '{{day}} · {{time}}',
      time_am: 'AM',
    });
    expect(formatBestTimeSlot(t, { day: 1, hour: 9 })).toBe(
      "Monday's · 9:00 AM",
    );
  });

  it('formats singular and plural samples through the real English catalog', async () => {
    const t = await createTranslator('en', en);
    expect(formatBestTimeSample(t, 1)).toBe('Based on 1 post');
    expect(formatBestTimeSample(t, 2)).toBe('Based on 2 posts');
  });

  it('uses every Arabic plural category through the real catalog', async () => {
    const t = await createTranslator('ar', ar);
    expect([0, 1, 2, 3, 11, 100].map((count) => formatBestTimeSample(t, count))).toEqual([
      'بناءً على 0 منشورات',
      'بناءً على 1 منشور',
      'بناءً على 2 منشورين',
      'بناءً على 3 منشورات',
      'بناءً على 11 منشورًا',
      'بناءً على 100 منشور',
    ]);
  });

  it('applies the minimum sample threshold', () => {
    expect(hasEnoughBestTimeSample(3)).toBe(false);
    expect(hasEnoughBestTimeSample(4)).toBe(true);
  });
});

describe('best-time locale catalogs', () => {
  const localeRoot = path.resolve(
    __dirname,
    '../../../../../libraries/react-shared-libraries/src/translation/locales',
  );
  const requiredKeys = [
    'best_time_hour',
    'best_time_slot',
    'best_time_zone',
    'best_time_not_enough',
    'best_time_no_engagement_title',
    'best_time_no_engagement_desc',
    'schedule_a_post',
    'time_am',
    'time_pm',
  ];
  const placeholders: Record<string, string[]> = {
    best_time_hour: ['hour', 'period'],
    best_time_slot: ['day', 'time'],
    best_time_zone: ['tz'],
    best_time_no_engagement_desc: ['sample'],
    best_time_sample: ['count'],
  };
  const variablesIn = (value: string) =>
    [...value.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]).sort();

  it.each(SUPPORTED_LANGUAGES)('%s has every key and plural category', (locale) => {
    const catalog = JSON.parse(
      fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8'),
    ) as Record<string, unknown>;
    const categories = new Intl.PluralRules(locale).resolvedOptions().pluralCategories;
    const keys = [
      ...requiredKeys,
      'best_time_sample',
      ...categories.map((category) => `best_time_sample_${category}`),
    ];

    for (const key of keys) {
      expect(catalog[key], `${locale}:${key}`).toBeTypeOf('string');
      expect(String(catalog[key]).trim(), `${locale}:${key}`).not.toBe('');
      const sampleKey = key.startsWith('best_time_sample') ? 'best_time_sample' : key;
      expect(variablesIn(String(catalog[key])), `${locale}:${key} placeholders`).toEqual(
        placeholders[sampleKey] || [],
      );
    }
  });
});

describe('normalizePostDetailResponse', () => {
  it('maps grouped metric series to latest values plus a series map', () => {
    const result = normalizePostDetailResponse({
      postId: 'p1',
      content: 'Hello',
      integration: { id: 'i1', name: 'X', identifier: 'x', picture: '' },
      publishedAt: '2026-01-01T00:00:00.000Z',
      metrics: {
        impressions: [
          { date: '2026-01-01', value: 100 },
          { date: '2026-01-02', value: 250 },
        ],
        likes: [{ date: '2026-01-02', value: 12 }],
      },
    });

    expect(result.metrics).toEqual({ impressions: 250, likes: 12 });
    expect(result.series.impressions).toEqual([
      { date: '2026-01-01', value: 100 },
      { date: '2026-01-02', value: 250 },
    ]);
  });

  it('returns empty maps for a post without snapshots', () => {
    const result = normalizePostDetailResponse({
      postId: 'p1',
      content: 'Hello',
      metrics: {},
    });

    expect(result.metrics).toEqual({});
    expect(result.series).toEqual({});
  });

  it('tolerates missing metrics and series fields', () => {
    const result = normalizePostDetailResponse({ postId: 'p1', content: 'Hello' });

    expect(result.metrics).toEqual({});
    expect(result.series).toEqual({});
  });

  it('keeps an already-normalized shape', () => {
    const result = normalizePostDetailResponse({
      postId: 'p1',
      content: 'Hello',
      metrics: { likes: 12 },
      series: { likes: [{ date: '2026-01-02', value: 12 }] },
    });

    expect(result.metrics).toEqual({ likes: 12 });
    expect(result.series.likes).toEqual([{ date: '2026-01-02', value: 12 }]);
  });

  it('drops malformed series points instead of passing them to the chart', () => {
    const result = normalizePostDetailResponse({
      postId: 'p1',
      content: 'Hello',
      metrics: { impressions: [{ date: '2026-01-01', value: 100 }, { nope: true }] },
    });

    expect(result.series.impressions).toEqual([{ date: '2026-01-01', value: 100 }]);
    expect(result.metrics.impressions).toBe(100);
  });
});

describe('alert-rule metric scope', () => {
  it('offers only channel-level metrics to alert rules', () => {
    expect(isAlertMetric('followers')).toBe(true);
    expect(isAlertMetric('likes')).toBe(true);
    for (const metric of [
      'unique_impressions',
      'favorites',
      'reactions',
      'outbound_clicks',
      'score',
      'upvote_ratio',
    ]) {
      expect(isAlertMetric(metric)).toBe(false);
      expect(ALERT_METRICS.some((m) => m.key === metric)).toBe(false);
    }
  });
});
