import type { DesignerOutput } from './designer.store';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { FILTER_DESCRIPTORS } from '@postmill-ai/nestjs-libraries/media/designer-doc/filter-descriptors';
import { actionLabelKey, type DesignerAction } from './actions';
import { createDesignerStore } from './designer.store';
import { usePixelOps } from './use-pixel-ops';
import fs from 'node:fs';
import path from 'node:path';

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useDecisionModal: () => ({ open: vi.fn() }),
  useModals: () => ({ openModal: vi.fn() }),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

/** A German slice of the real catalog — the point of the fix is the lookup key. */
const catalog = vi.hoisted<Record<string, string>>(() => ({
  designer_last_filter: 'Letzter Filter',
  designer_filter_blur: 'Weichzeichnen',
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string) => catalog[key] ?? fallback,
}));

const localeRoot = path.resolve(
  __dirname,
  '../../../../../../libraries/react-shared-libraries/src/translation/locales',
);

const readCatalog = (locale: string) => JSON.parse(
  fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8'),
) as Record<string, string>;

describe('Filter ▸ Last Filter command label', () => {
  it('uses a stable label key for the default command', () => {
    const action = {
      id: 'filter-last',
      label: () => 'Last Filter',
      labelKey: () => 'designer_last_filter',
    } as DesignerAction;

    expect(actionLabelKey(action)).toBe('designer_last_filter');
  });

  it('uses the applied filter name as a stable label key instead of a dynamic English slug', () => {
    const action = {
      id: 'filter-last',
      label: () => 'Gaussian Blur',
      labelKey: () => 'designer_filter_gaussian-blur',
    } as DesignerAction;

    expect(actionLabelKey(action)).toBe('designer_filter_gaussian-blur');
  });

  it('resolves the applied filter through its localized catalog entry', async () => {
    const store = createDesignerStore();
    store.getState().addElement({
      id: '', type: 'shape', shape: 'rect', x: 0, y: 0, width: 10, height: 10,
      rotation: 0, opacity: 1, locked: false, hidden: false,
    });
    store.getState().setSelectedIds([(store.getState().doc.outputs[0] as DesignerOutput).children[0].id]);

    const { result } = renderHook(() => usePixelOps({ store, fetchFn: vi.fn() }));
    expect(result.current.lastFilterKey()).toBe('designer_last_filter');
    expect(result.current.lastFilterLabel()).toBe('Letzter Filter');

    await act(async () => result.current.onFilter('blur'));

    expect(result.current.lastFilterKey()).toBe('designer_filter_blur');
    expect(result.current.lastFilterLabel()).toBe('Weichzeichnen');
  });

  it('catalogs every filter name in all 16 locales', () => {
    const locales = fs.readdirSync(localeRoot);
    expect(locales).toHaveLength(16);

    for (const locale of locales) {
      const catalog = readCatalog(locale);
      for (const descriptor of FILTER_DESCRIPTORS) {
        const key = `designer_filter_${descriptor.id}`;
        expect(catalog[key], `${locale} ${key}`).toBeTruthy();
      }
      if (locale !== 'en') {
        expect(catalog['designer_filter_blur'], `${locale} blur is translated`).not.toBe('Blur');
      }
    }
    expect(readCatalog('fr')['designer_filter_gaussian-blur']).toBe('Flou gaussien');

    // Extrude and Pinch must stay distinct so Filter ▸ Last Filter names the
    // filter it will actually re-run (Photoshop zh-CN: 凸出 vs 挤压).
    const zh = readCatalog('zh');
    expect(zh['designer_filter_extrude']).toBe('凸出');
    expect(zh['designer_filter_pinch']).toBe('挤压');
    expect(zh['designer_filter_extrude']).not.toBe(zh['designer_filter_pinch']);
  });
});
