import type { DesignerOutput } from './designer.store';
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDesignerStore, type DesignerElement } from './designer.store';
import { usePixelOps } from './use-pixel-ops';
import {
  applyKnockouts,
  knockoutRequests,
} from '@postmill-ai/nestjs-libraries/ai-designer/agents/composer/subject-knockout';

/**
 * A knockout makes the cut-out the element's pre-filter source. Adding the
 * first smart filter afterwards must therefore freeze/read the cut-out, not
 * the uncut photo the knockout replaced.
 */

const rebakeMock = vi.hoisted(() => vi.fn(async () => ({ src: '/baked.png', fileId: 'baked-file' })));

vi.mock('./smart-filters', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./smart-filters')>();
  return { ...actual, rebakeSmartFilters: rebakeMock };
});

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useDecisionModal: () => ({ open: vi.fn() }),
  useModals: () => ({ openModal: vi.fn() }),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

const postKnockoutElement = async (): Promise<DesignerElement> => {
  const element = {
    id: 'hero-el',
    originId: 'hero',
    type: 'image',
    x: 0,
    y: 0,
    width: 256,
    height: 256,
    rotation: 0,
    opacity: 1,
    locked: false,
    hidden: false,
    src: 'https://cdn.example.test/photo.jpg',
    fileId: 'orig-file',
  } as DesignerElement;
  const patches = await applyKnockouts(
    knockoutRequests(
      [{ id: 'hero', role: 'image', kind: 'image', mask: 'subject-knockout' } as any],
      [element]
    ),
    {
      removeBackground: async () => 'https://provider.test/cut.png',
      importFromUrl: async () => ({ path: '/uploads/cut.png', id: 'cut-file' }),
      warn: () => {},
    }
  );
  return { ...element, ...patches.get('hero-el')! } as DesignerElement;
};

describe('first smart filter after a subject knockout', () => {
  beforeEach(() => rebakeMock.mockClear());

  it('keeps the cut-out as the layer and its re-bake source', async () => {
    const store = createDesignerStore();
    const knockedOut = await postKnockoutElement();
    store.getState().addElement({ ...knockedOut, id: '' });
    const id = (store.getState().doc.outputs[0] as DesignerOutput).children[0].id;
    store.getState().setSelectedIds([id]);
    const { result } = renderHook(() => usePixelOps({ store, fetchFn: vi.fn() }));

    await act(async () => result.current.onFilter('blur'));
    await waitFor(() =>
      expect((store.getState().doc.outputs[0] as DesignerOutput).children[0].src).toBe('/baked.png')
    );

    const element = (store.getState().doc.outputs[0] as DesignerOutput).children[0] as DesignerElement;
    expect(element.smartFilters).toEqual([{ id: 'blur', params: {} }]);
    expect(element.originalSrc).toBe('/uploads/cut.png');
    expect(element.originalFileId).toBe('cut-file');
    expect(rebakeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        originalSrc: '/uploads/cut.png',
        src: '/uploads/cut.png',
        smartFilters: [{ id: 'blur', params: {} }],
      }),
      expect.any(Function),
      expect.anything()
    );
  });
});
