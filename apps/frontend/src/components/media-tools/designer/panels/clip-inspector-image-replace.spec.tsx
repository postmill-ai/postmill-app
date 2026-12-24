import React from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClipInspector } from './clip-inspector';
import { createDesignerStore, type VideoOutput } from '../designer.store';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_key: string, fallback: string, vars?: Record<string, unknown>) =>
      vars
        ? fallback.replace(/\{\{(\w+)\}\}/g, (_match, name) => String(vars[name]))
        : fallback,
}));
const toasterMock = vi.hoisted(() => ({ show: vi.fn() }));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => toasterMock,
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-media-tools-status', () => ({
  useMediaToolsStatus: () => ({ operationAvailable: () => false }),
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: vi.fn() }),
}));
const pickerMocks = vi.hoisted(() => ({
  options: null as Record<string, any> | null,
}));
vi.mock('../../use-media-picker', () => ({
  useMediaPicker: (options: Record<string, any>) => {
    pickerMocks.options = options;
    return { open: vi.fn(), close: vi.fn(), element: null as null };
  },
}));
vi.mock('./font-family-picker', () => ({ FontFamilyPicker: (): null => null }));

const mediaImportMocks = vi.hoisted(() => ({ importStock: vi.fn() }));
vi.mock('@postmill-ai/frontend/components/media-tools/media-import', () => ({
  useImportStockMedia: () => mediaImportMocks.importStock,
}));

beforeEach(() => {
  pickerMocks.options = null;
  mediaImportMocks.importStock.mockReset();
  toasterMock.show.mockReset();
});
afterEach(cleanup);

const makeStore = () => {
  const store = createDesignerStore();
  store.getState().loadDesign(
    {
      version: 14,
      mode: 'video',
      outputs: [
        {
          id: 'output',
          formatId: 'square',
          name: 'Square',
          width: 500,
          height: 500,
          fps: 30,
          durationMs: 10000,
          tracks: [
            {
              id: 'image-track',
              type: 'image',
              clips: [
                {
                  id: 'image-clip',
                  startMs: 0,
                  endMs: 1000,
                  src: '/uploads/base.png',
                  fileId: 'base-1',
                },
              ],
            },
          ],
        },
      ],
    } as any,
    'clip-image',
    'Clip image'
  );
  return store;
};

const firstClip = (store: ReturnType<typeof makeStore>) =>
  (store.getState().doc.outputs[0] as VideoOutput).tracks[0].clips[0];

const renderInspector = (store: ReturnType<typeof makeStore>) =>
  render(<ClipInspector store={store} outputIndex={0} trackId="image-track" clipId="image-clip" />);

const onSelect = () =>
  pickerMocks.options!.onSelect as (item: Record<string, unknown>) => Promise<unknown>;

const pickedItem = {
  source: 'stock',
  url: 'https://cdn.example.test/preview.png',
  width: 400,
  height: 300,
  type: 'image',
  stockSource: 'vecteezy',
  id: 'vecteezy-1',
  stockType: 'photo',
};

describe('ClipInspector image replacement', () => {
  it('rejects a frozen output before minting a content-pack import', async () => {
    const store = makeStore();
    store.getState().setOutputFrozen(0, true);
    mediaImportMocks.importStock.mockResolvedValue({
      source: 'file', url: '/uploads/licensed.png', fileId: 'licensed-1',
      width: 400, height: 300, type: 'image',
    });
    renderInspector(store);

    let outcome: unknown;
    await act(async () => {
      outcome = await onSelect()(pickedItem);
    });

    expect(outcome).toBe(false);
    expect(mediaImportMocks.importStock).not.toHaveBeenCalled();
    expect(firstClip(store).src).toBe('/uploads/base.png');
    expect(toasterMock.show).toHaveBeenCalledWith(
      'This format is frozen. Unfreeze it to edit.',
      'warning'
    );
  });

  it('notifies where a content-pack replacement import landed if the output freezes during import', async () => {
    const store = makeStore();
    let resolveImport!: (value: Record<string, unknown>) => void;
    mediaImportMocks.importStock.mockReturnValue(
      new Promise((resolve) => {
        resolveImport = resolve;
      })
    );
    renderInspector(store);

    let pending!: Promise<unknown>;
    await act(async () => {
      pending = onSelect()(pickedItem);
    });
    act(() => store.getState().setOutputFrozen(0, true));
    let outcome: unknown;
    await act(async () => {
      resolveImport({
        source: 'file', url: '/uploads/licensed.png', fileId: 'licensed-1',
        width: 400, height: 300, type: 'image',
      });
      outcome = await pending;
    });

    expect(outcome).toBe(false);
    expect(firstClip(store).src).toBe('/uploads/base.png');
    expect(toasterMock.show).toHaveBeenCalledWith(
      'This format is frozen. Unfreeze it to edit. Saved to Files',
      'warning',
      '/files?highlight=licensed-1',
      'Open Files',
      true
    );
  });
});
