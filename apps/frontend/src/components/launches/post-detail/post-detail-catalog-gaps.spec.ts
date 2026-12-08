import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../../libraries/react-shared-libraries/src/translation/locales',
);
const readCatalog = (locale: string) =>
  JSON.parse(
    fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8'),
  ) as Record<string, string>;
const placeholders = (value: string) =>
  [...value.matchAll(/{{([^}]+)}}/g)].map((match) => match[1]).sort();

// Post-detail strings that were already rendered through t() on main without
// catalog entries (tracked in KAN-241) — the fallback English reached every
// non-English user. Placeholder keys must keep the {{...}} shape of English.
const keys = [
  'approval',
  'approved',
  'pending_approval',
  'rejected',
  'campaign',
  'recurring',
  'release',
  'via',
  'post_id',
  'click_to_copy',
  'change_color',
  'more_channels',
  'impressions',
  'last_updated',
  'no_analytics_yet',
  'n_channels',
  'n_posts_in_thread',
  'repeats_every_n_days',
  'switch_to_channel',
  'creation_method_api',
  'creation_method_autopost',
  'creation_method_cli',
  'creation_method_mcp',
  'creation_method_web',
];
const english = readCatalog('en');

// 'via' and the creation_method_* labels are proper/loan tokens that stay
// identical to English in several locales, so they are presence-checked only.
const untranslatedTokens = [
  'via',
  ...keys.filter((key) => key.startsWith('creation_method_')),
];
const translatedKeys = keys.filter((key) => !untranslatedTokens.includes(key));

// Exact matches that are still correct translations.
const sameAsEnglishAllowed = ['fr:impressions'];

describe('post-detail translation catalog gaps', () => {
  it('provides the previously missing strings in every locale', () => {
    const locales = fs.readdirSync(localeRoot);
    expect(locales).toHaveLength(16);
    for (const locale of locales) {
      const catalog = readCatalog(locale);
      for (const key of keys) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        expect(
          placeholders(catalog[key]),
          `${locale} ${key} placeholders`,
        ).toEqual(placeholders(english[key]));
      }
      if (locale !== 'en') {
        for (const key of translatedKeys) {
          if (sameAsEnglishAllowed.includes(`${locale}:${key}`)) continue;
          expect(catalog[key], `${locale} ${key} is translated`).not.toBe(
            english[key],
          );
        }
      }
    }
  });
});
