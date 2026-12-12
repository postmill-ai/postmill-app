import { describe, expect, it } from 'vitest';
import i18next from 'i18next';
import ar from '@postmill-ai/react/translation/locales/ar/translation.json';
import en from '@postmill-ai/react/translation/locales/en/translation.json';
import pl from '@postmill-ai/react/translation/locales/pl/translation.json';
import ru from '@postmill-ai/react/translation/locales/ru/translation.json';

const cases = [
  {
    locale: 'en',
    translation: en,
    expected: ['1 channel', '3 channels'],
    counts: [1, 3],
  },
  {
    locale: 'ru',
    translation: ru,
    expected: ['0 каналов', '1 канал', '2 канала', '5 каналов', '21 канал'],
    counts: [0, 1, 2, 5, 21],
  },
  {
    locale: 'pl',
    translation: pl,
    expected: ['0 kanałów', '1 kanał', '2 kanały', '5 kanałów', '21 kanałów'],
    counts: [0, 1, 2, 5, 21],
  },
  {
    locale: 'ar',
    translation: ar,
    expected: ['0 قنوات', '1 قناة', '2 قناتان', '5 قنوات', '21 قناة'],
    counts: [0, 1, 2, 5, 21],
  },
];

describe('Calendar channel-count plurals', () => {
  it.each(cases)(
    'uses every $locale plural category for the grouped-card count',
    async ({ locale, translation, expected, counts }) => {
      const instance = i18next.createInstance();
      await instance.init({
        lng: locale,
        fallbackLng: 'en',
        defaultNS: 'translation',
        resources: { [locale]: { translation } },
      });

      counts.forEach((count, index) => {
        expect(
          instance.t('channel_count', { count }),
          `${locale} count ${count}`
        ).toBe(expected[index]);
      });
    }
  );
});
