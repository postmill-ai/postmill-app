import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../libraries/react-shared-libraries/src/translation/locales',
);
const readCatalog = (locale: string) => JSON.parse(
  fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8'),
) as Record<string, string>;

const english = readCatalog('en');
const guideKeys = Object.keys(english).filter((key) => key.startsWith('setup_guide_'));
const additionalKeys = [
  'setup_channels_subtitle',
  'setup_brand_subtitle',
  'setup_llm_subtitle',
  'setup_extras_subtitle',
  'setup_incomplete_member_notice',
];

describe('setup guide translation catalogs', () => {
  it('localizes every guide string and concise step subtitle in all 16 locales', () => {
    expect(guideKeys).toHaveLength(27);
    expect(fs.readdirSync(localeRoot)).toHaveLength(16);

    for (const locale of fs.readdirSync(localeRoot)) {
      const catalog = readCatalog(locale);
      for (const key of [...guideKeys, ...additionalKeys]) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        if (locale !== 'en') {
          expect(catalog[key], `${locale} ${key} is translated`).not.toBe(english[key]);
        }
      }
    }
  });
});
