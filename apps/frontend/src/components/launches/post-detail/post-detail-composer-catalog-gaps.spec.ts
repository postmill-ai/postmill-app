import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../../libraries/react-shared-libraries/src/translation/locales',
);
const composerPath = path.join(__dirname, 'comment.composer.tsx');
const readCatalog = (locale: string) =>
  JSON.parse(
    fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8'),
  ) as Record<string, string>;

const key = 'feature_not_available_on_plan';

const placeholders = (value: string) =>
  [...value.matchAll(/{{([^}]+)}}/g)].map((match) => match[1]).sort();

// Every literal `t('key', 'fallback')` in the composer, so a new 402 string or a
// reworded fallback cannot quietly reintroduce the English-only path.
const composerFallbacks = () => {
  const source = fs.readFileSync(composerPath, 'utf8');
  return new Map(
    [
      ...source.matchAll(/\bt\(\s*'([^']+)'\s*,\s*'((?:[^'\\]|\\.)*)'/g),
    ].map(([, callKey, fallback]) => [
      callKey,
      fallback.replace(/\\'/g, "'"),
    ]),
  );
};

describe('post-detail composer plan-unavailable catalog gap', () => {
  it('provides the 402 message in every locale with no placeholders', () => {
    const locales = fs.readdirSync(localeRoot);
    expect(locales).toHaveLength(16);
    const english = readCatalog('en');
    expect(english[key]).toBe(
      'This feature is not available on your plan — upgrade to unlock it.',
    );

    for (const locale of locales) {
      const catalog = readCatalog(locale);
      expect(catalog[key], `${locale} ${key}`).toBeTruthy();
      expect(catalog[key], `${locale} ${key} placeholders`).not.toMatch(
        /{{[^}]+}}/,
      );
      if (locale !== 'en') {
        expect(catalog[key], `${locale} ${key} is translated`).not.toBe(
          english[key],
        );
      }
    }
  });

  it('keeps every literal composer fallback aligned with the en catalog', () => {
    const fallbacks = composerFallbacks();
    expect(fallbacks.has(key), `${key} is still rendered by the composer`).toBe(
      true,
    );

    const english = readCatalog('en');
    for (const [callKey, fallback] of fallbacks) {
      expect(english[callKey], `en ${callKey}`).toBe(fallback);
    }
  });

  it('has a translated catalog entry for every composer fallback', () => {
    const fallbacks = composerFallbacks();

    for (const locale of fs.readdirSync(localeRoot)) {
      const catalog = readCatalog(locale);
      for (const [callKey, fallback] of fallbacks) {
        expect(catalog[callKey], `${locale} ${callKey}`).toBeTruthy();
        expect(
          placeholders(catalog[callKey]),
          `${locale} ${callKey} placeholders`,
        ).toEqual(placeholders(fallback));
        if (locale !== 'en') {
          expect(catalog[callKey], `${locale} ${callKey} is translated`).not.toBe(
            fallback,
          );
        }
      }
    }
  });
});
