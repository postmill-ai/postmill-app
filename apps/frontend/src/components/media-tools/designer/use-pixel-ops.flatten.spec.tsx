import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { createDesignerStore, type DesignerOutput } from './designer.store';
import { usePixelOps } from './use-pixel-ops';

const decisionMock = vi.hoisted(() => ({ open: vi.fn() }));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useDecisionModal: () => decisionMock,
  useModals: () => ({ openModal: vi.fn() }),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

const storeWithSmartFilter = () => {
  const store = createDesignerStore(400, 400);
  store.getState().addElement({
    id: 'layer',
    type: 'image',
    src: '/baked.png',
    originalSrc: '/original.png',
    x: 0,
    y: 0,
    width: 200,
    height: 200,
    rotation: 0,
    opacity: 1,
    locked: false,
    hidden: false,
    smartFilters: [{ id: 'blur', params: {} }],
  });
  store.getState().setSelectedIds(['layer']);
  return store;
};

const layer = (store: ReturnType<typeof storeWithSmartFilter>) =>
  (store.getState().doc.outputs[0] as DesignerOutput).children.find((el) => el.id === 'layer')!;

const controlledDecision = () => {
  let resolve!: (value: boolean) => void;
  const pending = new Promise<boolean>((r) => {
    resolve = r;
  });
  decisionMock.open.mockReturnValue(pending);
  return resolve;
};

describe('onFlattenFilters', () => {
  it('does not push the peer change when updateElement refuses a changed target', async () => {
    const store = storeWithSmartFilter();
    const resolve = controlledDecision();
    const { result } = renderHook(() => usePixelOps({ store, fetchFn: vi.fn() }));

    let flattening!: Promise<void>;
    await act(async () => {
      flattening = result.current.onFlattenFilters();
    });
    expect(decisionMock.open).toHaveBeenCalledTimes(1);

    const doc = store.getState().doc;
    const output = doc.outputs[0] as DesignerOutput;
    store.getState().replaceDocTrusted({
      ...doc,
      outputs: [
        {
          ...output,
          children: output.children.map((el) => ({
            ...el,
            opacity: 0.4,
            locked: true,
          })),
        },
      ],
    });
    const historyBefore = store.getState().history;
    const labelsBefore = store.getState().historyLabels;
    const indexBefore = store.getState().historyIndex;

    await act(async () => {
      resolve(true);
      await flattening;
    });

    expect(store.getState().history).toBe(historyBefore);
    expect(store.getState().historyLabels).toBe(labelsBefore);
    expect(store.getState().historyIndex).toBe(indexBefore);
    expect(layer(store)).toMatchObject({
      opacity: 0.4,
      locked: true,
      smartFilters: [{ id: 'blur', params: {} }],
      originalSrc: '/original.png',
    });
  });

  it('flattens an unchanged target and records one history entry', async () => {
    const store = storeWithSmartFilter();
    decisionMock.open.mockResolvedValue(true);
    const indexBefore = store.getState().historyIndex;
    const { result } = renderHook(() => usePixelOps({ store, fetchFn: vi.fn() }));

    await act(async () => {
      await result.current.onFlattenFilters();
    });

    expect(layer(store)).toMatchObject({
      src: '/baked.png',
      smartFilters: undefined,
      originalSrc: undefined,
      originalFileId: undefined,
    });
    expect(store.getState().historyIndex).toBe(indexBefore + 1);
  });
});
