import { describe, expect, it } from 'vitest';
import i18next from 'i18next';
import ar from '@postmill-ai/react/translation/locales/ar/translation.json';
import ru from '@postmill-ai/react/translation/locales/ru/translation.json';

// Counts exercise every CLDR plural category an integer can reach:
// ru: one (1, 21), few (2-4, 22-24), many (0, 5-20, 25-30).
// ar: zero (0), one (1), two (2), few (3-10), many (11-99), other (100+).
const cases = [
  {
    locale: 'ru',
    translation: ru,
    expected: [
      [0, '0 непрочитанных ответов'],
      [1, '1 непрочитанный ответ'],
      [2, '2 непрочитанных ответа'],
      [3, '3 непрочитанных ответа'],
      [4, '4 непрочитанных ответа'],
      [5, '5 непрочитанных ответов'],
      [11, '11 непрочитанных ответов'],
      [20, '20 непрочитанных ответов'],
      [21, '21 непрочитанный ответ'],
      [22, '22 непрочитанных ответа'],
      [25, '25 непрочитанных ответов'],
    ] satisfies [number, string][],
  },
  {
    locale: 'ar',
    translation: ar,
    expected: [
      [0, '0 ردود غير مقروءة'],
      [1, '1 رد غير مقروء'],
      [2, '2 ردان غير مقروءان'],
      [3, '3 ردود غير مقروءة'],
      [10, '10 ردود غير مقروءة'],
      [11, '11 رد غير مقروء'],
      [21, '21 رد غير مقروء'],
      [99, '99 رد غير مقروء'],
      [100, '100 ردود غير مقروءة'],
    ] satisfies [number, string][],
  },
];

describe('Calendar unread-comments plurals', () => {
  it.each(cases)(
    'uses every $locale plural category for the unread-comments tooltip',
    async ({ locale, translation, expected }) => {
      const instance = i18next.createInstance();
      await instance.init({
        lng: locale,
        fallbackLng: 'en',
        defaultNS: 'translation',
        resources: { [locale]: { translation } },
      });

      for (const [count, message] of expected) {
        expect(
          instance.t('unread_comments', '{{count}} unread reply', { count }),
          `${locale} count ${count}`
        ).toBe(message);
      }
    }
  );
});
