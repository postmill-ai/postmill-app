import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SUPPORTED_LANGUAGES } from '@postmill-ai/helpers/translation/languages';

const sourceDirectory = path.resolve(__dirname);
const sourceFiles = [
  'comment.inbox.tsx',
  'comment.inbox.filters.tsx',
  'comment.card.tsx',
  'filters/replies.filter.bar.tsx',
];
const inboxKeys = [
  ...new Set(
    sourceFiles.flatMap((file) =>
      [
        ...fs
          .readFileSync(path.join(sourceDirectory, file), 'utf8')
          .matchAll(/\bt\('(comment_inbox\.[^']+)'/g),
      ].map((match) => match[1])
    )
  ),
].sort();
const campaignKeys = [
  'campaign_comments.upgrade_required',
  'campaign_comments.failed_to_load',
];
const requiredKeys = ['inbox', 'inbox_description', ...inboxKeys, ...campaignKeys];
const localeRoot = path.resolve(
  __dirname,
  '../../../../../libraries/react-shared-libraries/src/translation/locales'
);
const readCatalog = (locale: string) =>
  JSON.parse(
    fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8')
  ) as Record<string, unknown>;

describe('comment inbox locale catalogs', () => {
  it('extracts the complete inbox key set', () => {
    expect(inboxKeys).toContain('comment_inbox.no_comments');
    expect(inboxKeys).toContain('comment_inbox.no_filtered_results');
    expect(inboxKeys).toContain('comment_inbox.clear_filters');
    expect(inboxKeys).toContain('comment_inbox.filter_unread_only');
  });

  it.each(SUPPORTED_LANGUAGES)(
    '%s contains every inbox key with a nonempty translation',
    (locale) => {
      const catalog = readCatalog(locale);
      for (const key of requiredKeys) {
        expect(catalog[key], `${locale}:${key}`).toBeTypeOf('string');
        expect(String(catalog[key]).trim().length, `${locale}:${key}`).toBeGreaterThan(0);
      }
    }
  );

  it('keeps the English copy and comments-metric label aligned with KAN-119', () => {
    const catalog = readCatalog('en');
    expect(catalog.inbox).toBe('Inbox');
    expect(catalog.inbox_description).toBe(
      'Comments and replies on your posts from every channel, in one place.'
    );
    expect(catalog['comment_inbox.search']).toBe('Search the inbox…');
    expect(catalog['comment_inbox.no_comments']).toBe('No comments yet.');
    expect(catalog['comment_inbox.no_comments_description']).toBe(
      'Comments on your published posts will show up here.'
    );
    expect(catalog['comment_inbox.no_filtered_results']).toBe(
      'Nothing matches these filters'
    );
    expect(catalog['comment_inbox.clear_filters']).toBe('Clear filters');
    expect(catalog['campaign_comments.upgrade_required']).toBe(
      'Replies not available on your current plan'
    );
    expect(catalog['campaign_comments.failed_to_load']).toBe('Failed to load replies');
    expect(catalog.replies).toBe('Replies');
  });
});
