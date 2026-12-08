import { SupportedLanguage } from '@postmill-ai/helpers/translation/languages';

// Literal import per language: the backend compiles this library with plain
// tsc (webpack: false), which cannot see template-literal import paths and
// would not emit the JSON catalogs into dist.
const loaders: Record<
  SupportedLanguage,
  () => Promise<{ default: Record<string, string> }>
> = {
  en: () => import('./locales/en/translation.json'),
  ru: () => import('./locales/ru/translation.json'),
  zh: () => import('./locales/zh/translation.json'),
  fr: () => import('./locales/fr/translation.json'),
  es: () => import('./locales/es/translation.json'),
  pt: () => import('./locales/pt/translation.json'),
  de: () => import('./locales/de/translation.json'),
  it: () => import('./locales/it/translation.json'),
  ja: () => import('./locales/ja/translation.json'),
  ko: () => import('./locales/ko/translation.json'),
  ar: () => import('./locales/ar/translation.json'),
  tr: () => import('./locales/tr/translation.json'),
  vi: () => import('./locales/vi/translation.json'),
  nl: () => import('./locales/nl/translation.json'),
  id: () => import('./locales/id/translation.json'),
  pl: () => import('./locales/pl/translation.json'),
};

export async function getTranslationCatalog(
  language: SupportedLanguage
): Promise<Record<string, string>> {
  return (await (loaders[language] ?? loaders.en)()).default;
}
