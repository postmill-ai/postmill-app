import { SupportedLanguage } from '@postmill-ai/helpers/translation/languages';

export async function getTranslationCatalog(
  language: SupportedLanguage
): Promise<Record<string, string>> {
  return (await import(`./locales/${language}/translation.json`)).default;
}
