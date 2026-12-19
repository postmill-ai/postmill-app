import { describe, expect, it } from 'vitest';
import i18next from 'i18next';
import ar from '@postmill-ai/react/translation/locales/ar/translation.json';
import pl from '@postmill-ai/react/translation/locales/pl/translation.json';
import ru from '@postmill-ai/react/translation/locales/ru/translation.json';

const cases = [
  {
    locale: 'ru',
    translation: ru,
    expected: ['0 вариантов', '1 вариант', '2 варианта', '5 вариантов', '11 вариантов', '21 вариант', '100 вариантов'],
  },
  {
    locale: 'pl',
    translation: pl,
    expected: ['0 wariantów', '1 wariant', '2 warianty', '5 wariantów', '11 wariantów', '21 wariantów', '100 wariantów'],
  },
  {
    locale: 'ar',
    translation: ar,
    expected: ['0 تصميم', '1 تصميم', '2 تصميمان', '5 تصميمات', '11 تصميمًا', '21 تصميمًا', '100 تصميم'],
  },
];

describe('My Designs variation-count plurals', () => {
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

    [0, 1, 2, 5, 11, 21, 100].forEach((count, index) => {
      expect(instance.t('my_designs_panel_variation_count', { count })).toBe(expected[index]);
    });
  });
});
