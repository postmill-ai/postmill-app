import { describe, expect, it } from 'vitest';
import {
  getLanguageDirection,
  isRtlLanguage,
  normalizeSupportedLanguage,
  SUPPORTED_LANGUAGES,
} from './languages';

describe('supported languages', () => {
  it('contains the 16 existing UI locales', () => {
    expect(SUPPORTED_LANGUAGES).toHaveLength(16);
    expect(SUPPORTED_LANGUAGES).toContain('en');
    expect(SUPPORTED_LANGUAGES).toContain('ar');
  });

  it.each([
    ['en', 'en'],
    [' en-US ', 'en'],
    ['pt-BR', 'pt'],
    ['ZH-cn', 'zh'],
  ])('normalizes %s to %s', (input, expected) => {
    expect(normalizeSupportedLanguage(input)).toBe(expected);
  });

  it.each([null, undefined, '', 'xx', 'en-US-extra', 42])(
    'rejects unsupported value %s',
    (value) => {
      expect(normalizeSupportedLanguage(value)).toBeNull();
    }
  );
});

describe('language direction', () => {
  it('marks Arabic as the only right-to-left locale', () => {
    expect(isRtlLanguage('ar')).toBe(true);
    for (const language of SUPPORTED_LANGUAGES.filter((l) => l !== 'ar')) {
      expect(isRtlLanguage(language)).toBe(false);
    }
  });

  it.each(SUPPORTED_LANGUAGES)('maps %s to a document direction', (language) => {
    expect(getLanguageDirection(language)).toBe(
      language === 'ar' ? 'rtl' : 'ltr'
    );
  });
});
