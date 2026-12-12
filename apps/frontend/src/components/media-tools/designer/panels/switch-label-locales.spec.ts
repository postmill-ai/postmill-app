import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../../../libraries/react-shared-libraries/src/translation/locales',
);
const locales = fs.readdirSync(localeRoot).sort();
const readCatalog = (locale: string) =>
  JSON.parse(
    fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8')
  ) as Record<string, string>;

const readRawCatalog = (locale: string) =>
  fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8');

describe('switch label catalogs', () => {
  it.each(locales)('%s defines designer_label_speed_ramp exactly once', (locale) => {
    const occurrences = readRawCatalog(locale).match(/"designer_label_speed_ramp":/g);
    expect(occurrences?.length, `${locale} designer_label_speed_ramp`).toBe(1);
  });

  it('English speed ramp label is canonical', () => {
    expect(readCatalog('en').designer_label_speed_ramp).toBe('Speed ramp');
  });

  it.each(locales.filter((locale) => locale !== 'en'))(
    '%s translates the speed ramp label',
    (locale) => {
      expect(readCatalog(locale).designer_label_speed_ramp).not.toBe('Speed ramp');
    }
  );
});
