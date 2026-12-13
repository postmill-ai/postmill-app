import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * `positive` and `negative` are CSS variables declared in
 * `src/app/colors.scss` (theme-adjusted for light and dark), not Tailwind
 * colour names — `tailwind.config.cjs` never registers them and there is no
 * `@theme` declaration. A utility such as `text-positive` or `bg-positive/10`
 * therefore compiles to nothing and silently drops the intended colour, which
 * is how the Designer's "Approved" banners and "Mask ready" label lost their
 * green treatment. The theme-variable form (`text-(--positive)`,
 * `bg-(--positive)/10`) is the one that compiles.
 */

const SRC = path.resolve(__dirname, '../..');

const DEAD_UTILITY =
  /\b(?:text|bg|border|ring|fill|stroke|from|to|via)-(?:positive|negative)\b/;

const sourceFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    if (!/\.(ts|tsx)$/.test(entry.name)) return [];
    if (/\.(spec|test)\.tsx?$/.test(entry.name)) return [];
    return [full];
  });

describe('semantic colour tokens', () => {
  it('never spells a positive/negative colour as a bare Tailwind utility', () => {
    const offenders = sourceFiles(SRC).flatMap((file) => {
      const hits = fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .map((line, index) => ({ line, index }))
        .filter(({ line }) => DEAD_UTILITY.test(line))
        .map(({ index }) => `${path.relative(SRC, file)}:${index + 1}`);
      return hits;
    });

    expect(offenders).toEqual([]);
  });
});
