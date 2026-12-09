import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SUPPORTED_LANGUAGES } from '@postmill-ai/helpers/translation/languages';

const requiredKeys = [
  'set_up_media_generation',
  'open_a_studio',
  'connect_a_channel',
  'create_your_first_post',
  'open_inbox',
  'create_a_post',
  'posts_empty_title',
  'empty_state_clear_filters_description',
  'clear_filters',
  'posts_empty_description',
  'posts_no_channels_description',
  'no_brands_yet_title',
  'create_first_brand',
  'files_no_filtered_results',
  'files_empty_description',
  'upload_your_first_file',
  'analytics_posts_empty_description',
  'shortlinks_no_filtered_results',
  'shortlinks_empty_description',
  'shortlinks_no_stats_description',
  'no_links_yet',
  'no_stats_for_provider',
  'set_up_short_links',
  'create_post_with_link',
  'watchlist_empty_title',
  'add_first_watched_account',
  'home_schedule_empty_title',
  'home_inbox_empty_title',
  'home_recommendations_empty_title',
  'home_recommendations_empty_description',
];

const localeRoot = path.resolve(
  __dirname,
  '../../../../../libraries/react-shared-libraries/src/translation/locales'
);
const readCatalog = (locale: string) =>
  JSON.parse(
    fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8')
  ) as Record<string, unknown>;

describe('onboarding empty-state locale catalogs', () => {
  it.each(SUPPORTED_LANGUAGES)(
    '%s contains every new empty-state key with a nonempty translation',
    (locale) => {
      const catalog = readCatalog(locale);
      for (const key of requiredKeys) {
        expect(catalog[key], `${locale}:${key}`).toBeTypeOf('string');
        expect(String(catalog[key]).trim().length, `${locale}:${key}`).toBeGreaterThan(0);
      }
    }
  );

  it('keeps the shared English action and filtered copy aligned', () => {
    const catalog = readCatalog('en');
    expect(catalog.connect_a_channel).toBe('Connect a channel');
    expect(catalog.create_your_first_post).toBe('Create your first post');
    expect(catalog.empty_state_clear_filters_description).toBe(
      'Clear the filters to see your content again.'
    );
    expect(catalog.clear_filters).toBe('Clear filters');
    expect(catalog.shortlinks_empty_description).toBe(
      'Short links replace long URLs in your posts and count the clicks. They are created when you post a link.'
    );
    expect(catalog.shortlinks_no_stats_description).toBe(
      'Short links still replace long URLs in your posts. They are created when you post a link.'
    );
    expect(catalog.no_links_yet).toBe('No short links have been created yet.');
    expect(catalog.no_stats_for_provider).toBe(
      "Your active short-link provider doesn't expose click analytics."
    );
  });
});
