import { describe, expect, it } from 'vitest';
import i18next from 'i18next';
import ar from '@postmill-ai/react/translation/locales/ar/translation.json';
import en from '@postmill-ai/react/translation/locales/en/translation.json';
import ja from '@postmill-ai/react/translation/locales/ja/translation.json';
import ko from '@postmill-ai/react/translation/locales/ko/translation.json';
import pl from '@postmill-ai/react/translation/locales/pl/translation.json';
import ru from '@postmill-ai/react/translation/locales/ru/translation.json';
import { copyCountLabel, pageCountLabel } from './sell-design-form';
import { sellDesignRetentionWindow } from './sell-design-retention';

type Locale = 'ar' | 'en' | 'ja' | 'ko' | 'pl' | 'ru';

const translations: Record<Locale, Record<string, string>> = {
  ar,
  en,
  ja,
  ko,
  pl,
  ru,
};

const instance = async (locale: Locale) => {
  const i18n = i18next.createInstance();
  await i18n.init({
    lng: locale,
    fallbackLng: false,
    defaultNS: 'translation',
    resources: { [locale]: { translation: translations[locale] } },
  });
  return i18n;
};

const formatCases: Array<{ locale: Locale; expected: Record<number, string> }> = [
  {
    locale: 'en',
    expected: {
      0: 'formats',
      1: 'format',
      2: 'formats',
      5: 'formats',
      11: 'formats',
      21: 'formats',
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
      21: 'صيغةً',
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
      21: 'формат',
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
      21: 'formatów',
      100: 'formatów',
    },
  },
];

const labelCases = [
  {
    locale: 'ar' as const,
    key: 'sell_copy_count',
    expected: {
      0: 'عدد النسخ: 0',
      1: 'نسخة واحدة',
      2: 'عدد النسخ: 2',
      5: 'عدد النسخ: 5',
      11: 'عدد النسخ: 11',
      21: 'عدد النسخ: 21',
      100: 'عدد النسخ: 100',
    },
  },
  {
    locale: 'ar' as const,
    key: 'sell_page_count',
    expected: {
      0: 'عدد الصفحات: 0',
      1: 'صفحة واحدة',
      2: 'عدد الصفحات: 2',
      5: 'عدد الصفحات: 5',
      11: 'عدد الصفحات: 11',
      21: 'عدد الصفحات: 21',
      100: 'عدد الصفحات: 100',
    },
  },
  {
    locale: 'ru' as const,
    key: 'sell_copy_count',
    expected: {
      0: 'Копий: 0',
      1: '1 копия',
      2: 'Копий: 2',
      5: 'Копий: 5',
      11: 'Копий: 11',
      21: 'Копий: 21',
      100: 'Копий: 100',
    },
  },
  {
    locale: 'ru' as const,
    key: 'sell_page_count',
    expected: {
      0: 'Страниц: 0',
      1: '1 страница',
      2: 'Страниц: 2',
      5: 'Страниц: 5',
      11: 'Страниц: 11',
      21: 'Страниц: 21',
      100: 'Страниц: 100',
    },
  },
  {
    locale: 'pl' as const,
    key: 'sell_copy_count',
    expected: {
      0: 'Liczba kopii: 0',
      1: '1 kopia',
      2: 'Liczba kopii: 2',
      5: 'Liczba kopii: 5',
      11: 'Liczba kopii: 11',
      21: 'Liczba kopii: 21',
      100: 'Liczba kopii: 100',
    },
  },
  {
    locale: 'pl' as const,
    key: 'sell_page_count',
    expected: {
      0: 'Liczba stron: 0',
      1: '1 strona',
      2: 'Liczba stron: 2',
      5: 'Liczba stron: 5',
      11: 'Liczba stron: 11',
      21: 'Liczba stron: 21',
      100: 'Liczba stron: 100',
    },
  },
];

const resolveFormat = async (locale: Locale, count: number) => {
  const i18n = await instance(locale);
  return i18n.t('sell_format', { count });
};

// Call the production helpers directly so a regression in the singular/label
// split or in the `replace` option fails these specs.
const resolveLabel = async (locale: Locale, key: string, count: number) => {
  const i18n = await instance(locale);
  return key === 'sell_copy_count' ? copyCountLabel(count, i18n.t) : pageCountLabel(count, i18n.t);
};

describe('Designer sell count strings', () => {
  it.each(formatCases)('$locale covers every format category', async ({ locale, expected }) => {
    for (const [count, value] of Object.entries(expected)) {
      expect(await resolveFormat(locale, Number(count)), `${locale} count ${count}`).toBe(value);
    }
  });

  it.each(labelCases)('$locale keeps $key grammatical at every count', async ({ locale, key, expected }) => {
    for (const [count, value] of Object.entries(expected)) {
      expect(await resolveLabel(locale, key, Number(count)), `${locale} ${key} count ${count}`).toBe(value);
    }
  });
});

const retentionCases: Array<{ locale: Locale; expected: Record<number, string> }> = [
  {
    locale: 'en',
    expected: {
      1: '1 day (1 day for video submissions)',
      2: '2 days (2 days for video submissions)',
    },
  },
  {
    locale: 'ar',
    expected: {
      0: '0 يوم (0 يوم لعمليات إرسال الفيديو)',
      1: '1 يوم (1 يوم لعمليات إرسال الفيديو)',
      2: '2 يومين (2 يومين لعمليات إرسال الفيديو)',
      3: '3 أيام (3 أيام لعمليات إرسال الفيديو)',
      11: '11 يومًا (11 يومًا لعمليات إرسال الفيديو)',
      100: '100 يوم (100 يوم لعمليات إرسال الفيديو)',
    },
  },
  {
    locale: 'ru',
    expected: {
      1: '1 день (1 день для видео)',
      2: '2 дня (2 дня для видео)',
      5: '5 дней (5 дней для видео)',
      21: '21 день (21 день для видео)',
      22: '22 дня (22 дня для видео)',
    },
  },
  {
    locale: 'pl',
    expected: {
      1: '1 dzień (1 dzień dla zgłoszeń wideo)',
      2: '2 dni (2 dni dla zgłoszeń wideo)',
      5: '5 dni (5 dni dla zgłoszeń wideo)',
      22: '22 dni (22 dni dla zgłoszeń wideo)',
    },
  },
];

describe('Sell Design retention window plurals', () => {
  it.each(retentionCases)('$locale uses the correct day forms', async ({ locale, expected }) => {
    const i18n = await instance(locale);
    for (const [count, value] of Object.entries(expected)) {
      expect(
        sellDesignRetentionWindow(i18n.t, Number(count), Number(count)),
        `${locale} count ${count}`,
      ).toBe(value);
    }
  });

  it('pluralizes the image and video windows independently', async () => {
    const i18n = await instance('en');
    expect(sellDesignRetentionWindow(i18n.t, 1, 2)).toBe(
      '1 day (2 days for video submissions)',
    );
  });

  it('uses the translated Japanese wrapper in the host sentence', async () => {
    const i18n = await instance('ja');
    const retention = sellDesignRetentionWindow(i18n.t, 7, 35);
    expect(retention).toBe('7日間（動画の送信では35日間）');
    expect(
      i18n.t('sell_error_store_validation_unknown', { retention }),
    ).toContain('ファイルは7日間（動画の送信では35日間）保存されます。');
  });

  it('keeps the Korean wrapper adjacent to the day count', async () => {
    const i18n = await instance('ko');
    expect(sellDesignRetentionWindow(i18n.t, 7, 35)).toBe(
      '7일(동영상 제출은 35일)',
    );
  });
});
