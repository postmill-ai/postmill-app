import { describe, expect, it } from 'vitest';
import { SUPPORTED_LANGUAGES } from '@postmill-ai/helpers/translation/languages';
import { getMediaPickerUppyLocale } from './media-picker-uppy-locale';

describe('media picker Uppy locales', () => {
  it('provides an official locale pack for every supported language', () => {
    for (const language of SUPPORTED_LANGUAGES) {
      const locale = getMediaPickerUppyLocale(language);
      expect(locale.strings.done, `${language} Done`).toBeTruthy();
      expect(locale.strings.uploading, `${language} uploading`).toBeTruthy();
      expect(locale.strings.filesUploadedOfTotal, `${language} progress`).toBeTruthy();
      expect(locale.pluralize, `${language} pluralization`).toBeTypeOf('function');
    }

    expect(getMediaPickerUppyLocale('fr-FR').strings.done).toBe('Terminé');
  });

  it('falls back to English for unsupported or unresolved languages', () => {
    const english = getMediaPickerUppyLocale('en');
    expect(getMediaPickerUppyLocale('xx')).toBe(english);
    expect(getMediaPickerUppyLocale(undefined)).toBe(english);
  });
});
