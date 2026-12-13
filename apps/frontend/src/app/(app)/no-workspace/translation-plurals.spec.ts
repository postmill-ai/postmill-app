import { describe, expect, it } from 'vitest';
import i18next from 'i18next';
import ar from '@postmill-ai/react/translation/locales/ar/translation.json';
import pl from '@postmill-ai/react/translation/locales/pl/translation.json';
import ru from '@postmill-ai/react/translation/locales/ru/translation.json';

const defaultCounts = [1, 2, 3, 5, 21];

const cases = [
  {
    locale: 'ru',
    translation: ru,
    counts: defaultCounts,
    expected: [
      '1 файл завершил сохранение незадолго до изменения доступа к рабочему пространству. Если доступ будет восстановлен, вы найдёте его в библиотеке файлов.',
      '2 файла завершили сохранение незадолго до изменения доступа к рабочему пространству. Если доступ будет восстановлен, вы найдёте их в библиотеке файлов.',
      '3 файла завершили сохранение незадолго до изменения доступа к рабочему пространству. Если доступ будет восстановлен, вы найдёте их в библиотеке файлов.',
      '5 файлов завершили сохранение незадолго до изменения доступа к рабочему пространству. Если доступ будет восстановлен, вы найдёте их в библиотеке файлов.',
      '21 файл завершил сохранение незадолго до изменения доступа к рабочему пространству. Если доступ будет восстановлен, вы найдёте его в библиотеке файлов.',
    ],
  },
  {
    locale: 'pl',
    translation: pl,
    counts: defaultCounts,
    expected: [
      '1 plik zakończył zapisywanie tuż przed zmianą Twojego dostępu do obszaru roboczego. Jeśli dostęp zostanie przywrócony, znajdziesz go w bibliotece plików.',
      '2 pliki zakończyły zapisywanie tuż przed zmianą Twojego dostępu do obszaru roboczego. Jeśli dostęp zostanie przywrócony, znajdziesz je w bibliotece plików.',
      '3 pliki zakończyły zapisywanie tuż przed zmianą Twojego dostępu do obszaru roboczego. Jeśli dostęp zostanie przywrócony, znajdziesz je w bibliotece plików.',
      '5 plików zakończyło zapisywanie tuż przed zmianą Twojego dostępu do obszaru roboczego. Jeśli dostęp zostanie przywrócony, znajdziesz je w bibliotece plików.',
      '21 plików zakończyło zapisywanie tuż przed zmianą Twojego dostępu do obszaru roboczego. Jeśli dostęp zostanie przywrócony, znajdziesz je w bibliotece plików.',
    ],
  },
  {
    locale: 'ar',
    translation: ar,
    // Arabic CLDR selects `other` for 100, 101, 102, …; the noun stays singular.
    counts: [...defaultCounts, 100, 101],
    expected: [
      'اكتمل حفظ 1 ملف قبل تغيّر صلاحيتك على مساحة العمل بقليل. إذا استُعيدت صلاحيتك فستجده في مكتبة الملفات.',
      'اكتمل حفظ 2 ملفين قبل تغيّر صلاحيتك على مساحة العمل بقليل. إذا استُعيدت صلاحيتك فستجدهما في مكتبة الملفات.',
      'اكتمل حفظ 3 ملفات قبل تغيّر صلاحيتك على مساحة العمل بقليل. إذا استُعيدت صلاحيتك فستجدها في مكتبة الملفات.',
      'اكتمل حفظ 5 ملفات قبل تغيّر صلاحيتك على مساحة العمل بقليل. إذا استُعيدت صلاحيتك فستجدها في مكتبة الملفات.',
      'اكتمل حفظ 21 ملفًا قبل تغيّر صلاحيتك على مساحة العمل بقليل. إذا استُعيدت صلاحيتك فستجدها في مكتبة الملفات.',
      'اكتمل حفظ 100 ملف قبل تغيّر صلاحيتك على مساحة العمل بقليل. إذا استُعيدت صلاحيتك فستجده في مكتبة الملفات.',
      'اكتمل حفظ 101 ملف قبل تغيّر صلاحيتك على مساحة العمل بقليل. إذا استُعيدت صلاحيتك فستجده في مكتبة الملفات.',
    ],
  },
];

describe('No-workspace saved-media notice plurals', () => {
  it.each(cases)(
    'uses every $locale plural category without English fallback',
    async ({ locale, translation, counts, expected }) => {
      const instance = i18next.createInstance();
      await instance.init({
        lng: locale,
        fallbackLng: 'en',
        defaultNS: 'translation',
        resources: { [locale]: { translation } },
      });

      counts.forEach((count, index) => {
        expect(
          instance.t('no_workspace_saved_media_description', { count }),
        ).toBe(expected[index]);
      });
    },
  );
});
