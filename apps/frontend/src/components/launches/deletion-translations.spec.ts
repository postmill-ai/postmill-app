import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../libraries/react-shared-libraries/src/translation/locales',
);
const readCatalog = (locale: string) =>
  JSON.parse(
    fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8'),
  ) as Record<string, string>;
const locales = fs.readdirSync(localeRoot).sort();
const english = readCatalog('en');

describe('remote deletion translation catalogs', () => {
  it('uses a statement for the menu label and a question for the dialog title', () => {
    for (const locale of locales) {
      const catalog = readCatalog(locale);
      const menu = catalog['delete_from_platforms_menu'];
      expect(menu, `${locale} delete_from_platforms_menu`).toBeTruthy();
      expect(menu.trim(), `${locale} menu label is not a question`).not.toMatch(
        /[?？]\s*$/,
      );
      expect(
        catalog['delete_from_platforms_too'],
        `${locale} delete_from_platforms_too`,
      ).toBeTruthy();
      if (locale !== 'en') {
        expect(
          menu,
          `${locale} menu label is translated`,
        ).not.toBe(english['delete_from_platforms_menu']);
      }
    }

    expect(english['delete_from_platforms_menu']).toBe(
      'Delete from platforms too',
    );
    expect(english['delete_from_platforms_too']).toBe(
      'Delete from platforms too?',
    );
  });

  it('matches the failed-delete toast fallback', () => {
    expect(english['post_delete_failed']).toBe('Failed to delete post');
    for (const locale of locales) {
      expect(
        readCatalog(locale)['post_delete_failed'],
        `${locale} post_delete_failed`,
      ).toBeTruthy();
    }
  });

  it('explains manual cleanup after a legacy multi-story deletion', () => {
    const key = 'remote_delete_error_manual_cleanup_required';
    expect(english[key]).toBe(
      'Earlier stories from this post were published before Postmill kept their IDs. Remove them in Facebook.',
    );
    for (const locale of locales) {
      expect(readCatalog(locale)[key], `${locale} ${key}`).toBeTruthy();
    }
  });

  it('explains manual cleanup after a legacy Telegram album deletion', () => {
    const key = 'remote_delete_error_manual_cleanup_required_telegram';
    expect(english[key]).toBe(
      'This Telegram album was published before Postmill kept every message ID. Remove the remaining photos or videos in Telegram.',
    );
    for (const locale of locales) {
      expect(readCatalog(locale)[key], `${locale} ${key}`).toBeTruthy();
    }
  });
});
