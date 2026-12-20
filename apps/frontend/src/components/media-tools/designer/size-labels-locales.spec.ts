import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SUPPORTED_LANGUAGES } from '@postmill-ai/helpers/translation/languages';

const sourceDirectory = path.resolve(__dirname);
const sourceFile = 'outpaint-dialog.tsx';
const sizeKeys = [...new Set(
  [...fs.readFileSync(path.join(sourceDirectory, sourceFile), 'utf8')
    .matchAll(/\bt\('(designer_(?:width|height))'/g)]
    .map((match) => match[1]),
)].sort();
const localeRoot = path.resolve(
  __dirname,
  '../../../../../../libraries/react-shared-libraries/src/translation/locales',
);

describe('Designer size label locale catalogs', () => {
  it('uses both shared size labels in the outpaint dialog', () => {
    expect(sizeKeys).toEqual(['designer_height', 'designer_width']);
  });

  it.each(SUPPORTED_LANGUAGES)('%s translates both size labels', (locale) => {
    const catalog = JSON.parse(
      fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8'),
    ) as Record<string, string>;
    const english = JSON.parse(
      fs.readFileSync(path.join(localeRoot, 'en', 'translation.json'), 'utf8'),
    ) as Record<string, string>;

    for (const key of sizeKeys) {
      expect(catalog[key], `${locale}:${key}`).toBeTypeOf('string');
      expect(catalog[key].trim().length, `${locale}:${key}`).toBeGreaterThan(0);
      if (locale !== 'en') {
        expect(catalog[key], `${locale}:${key} is translated`).not.toBe(english[key]);
      }
    }
  });
});
