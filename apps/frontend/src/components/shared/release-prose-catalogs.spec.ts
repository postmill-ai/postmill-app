import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SUPPORTED_LANGUAGES } from '@postmill-ai/helpers/translation/languages';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../libraries/react-shared-libraries/src/translation/locales'
);

const englishProse = {
  campaign_new_post: 'New post',
  campaign_add_channel: 'Add channel',
  team_notes: 'Team notes',
  analytics_this_period: 'This period',
  analytics_previous_period: 'Previous period',
  analytics_chart_metric: 'Chart metric',
  setup_ai_use_own_key: 'Use my own AI key',
  setup_complete_failed:
    'Could not complete setup. Please try again — if it keeps failing, contact support@postmill.ai.',
  my_designs_panel_delete_description: 'This will permanently delete "{{name}}".',
  designer_add_page: 'Add page',
  designer_outpaint_scope: 'Expand what?',
};

const readCatalog = (locale: string) =>
  JSON.parse(
    fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8')
  ) as Record<string, string>;

describe('release prose translation catalogs', () => {
  it.each(SUPPORTED_LANGUAGES)('%s localizes every release prose value', (locale) => {
    const catalog = readCatalog(locale);

    for (const [key, english] of Object.entries(englishProse)) {
      expect(catalog[key], `${locale}:${key}`).toBeTypeOf('string');
      expect(catalog[key].trim().length, `${locale}:${key}`).toBeGreaterThan(0);
      if (locale === 'en') {
        expect(catalog[key], `${locale}:${key}`).toBe(english);
      } else {
        expect(catalog[key], `${locale}:${key} is translated`).not.toBe(english);
      }
    }
  });

  it.each(SUPPORTED_LANGUAGES.filter((locale) => locale !== 'en'))(
    '%s preserves user interpolation and the support address',
    (locale) => {
      const catalog = readCatalog(locale);
      expect(catalog.my_designs_panel_delete_description).toContain('{{name}}');
      expect(catalog.setup_complete_failed).toContain('support@postmill.ai');
    }
  );
});
