import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SUPPORTED_LANGUAGES } from '@postmill-ai/helpers/translation/languages';
import { GUIDED_TOUR_DEFINITIONS } from './definitions';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../libraries/react-shared-libraries/src/translation/locales'
);
const readCatalog = (locale: string) =>
  JSON.parse(
    fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8')
  ) as Record<string, string>;
const placeholders = (value: string) =>
  [...value.matchAll(/{{([^}]+)}}/g)].map((match) => match[1]).sort();

const engineKeys = [
  'help',
  'replay_this_pages_tour',
  'guided_tour_step_count',
  'guided_tour_disable_all',
  'guided_tour_skip',
  'guided_tour_back',
  'guided_tour_next',
  'guided_tour_finish',
];
const tourKeys = GUIDED_TOUR_DEFINITIONS.flatMap((definition) =>
  definition.steps.flatMap((step) => [
    step.titleKey,
    step.descriptionKey,
  ])
);
const requiredKeys = [...engineKeys, ...tourKeys];
const english = readCatalog('en');

describe('guided tour definitions and locale catalogs', () => {
  it('defines 3–5 ordered steps with unique ids and targets', () => {
    expect(GUIDED_TOUR_DEFINITIONS.map((definition) => definition.id)).toEqual([
      'dashboard',
      'create-post',
      'posts-calendar',
      'designer-start',
    ]);
    for (const definition of GUIDED_TOUR_DEFINITIONS) {
      expect(definition.steps.length).toBeGreaterThanOrEqual(3);
      expect(definition.steps.length).toBeLessThanOrEqual(5);
      expect(new Set(definition.steps.map((step) => step.id)).size).toBe(
        definition.steps.length
      );
      expect(new Set(definition.steps.map((step) => step.target)).size).toBe(
        definition.steps.length
      );
    }
  });

  it.each(SUPPORTED_LANGUAGES)(
    '%s contains every guided tour string with matching placeholders',
    (locale) => {
      const catalog = readCatalog(locale);
      for (const key of requiredKeys) {
        expect(catalog[key], `${locale}:${key}`).toBeTypeOf('string');
        expect(catalog[key].trim().length, `${locale}:${key}`).toBeGreaterThan(0);
        expect(placeholders(catalog[key]), `${locale}:${key}`).toEqual(
          placeholders(english[key])
        );
      }
    }
  );
});
