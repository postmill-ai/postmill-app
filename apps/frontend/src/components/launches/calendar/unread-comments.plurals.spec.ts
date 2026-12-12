import { describe, expect, it } from 'vitest';
import i18next from 'i18next';
import ar from '@postmill-ai/react/translation/locales/ar/translation.json';
import ru from '@postmill-ai/react/translation/locales/ru/translation.json';

const cases = [
  {
    locale: 'ru',
    translation: ru,
    expected: [
      '0 непрочитанных ответов',
      '1 непрочитанный ответ',
      '2 непрочитанных ответа',
      '5 непрочитанных ответов',
      '21 непрочитанный ответ',
    ],
    counts: [0, 1, 2, 5, 21],
  },
  {
    locale: 'ar',
    translation: ar,
    expected: [
      '0 ردود غير مقروءة',
      '1 رد غير مقروء',
      '2 ردان غير مقروءان',
      '5 ردود غير مقروءة',
      '21 رد غير مقروء',
    ],
    counts: [0, 1, 2, 5, 21],
  },
];

describe('Calendar unread-comments plurals', () => {
  it.each(cases)(
    'uses every $locale plural category for the unread-comments tooltip',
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
          instance.t('unread_comments', '{{count}} unread reply', { count }),
          `${locale} count ${count}`
        ).toBe(expected[index]);
      });
    }
  );
});
