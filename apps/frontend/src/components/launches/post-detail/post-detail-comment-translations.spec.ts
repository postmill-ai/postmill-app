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

// Missing strings from comment.thread.tsx and comment.composer.tsx that were
// found while reviewing KAN-241 / PR #693.
const threadKeys = [
  'action_items',
  'assignee_placeholder',
  'comments_not_available_channel',
  'key_points',
  'like_comment',
  'load_more_comments',
  'loading_comments',
  'no_comments_yet',
  'reply_to_comment',
  'show_less_replies',
  'show_more_replies',
  'summarize_comments',
  'summarizing_comments',
];

const composerKeys = [
  'ai_draft',
  'ai_draft_failed',
  'ai_drafting',
  'comment_reply_channel_reconnect_required',
  'failed_to_send',
  'reply_input',
  'replying_as',
  'summarize',
  'summarize_failed',
  'summarizing',
  'upgrade_now',
  'write_a_reply',
];

const keys = [...threadKeys, ...composerKeys];

describe('post-detail comment translation catalogs', () => {
  it('has every missing comment key in every locale with matching placeholders', () => {
    const english = readCatalog('en');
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
        if (locale !== 'en') {
          expect(catalog[key], `${locale} ${key} is translated`).not.toBe(
            english[key],
          );
        }
      }
    }
  });

  it('keeps the composer summarizing label aligned with its summarize action', () => {
    for (const locale of fs.readdirSync(localeRoot)) {
      expect(readCatalog(locale).summarizing, `${locale} summarizing`).toContain(
        '📋',
      );
    }
  });
});
