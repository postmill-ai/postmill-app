import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SUPPORTED_LANGUAGES } from '@postmill-ai/helpers/translation/languages';

// KAN-1908: the Designer outpaint dialog shipped eleven labels with the English
// value copied verbatim into every non-English catalog. Key-presence, duplicate and
// placeholder guards cannot see an untranslated value, so this list is pinned here.
const OUTPAINT_KEYS = [
  'designer_outpaint_scope_image',
  'designer_outpaint_scope_page',
  'designer_outpaint_change_settings',
  'designer_outpaint_outdated',
  'designer_outpaint_zoom_1_5x',
  'designer_outpaint_zoom_2x',
  'designer_outpaint_make_square',
  'designer_outpaint_left',
  'designer_outpaint_right',
  'designer_outpaint_top',
  'designer_outpaint_bottom',
];

const localeRoot = path.resolve(
  __dirname,
  '../../../../../../libraries/react-shared-libraries/src/translation/locales'
);

const catalog = (locale: string): Record<string, string> =>
  JSON.parse(
    fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8')
  ) as Record<string, string>;

const english = catalog('en');

describe('designer outpaint locale catalogs', () => {
  it('keeps the English source values unchanged', () => {
    expect(english.designer_outpaint_scope_image).toBe('Selected image');
    expect(english.designer_outpaint_left).toBe('Extend left');
    expect(english.designer_outpaint_bottom).toBe('Extend down');
  });

  it.each(SUPPORTED_LANGUAGES.filter((locale) => locale !== 'en'))(
    '%s translates every outpaint label',
    (locale) => {
      const values = catalog(locale);
      for (const key of OUTPAINT_KEYS) {
        expect(values[key], `${locale}:${key}`).toBeTypeOf('string');
        expect(String(values[key]).trim().length, `${locale}:${key}`).toBeGreaterThan(0);
        expect(values[key], `${locale}:${key} is still the English string`).not.toBe(
          english[key]
        );
      }
    }
  );
});
