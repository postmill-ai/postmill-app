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
 *
 * The guard is deliberately scoped to the three KAN-1836 surfaces. Other
 * release-branch surfaces still spell the colour as a bare utility and are
 * tracked separately (KAN-1852); scanning the whole tree here would fail on
 * files this ticket does not own and would block the release test job.
 */

const SRC = path.resolve(__dirname, '../..');

const GUARDED_FILES = [
  'components/media-tools/designer/design-preview-view.tsx',
  'components/media-tools/designer/share-dialog.tsx',
  'components/media-tools/designer/panels/image-ai-tools.tsx',
];

const DEAD_UTILITY =
  /\b(?:text|bg|border|ring|fill|stroke|from|to|via)-(?:positive|negative)\b/;

describe('semantic colour tokens', () => {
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
