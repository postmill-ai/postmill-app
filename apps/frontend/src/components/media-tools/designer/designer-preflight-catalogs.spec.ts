import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../../libraries/react-shared-libraries/src/translation/locales',
);
const readCatalog = (locale: string) => JSON.parse(
  fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8'),
) as Record<string, string>;
const placeholders = (value: string) => [...value.matchAll(/{{([^}]+)}}/g)]
  .map((match) => match[1])
  .sort();

const english = readCatalog('en');
const preflightFindingKeys = {
  designer_preflight_safe_zone: 'Text overlaps {{zone}} on {{target}}',
  designer_preflight_text_overlap: 'Text overlaps other text on {{target}}',
  designer_preflight_low_contrast: 'Low contrast ({{ratio}}:1) on {{target}}',
  designer_preflight_missing_media: 'Media source is missing on {{target}}',
  designer_preflight_unassessed_contrast_image: 'Contrast needs visual review over an image on {{target}}',
  designer_preflight_unassessed_contrast_gradient: 'Contrast needs visual review over a gradient on {{target}}',
  designer_preflight_unassessed_contrast_rich_text: 'Contrast needs visual review for rich text on {{target}}',
  designer_preflight_unassessed_text_measurement: 'Text fit could not be measured on {{target}}',
  designer_preflight_unassessed_geometry: 'Safe-zone geometry could not be assessed on {{target}}',
} as const;

describe('Designer preflight finding translation catalogs', () => {
  it('has every finding localized outside English with matching placeholders', () => {
    for (const [key, value] of Object.entries(preflightFindingKeys)) {
      expect(english[key], `en ${key}`).toBe(value);
    }

    for (const locale of fs.readdirSync(localeRoot)) {
      const catalog = readCatalog(locale);
      for (const key of Object.keys(preflightFindingKeys)) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        expect(placeholders(catalog[key]), `${locale} ${key} placeholders`)
          .toEqual(placeholders(english[key]));
        if (locale !== 'en') {
          expect(catalog[key], `${locale} ${key} is translated`).not.toBe(english[key]);
        }
      }
    }
  });
});
