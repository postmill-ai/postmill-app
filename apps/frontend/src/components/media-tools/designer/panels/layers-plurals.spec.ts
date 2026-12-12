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
    expected: { 0: '0 items', 1: '1 item', 2: '2 items' },
  },
  {
    locale: 'ru',
    translation: ru,
    expected: {
      1: '1 элемент',
      2: '2 элемента',
      5: '5 элементов',
      21: '21 элемент',
      22: '22 элемента',
      25: '25 элементов',
    },
  },
  {
    locale: 'pl',
    translation: pl,
    expected: {
      1: '1 element',
      2: '2 elementy',
      5: '5 elementów',
      22: '22 elementy',
      25: '25 elementów',
    },
  },
  {
    locale: 'ar',
    translation: ar,
    expected: {
      0: '0 عناصر',
      1: '1 عنصر',
      2: '2 عنصران',
      5: '5 عناصر',
      11: '11 عنصرًا',
      100: '100 عنصر',
    },
  },
];

describe('Layers group-count plurals', () => {
  it.each(cases)('uses every $locale plural category without English fallback', async ({
    locale,
    translation,
    expected,
  }) => {
    const instance = i18next.createInstance();
    await instance.init({
      lng: locale,
      fallbackLng: 'en',
      defaultNS: 'translation',
      resources: { [locale]: { translation } },
    });

    for (const [count, value] of Object.entries(expected)) {
      expect(instance.t('designer_group_items', { count: Number(count) })).toBe(value);
    }
  });
});
