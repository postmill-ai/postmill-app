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

describe('English catalog color spelling', () => {
  // The en catalog is American English; a stray "colour" shows up verbatim in
  // every locale that has not translated the key yet.
  it('uses American spelling for color in every English value', () => {
    const british = Object.entries(readCatalog('en'))
      .filter(([, value]) => typeof value === 'string' && /colour/i.test(value))
      .map(([key]) => key);

    expect(british).toEqual([]);
  });
});
