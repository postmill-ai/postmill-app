import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SUPPORTED_LANGUAGES } from '@postmill-ai/helpers/translation/languages';

const sourceDirectory = path.resolve(__dirname);
const sourceFiles = ['background-removal-dialog.tsx', 'outpaint-dialog.tsx'];
const compareKeys = [...new Set(
  sourceFiles.flatMap((file) => [
    ...fs.readFileSync(path.join(sourceDirectory, file), 'utf8').matchAll(/\bt\('(designer_(?:before|after))'/g),
  ].map((match) => match[1])),
)].sort();
const localeRoot = path.resolve(__dirname, '../../../../../../libraries/react-shared-libraries/src/translation/locales');

describe('Designer comparison label locale catalogs', () => {
  it('uses both shared comparison labels in the result dialogs', () => {
    expect(compareKeys).toEqual(['designer_after', 'designer_before']);
  });

  it.each(SUPPORTED_LANGUAGES)('%s translates both comparison labels', (locale) => {
    const catalog = JSON.parse(
      fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8'),
    ) as Record<string, string>;
    const english = JSON.parse(
      fs.readFileSync(path.join(localeRoot, 'en', 'translation.json'), 'utf8'),
    ) as Record<string, string>;

    for (const key of compareKeys) {
      expect(catalog[key], `${locale}:${key}`).toBeTypeOf('string');
      expect(catalog[key].trim().length, `${locale}:${key}`).toBeGreaterThan(0);
      if (locale !== 'en') {
        expect(catalog[key], `${locale}:${key} is translated`).not.toBe(english[key]);
      }
    }
  });
});
