import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { SELECTABLE_BLEND_MODES } from '@postmill-ai/nestjs-libraries/media/designer-doc/pixel-ops';
import { BLEND_LABELS, blendLabelKey } from './panels/layers-panel';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../../libraries/react-shared-libraries/src/translation/locales',
);
const readCatalog = (locale: string) => JSON.parse(
  fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8'),
) as Record<string, string>;
const locales = fs.readdirSync(localeRoot);
const english = readCatalog('en');

/**
 * KAN-2260: every Designer blend-mode dropdown renders its option through
 * `t(blendLabelKey(mode), …)`. Include the native clip subset so every option
 * shown anywhere in the Designer is covered.
 */
const BLEND_COUNT = 27;

/**
 * Genuine cognates / established loanwords that are spelled as in English.
 */
const BLEND_TWIN_EXCEPTIONS = new Set([
  'de:designer_blend_normal',
  'es:designer_blend_normal',
  'es:designer_blend_color',
  'fr:designer_blend_normal',
  'fr:designer_blend_exclusion',
  'fr:designer_blend_saturation',
  'id:designer_blend_normal',
  'nl:designer_blend_overlay',
  'pt:designer_blend_normal',
  'tr:designer_blend_normal',
]);

describe('Designer blend mode labels (KAN-2260)', () => {
  it('carries every blend mode option, translated, in every locale', () => {
    expect(SELECTABLE_BLEND_MODES).toHaveLength(BLEND_COUNT);

    for (const locale of locales) {
      const catalog = readCatalog(locale);
      for (const mode of SELECTABLE_BLEND_MODES) {
        const key = blendLabelKey(mode);
        expect(english[key], `en ${key} matches the blend label`).toBe(BLEND_LABELS[mode]);
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        if (locale !== 'en' && !BLEND_TWIN_EXCEPTIONS.has(`${locale}:${key}`)) {
          expect(catalog[key], `${locale} ${key} is translated`).not.toBe(english[key]);
        }
      }
    }
  });
});
