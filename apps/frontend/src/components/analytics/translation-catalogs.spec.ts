import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SUPPORTED_LANGUAGES } from '@postmill-ai/helpers/translation/languages';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../libraries/react-shared-libraries/src/translation/locales',
);
const englishStrings = {
  analytics_overview_channel_activity_note:
    'Totals cover all activity on connected channels, including posts made outside Postmill.',
  no_postmill_posts_period: 'No posts published from Postmill in this period',
  overview_counts_elsewhere: 'Overview also counts activity on posts made elsewhere.',
  analytics_posts_page_out_of_range_title: 'This page has no posts',
  analytics_posts_page_out_of_range_description:
    'The posts list changed while you were browsing. Go to the last page to see the remaining posts.',
  analytics_posts_go_to_page: 'Go to page {{page}}',
  published_earlier: 'Published earlier',
};

describe('analytics translation catalogs', () => {
  it.each(SUPPORTED_LANGUAGES)('%s localizes the post list explanations', (locale) => {
    const catalog = JSON.parse(
      fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8'),
    ) as Record<string, unknown>;

    for (const [key, english] of Object.entries(englishStrings)) {
      expect(catalog[key], `${locale}:${key}`).toBeTypeOf('string');
      expect(String(catalog[key]).trim().length, `${locale}:${key}`).toBeGreaterThan(0);
      if (locale === 'en') {
        expect(catalog[key], `${locale}:${key}`).toBe(english);
      } else {
        expect(catalog[key], `${locale}:${key} is translated`).not.toBe(english);
      }
    }
  });
});
