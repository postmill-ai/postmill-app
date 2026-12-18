import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * KAN-72 grep-guard — the auto-plug and auto-repost descriptions are shown
 * verbatim in the composer's channel settings, so a typo there is user-facing
 * copy. KAN-72 retired the past-tense wording and the missing possessive in
 * those descriptions across every social adapter. Keep them from coming back
 * in a new provider or a copy-paste. The patterns match across whitespace so
 * a line-wrapped or re-indented reintroduction still fails.
 */

const providersRoot = path.resolve(__dirname, '../../..');

const BANNED_COPY = [/reached\s+a\s+certain/, /so\s+you\s+followers/];

const collectSocialAdapterSources = (): string[] => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) {
        if (entry === 'node_modules' || entry === 'dist') continue;
        walk(full);
        continue;
      }
      if (entry === 'social.adapter.ts') {
        files.push(full);
      }
    }
  };
  walk(providersRoot);
  return files.sort();
};

describe('KAN-72 grep-guard — provider plug copy', () => {
  it('does not reintroduce the retired auto-plug wording', () => {
    const files = collectSocialAdapterSources();
    // Guard against the collector silently matching nothing.
    expect(files.length).toBeGreaterThan(30);

    const violations: string[] = [];
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      for (const banned of BANNED_COPY) {
        if (banned.test(source)) {
          violations.push(
            `${path.relative(providersRoot, file)}: ${banned.source}`
          );
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
