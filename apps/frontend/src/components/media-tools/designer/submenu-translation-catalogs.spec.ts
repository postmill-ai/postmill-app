import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { renderHook } from '@testing-library/react';
import { submenuLabelKey, useDesignerActions, type DesignerActionCtx } from './actions';
import { createDesignerStore } from './designer.store';

const localeRoot = path.resolve(
  __dirname,
  '../../../../../../libraries/react-shared-libraries/src/translation/locales',
);
const readCatalog = (locale: string) => JSON.parse(
  fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8'),
) as Record<string, string>;
const locales = fs.readdirSync(localeRoot);
const english = readCatalog('en');

/**
 * KAN-1966: menu-bar.tsx renders every submenu heading through
 * `t(submenuLabelKey(name), name)`. The keys are generated at runtime, so a
 * literal `t('…')` sweep cannot see them; these are the only headings in every
 * locale. Includes the Filter families, which are generated from
 * FILTER_FAMILY_LABELS, and Layer ▸ New ▸ New Track, which only exists in video
 * mode, so the registry is sampled in both modes and with a selected layer.
 */
const SUBMENU_COUNT = 21;

/**
 * Genuine cognates / established loanwords that are spelled as in English:
 * "Clip" (de/es/fr/it/nl), "Pathfinder" (fr/id/nl/pl/vi), "Symbol" (de/pl) and
 * "Video" (de/id/it/nl/tr/vi).
 */
const SUBMENU_TWIN_EXCEPTIONS = new Set([
  'de:designer_submenu_clip',
  'de:designer_submenu_symbol',
  'de:designer_submenu_video',
  'es:designer_submenu_clip',
  'fr:designer_submenu_clip',
  'fr:designer_submenu_pathfinder',
  'id:designer_submenu_pathfinder',
  'id:designer_submenu_video',
  'it:designer_submenu_clip',
  'it:designer_submenu_video',
  'nl:designer_submenu_clip',
  'nl:designer_submenu_pathfinder',
  'nl:designer_submenu_video',
  'pl:designer_submenu_pathfinder',
  'pl:designer_submenu_symbol',
  'tr:designer_submenu_video',
  'vi:designer_submenu_pathfinder',
  'vi:designer_submenu_video',
]);

const collectSubmenuNames = (): Set<string> => {
  const store = createDesignerStore();
  const ctx = {
    lastFilterLabel: () => 'Last Filter',
    pdesignExporting: false,
  } as unknown as DesignerActionCtx;
  const names = new Set<string>();
  const collect = () => {
    const { result, unmount } = renderHook(() => useDesignerActions(store, ctx));
    for (const action of result.current) {
      if (action.submenu) names.add(action.submenu);
      for (const name of action.submenuPath ?? []) names.add(name);
    }
    unmount();
  };
  collect(); // image mode, no selection
  store.getState().addLayer('fill'); // selected layer surfaces the Filter families
  collect();
  store.getState().setMode('video'); // video mode surfaces Layer ▸ New ▸ New Track
  collect();
  return names;
};

describe('Designer submenu heading catalogs (KAN-1966)', () => {
  it('carries every submenu heading, translated, in every locale', () => {
    const names = collectSubmenuNames();
    expect(names.size).toBe(SUBMENU_COUNT);

    for (const locale of locales) {
      const catalog = readCatalog(locale);
      for (const name of names) {
        const key = submenuLabelKey(name);
        expect(english[key], `en ${key} matches the action heading`).toBe(name);
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
        if (locale !== 'en' && !SUBMENU_TWIN_EXCEPTIONS.has(`${locale}:${key}`)) {
          expect(catalog[key], `${locale} ${key} is translated`).not.toBe(english[key]);
        }
      }
    }
  });
});
