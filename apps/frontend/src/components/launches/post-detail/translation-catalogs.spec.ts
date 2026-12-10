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

// New draft rail strings introduced by KAN-94 — the review required them in
// every catalog so non-English users stop seeing the English t() fallbacks.
const keys = [
  'no_date_yet',
  'draft_best_time',
  'best_time_unavailable',
  'no_best_time_yet',
  'suggested_times',
  'approve_before_schedule',
  'draft_approved',
  'draft_rejected',
  'approve_failed',
  'reject_failed',
  'draft_scheduled',
  'schedule_failed',
  'draft_date_updated',
  'date_update_failed',
  'edit_draft',
  'reject',
  'copy_post_id_support',
  'post_id_copied',
  'network_error_try_again',
  'results_after_publish',
];
const english = readCatalog('en');

describe('draft rail translation catalogs', () => {
  it('provides every draft rail string in all 16 locales', () => {
    const locales = fs.readdirSync(localeRoot);
    expect(locales).toHaveLength(16);
    for (const locale of locales) {
      const catalog = readCatalog(locale);
      for (const key of keys) {
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        if (locale !== 'en') {
          expect(catalog[key], `${locale} ${key} is translated`).not.toBe(
            english[key],
          );
        }
      }
    }
  });
});
