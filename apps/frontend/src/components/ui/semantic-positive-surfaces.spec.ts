import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * `positive` and `negative` are CSS variables declared in
 * `src/app/colors.scss` (theme-adjusted for light and dark), not Tailwind
 * colour names — `tailwind.config.cjs` never registers them and there is no
 * `@theme` declaration. A utility such as `text-positive` or `bg-positive/10`
 * therefore compiles to nothing and silently drops the intended colour. These
 * release-branch surfaces lost their green treatment that way (KAN-1852).
 * The theme-variable form (`text-(--positive)`, `bg-(--positive)/10`) is the
 * one that compiles.
 *
 * The guard is scoped to the KAN-1852 files. The Designer "Approved" banners
 * and "Mask ready" label are fixed under KAN-1836, and scanning every file
 * would couple this guard to PRs that have not landed yet.
 */

const SRC = path.resolve(__dirname, '../..');

const GUARDED_FILES = [
  'components/composer/content-qa/preflight.panel.tsx',
  'components/composer/delay.component.tsx',
  'components/dashboard/widgets/channels.widget.tsx',
  'components/launches/calendar/public-calendar.tsx',
  'components/launches/delete-post.modal.tsx',
  'components/media-tools/designer/designer-title.tsx',
  'components/media-tools/designer/panels/history-panel.tsx',
  'components/settings/brand/knowledge-base.tsx',
];

const DEAD_UTILITY =
  /\b(?:text|bg|border|ring|fill|stroke|from|to|via)-(?:positive|negative)\b/;

describe('release semantic colour tokens', () => {
  it.each(GUARDED_FILES)(
    '%s never spells a positive/negative colour as a bare Tailwind utility',
    (file) => {
      const full = path.join(SRC, file);
      expect(fs.existsSync(full), `${file} should exist`).toBe(true);

      const offenders = fs
        .readFileSync(full, 'utf8')
        .split('\n')
        .map((line, index) => ({ line, index }))
        .filter(({ line }) => DEAD_UTILITY.test(line))
        .map(({ index }) => `${file}:${index + 1}`);

      expect(offenders).toEqual([]);
    },
  );
});
