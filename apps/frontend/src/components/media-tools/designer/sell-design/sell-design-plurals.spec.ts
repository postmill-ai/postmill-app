import { describe, expect, it } from 'vitest';
import i18next from 'i18next';
import ar from '@postmill-ai/react/translation/locales/ar/translation.json';
import en from '@postmill-ai/react/translation/locales/en/translation.json';
import pl from '@postmill-ai/react/translation/locales/pl/translation.json';
import ru from '@postmill-ai/react/translation/locales/ru/translation.json';

type Locale = 'ar' | 'en' | 'pl' | 'ru';

const translations: Record<Locale, Record<string, string>> = { ar, en, pl, ru };

const formatCases: Array<{ locale: Locale; expected: Record<number, string> }> = [
  {
    locale: 'en',
    expected: {
      0: 'formats',
      1: 'format',
      2: 'formats',
      5: 'formats',
      11: 'formats',
      100: 'formats',
    },
  },
  {
    locale: 'ar',
    expected: {
      0: 'صيغة',
      1: 'صيغة',
      2: 'صيغتان',
      5: 'صيغ',
      11: 'صيغةً',
      100: 'صيغة',
    },
  },
  {
    locale: 'ru',
    expected: {
      0: 'форматов',
      1: 'формат',
      2: 'формата',
      5: 'форматов',
      11: 'форматов',
      100: 'форматов',
    },
  },
  {
    locale: 'pl',
    expected: {
      0: 'formatów',
      1: 'format',
      2: 'formaty',
      5: 'formatów',
      11: 'formatów',
      100: 'formatów',
    },
  },
];

const copyCases = [
  {
    locale: 'ar' as const,
    key: 'sell_copy_count',
    expected: {
      1: 'نسخة واحدة',
      2: 'عدد النسخ: 2',
      5: 'عدد النسخ: 5',
      11: 'عدد النسخ: 11',
      100: 'عدد النسخ: 100',
    },
  },
  {
    locale: 'ar' as const,
    key: 'sell_page_count',
    expected: {
      1: 'صفحة واحدة',
      2: 'عدد الصفحات: 2',
      5: 'عدد الصفحات: 5',
      11: 'عدد الصفحات: 11',
      100: 'عدد الصفحات: 100',
    },
  },
  {
    locale: 'ru' as const,
    key: 'sell_copy_count',
    expected: {
      1: '1 копия',
      2: 'Копий: 2',
      5: 'Копий: 5',
      100: 'Копий: 100',
    },
  },
];

const resolve = async (locale: Locale, key: string, count?: number) => {
  const instance = i18next.createInstance();
  await instance.init({
    lng: locale,
    fallbackLng: false,
    defaultNS: 'translation',
    resources: { [locale]: { translation: translations[locale] } },
  });
  return instance.t(key, count === undefined ? {} : { count });
};

describe('Designer sell count strings', () => {
  it.each(formatCases)('$locale covers every format category', async ({ locale, expected }) => {
    for (const [count, value] of Object.entries(expected)) {
      expect(await resolve(locale, 'sell_format', Number(count)), `${locale} count ${count}`).toBe(value);
    }
  });

  it.each(copyCases)('$locale keeps $key grammatical at every count', async ({ locale, key, expected }) => {
    for (const [count, value] of Object.entries(expected)) {
      expect(await resolve(locale, key, Number(count)), `${locale} ${key} count ${count}`).toBe(value);
    }
  });
});
