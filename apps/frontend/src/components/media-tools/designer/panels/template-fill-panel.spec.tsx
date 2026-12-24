import type { DesignerOutput } from '../designer.store';
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TemplateFillPanel } from './template-fill-panel';
import { createDesignerStore } from '../designer.store';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

const toasterMock = vi.hoisted(() => ({ show: vi.fn() }));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => toasterMock,
}));

const pickerMocks = vi.hoisted(() => ({ openWith: vi.fn() }));
vi.mock('../../use-media-picker', () => ({
  useMediaPicker: () => ({ open: vi.fn(), openWith: pickerMocks.openWith, element: null as null }),
}));

vi.mock('../controls', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../controls')>();
  return {
    ...actual,
    ColorSwatch: ({ value, onChange }: { value: string; onChange: (hex: string) => void }) => (
      <button
        type="button"
        aria-label="color swatch"
        data-value={value}
        onClick={() => onChange('#EF4444')}
      />
    ),
  };
});

const mediaImportMocks = vi.hoisted(() => ({ importStock: vi.fn() }));
vi.mock('@postmill-ai/frontend/components/media-tools/media-import', () => ({
  useImportStockMedia: () => mediaImportMocks.importStock,
}));

beforeEach(() => {
  pickerMocks.openWith.mockReset();
  mediaImportMocks.importStock.mockReset();
  toasterMock.show.mockReset();
});
afterEach(cleanup);

const storeWithImageSlot = () => {
  const store = createDesignerStore(400, 400);
  store.getState().addElement({
    id: 'hero',
    type: 'image',
    src: '',
    x: 0,
    y: 0,
    width: 400,
    height: 300,
    rotation: 0,
    opacity: 1,
    locked: false,
    hidden: false,
    slot: { name: 'Hero image', kind: 'image' },
  });
  return store;
};

const openImageField = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Hero image' }));
  const options = pickerMocks.openWith.mock.calls[0][0] as Record<string, any>;
  return options.onSelect as (item: Record<string, unknown>) => Promise<unknown>;
};

const hero = (store: ReturnType<typeof storeWithImageSlot>) =>
  (store.getState().doc.outputs[0] as DesignerOutput).children.find((el) => el.id === 'hero')!;

describe('TemplateFillPanel image slots', () => {
  it('mints a content-pack image before storing it in the slot', async () => {
    const store = storeWithImageSlot();
    mediaImportMocks.importStock.mockResolvedValue({
      source: 'file', url: '/uploads/licensed.png', fileId: 'licensed-1',
      width: 1200, height: 800, type: 'image',
    });
    render(<TemplateFillPanel store={store} />);
    const onSelect = openImageField();

    await act(async () => {
      await onSelect({
        source: 'stock', url: 'https://cdn.example.test/preview.png', width: 1200, height: 800,
        type: 'image', stockSource: 'vecteezy', id: 'vecteezy-1', stockType: 'photo',
      });
    });

    expect(mediaImportMocks.importStock).toHaveBeenCalledWith(expect.objectContaining({
      id: 'vecteezy-1', stockSource: 'vecteezy', stockType: 'photo',
    }));
    expect(hero(store)).toMatchObject({ src: '/uploads/licensed.png', fileId: 'licensed-1' });
  });

  it('rejects a frozen format before minting a content-pack import', async () => {
    const store = storeWithImageSlot();
    store.getState().setOutputFrozen(0, true);
    render(<TemplateFillPanel store={store} />);
    const onSelect = openImageField();

    let outcome: unknown;
    await act(async () => {
      outcome = await onSelect({
        source: 'stock', url: 'https://cdn.example.test/preview.png', width: 1200, height: 800,
        type: 'image', stockSource: 'vecteezy', id: 'vecteezy-1', stockType: 'photo',
      });
    });

    expect(outcome).toBe(false);
    expect(mediaImportMocks.importStock).not.toHaveBeenCalled();
    expect(hero(store).src).toBe('');
    expect(toasterMock.show).toHaveBeenCalledWith(
      'This format is frozen. Unfreeze it to edit.',
      'warning'
    );
  });

  it('rejects a locked layer before minting a content-pack import', async () => {
    const store = storeWithImageSlot();
    store.getState().updateElement('hero', { locked: true });
    render(<TemplateFillPanel store={store} />);
    const onSelect = openImageField();

    let outcome: unknown;
    await act(async () => {
      outcome = await onSelect({
        source: 'stock', url: 'https://cdn.example.test/preview.png', width: 1200, height: 800,
        type: 'image', stockSource: 'vecteezy', id: 'vecteezy-1', stockType: 'photo',
      });
    });

    expect(outcome).toBe(false);
    expect(mediaImportMocks.importStock).not.toHaveBeenCalled();
    expect(hero(store).src).toBe('');
    expect(toasterMock.show).toHaveBeenCalledWith('Layer is locked', 'warning');
  });

  it('keeps a content-pack import failure out of the slot', async () => {
    const store = storeWithImageSlot();
    mediaImportMocks.importStock.mockRejectedValue(new Error('Licensed download unavailable'));
    render(<TemplateFillPanel store={store} />);
    const onSelect = openImageField();

    let outcome: unknown;
    await act(async () => {
      outcome = await onSelect({
        source: 'stock', url: 'https://cdn.example.test/preview.png', width: 1200, height: 800,
        type: 'image', stockSource: 'vecteezy', id: 'vecteezy-1', stockType: 'photo',
      });
    });

    expect(outcome).toBe(false);
    expect(toasterMock.show).toHaveBeenCalledWith('Licensed download unavailable', 'warning');
    expect(hero(store).src).toBe('');
  });

  it('does not record a history entry when a remote change rejects the fill', async () => {
    const store = storeWithImageSlot();
    let resolveImport!: (value: Record<string, unknown>) => void;
    mediaImportMocks.importStock.mockReturnValue(
      new Promise((resolve) => {
        resolveImport = resolve;
      })
    );
    render(<TemplateFillPanel store={store} />);
    const onSelect = openImageField();

    let pending!: Promise<unknown>;
    await act(async () => {
      pending = onSelect({
        source: 'stock', url: 'https://cdn.example.test/preview.png', width: 1200, height: 800,
        type: 'image', stockSource: 'vecteezy', id: 'vecteezy-1', stockType: 'photo',
      });
    });

    const doc = store.getState().doc;
    const source = doc.outputs[0];
    store.getState().replaceDocTrusted({
      ...doc,
      outputs: [
        {
          ...source,
          frozen: true,
          children: (source as DesignerOutput).children.map((el) => ({ ...el, originId: undefined, opacity: 0.4 })),
        },
      ],
    });
    const historyBefore = store.getState().history;
    const labelsBefore = store.getState().historyLabels;
    const indexBefore = store.getState().historyIndex;

    let outcome: unknown;
    await act(async () => {
      resolveImport({
        source: 'file', url: '/uploads/licensed.png', fileId: 'licensed-1',
        width: 1200, height: 800, type: 'image',
      });
      outcome = await pending;
    });

    expect(outcome).toBe(false);
    expect(store.getState().history).toBe(historyBefore);
    expect(store.getState().historyLabels).toBe(labelsBefore);
    expect(store.getState().historyIndex).toBe(indexBefore);
    expect(hero(store)).toMatchObject({ src: '', opacity: 0.4 });
    expect(toasterMock.show).toHaveBeenCalledWith(
      'This format is frozen. Unfreeze it to edit. The licensed image was imported and saved to Files, but the slot could not be filled.',
      'warning',
      '/files?highlight=licensed-1',
      'Open Files',
      true
    );
  });

  it('rejects a fill whose target was removed by a peer during the content-pack import', async () => {
    const store = storeWithImageSlot();
    let resolveImport!: (value: Record<string, unknown>) => void;
    mediaImportMocks.importStock.mockReturnValue(
      new Promise((resolve) => {
        resolveImport = resolve;
      })
    );
    render(<TemplateFillPanel store={store} />);
    const onSelect = openImageField();

    let pending!: Promise<unknown>;
    await act(async () => {
      pending = onSelect({
        source: 'stock', url: 'https://cdn.example.test/preview.png', width: 1200, height: 800,
        type: 'image', stockSource: 'vecteezy', id: 'vecteezy-1', stockType: 'photo',
      });
    });

    const doc = store.getState().doc;
    const source = doc.outputs[0];
    store.getState().replaceDocTrusted({
      ...doc,
      outputs: [
        {
          ...source,
          children: (source as DesignerOutput).children.filter((el) => el.id !== 'hero'),
        },
      ],
    });
    const historyBefore = store.getState().history;
    const labelsBefore = store.getState().historyLabels;
    const indexBefore = store.getState().historyIndex;
    const docBeforeResolve = store.getState().doc;

    let outcome: unknown;
    await act(async () => {
      resolveImport({
        source: 'file', url: '/uploads/licensed.png', fileId: 'licensed-1',
        width: 1200, height: 800, type: 'image',
      });
      outcome = await pending;
    });

    expect(outcome).toBe(false);
    expect(store.getState().history).toBe(historyBefore);
    expect(store.getState().historyLabels).toBe(labelsBefore);
    expect(store.getState().historyIndex).toBe(indexBefore);
    expect(store.getState().doc).toBe(docBeforeResolve);
    expect((store.getState().doc.outputs[0] as DesignerOutput).children.some((el) => el.id === 'hero')).toBe(false);
    expect(toasterMock.show).toHaveBeenCalledWith(
      "This slot's layer is no longer available. The licensed image was imported and saved to Files, but the slot could not be filled.",
      'warning',
      '/files?highlight=licensed-1',
      'Open Files',
      true
    );
  });

  it('rejects a fill whose target is already gone before minting an import', async () => {
    const store = storeWithImageSlot();
    render(<TemplateFillPanel store={store} />);
    const onSelect = openImageField();

    const doc = store.getState().doc;
    const source = doc.outputs[0];
    store.getState().replaceDocTrusted({
      ...doc,
      outputs: [
        {
          ...source,
          children: (source as DesignerOutput).children.filter((el) => el.id !== 'hero'),
        },
      ],
    });

    let outcome: unknown;
    await act(async () => {
      outcome = await onSelect({
        source: 'stock', url: 'https://cdn.example.test/preview.png', width: 1200, height: 800,
        type: 'image', stockSource: 'vecteezy', id: 'vecteezy-1', stockType: 'photo',
      });
    });

    expect(outcome).toBe(false);
    expect(mediaImportMocks.importStock).not.toHaveBeenCalled();
    expect(toasterMock.show).toHaveBeenCalledWith(
      "This slot's layer is no longer available.",
      'warning'
    );
  });

  it('stores a free stock image without an unnecessary import', async () => {
    const store = storeWithImageSlot();
    render(<TemplateFillPanel store={store} />);
    const onSelect = openImageField();

    await act(async () => {
      await onSelect({
        source: 'stock', url: 'https://cdn.example.test/photo.png', width: 1200, height: 800,
        type: 'image', stockSource: 'unsplash',
      });
    });

    expect(mediaImportMocks.importStock).not.toHaveBeenCalled();
    expect(hero(store)).toMatchObject({ src: 'https://cdn.example.test/photo.png' });
  });
});

const storeWithSlots = () => {
  const store = createDesignerStore(400, 400);
  store.getState().addElement({
    id: 'headline',
    type: 'text',
    text: 'Hello',
    x: 0,
    y: 0,
    width: 240,
    height: 40,
    rotation: 0,
    opacity: 1,
    locked: false,
    hidden: false,
    slot: { name: 'Headline', kind: 'text' },
  });
  store.getState().addElement({
    id: 'accent',
    type: 'shape',
    shape: 'rect',
    x: 0,
    y: 60,
    width: 40,
    height: 40,
    fill: '#000000',
    rotation: 0,
    opacity: 1,
    locked: false,
    hidden: false,
    slot: { name: 'Accent', kind: 'color' },
  });
  return store;
};

const slotElement = (store: ReturnType<typeof storeWithSlots>, id: string) =>
  (store.getState().doc.outputs[0] as DesignerOutput).children.find((el) => el.id === id)!;

const withPeerChangeAndBlock = (
  store: ReturnType<typeof storeWithSlots>,
  block: { frozen?: boolean; lockedId?: string }
) => {
  const doc = store.getState().doc;
  const source = doc.outputs[0];
  store.getState().replaceDocTrusted({
    ...doc,
    outputs: [
      {
        ...source,
        ...(block.frozen ? { frozen: true } : {}),
        children: (source as DesignerOutput).children.map((el) => ({
          ...el,
          opacity: 0.4,
          ...(block.lockedId === el.id ? { locked: true } : {}),
        })),
      },
    ],
  });
};

describe('TemplateFillPanel text slots', () => {
  it('does not record history for a rejected edit and warns once', () => {
    const store = storeWithSlots();
    render(<TemplateFillPanel store={store} />);
    withPeerChangeAndBlock(store, { frozen: true });
    const historyBefore = store.getState().history;
    const labelsBefore = store.getState().historyLabels;
    const indexBefore = store.getState().historyIndex;

    const input = screen.getByRole('textbox');
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'Blocked' } });
    fireEvent.change(input, { target: { value: 'Still blocked' } });
    fireEvent.blur(input);

    expect(store.getState().history).toBe(historyBefore);
    expect(store.getState().historyLabels).toBe(labelsBefore);
    expect(store.getState().historyIndex).toBe(indexBefore);
    expect(slotElement(store, 'headline')).toMatchObject({
      text: 'Hello',
      opacity: 0.4,
    });
    expect(toasterMock.show).toHaveBeenCalledTimes(1);
    expect(toasterMock.show).toHaveBeenCalledWith(
      'This format is frozen. Unfreeze it to edit.',
      'warning'
    );
  });

  it('does not record history for a locked layer edit', () => {
    const store = storeWithSlots();
    render(<TemplateFillPanel store={store} />);
    withPeerChangeAndBlock(store, { lockedId: 'headline' });
    const historyBefore = store.getState().history;
    const indexBefore = store.getState().historyIndex;

    const input = screen.getByRole('textbox');
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'Blocked' } });
    fireEvent.blur(input);

    expect(store.getState().history).toBe(historyBefore);
    expect(store.getState().historyIndex).toBe(indexBefore);
    expect(slotElement(store, 'headline')).toMatchObject({
      text: 'Hello',
      opacity: 0.4,
      locked: true,
    });
    expect(toasterMock.show).toHaveBeenCalledWith('Layer is locked', 'warning');
  });

  it('does not push a peer change when a text field is blurred without an edit', () => {
    const store = storeWithSlots();
    render(<TemplateFillPanel store={store} />);
    withPeerChangeAndBlock(store, { frozen: true });
    const historyBefore = store.getState().history;

    const input = screen.getByRole('textbox');
    fireEvent.focus(input);
    fireEvent.blur(input);

    expect(store.getState().history).toBe(historyBefore);
    expect(slotElement(store, 'headline').opacity).toBe(0.4);
  });

  it('still commits an accepted edit when a later edit is rejected', () => {
    const store = storeWithSlots();
    render(<TemplateFillPanel store={store} />);
    const indexBefore = store.getState().historyIndex;

    const input = screen.getByRole('textbox');
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'Accepted' } });
    expect(slotElement(store, 'headline').text).toBe('Accepted');

    withPeerChangeAndBlock(store, { frozen: true });
    fireEvent.change(input, { target: { value: 'Rejected' } });
    expect(slotElement(store, 'headline').text).toBe('Accepted');

    fireEvent.blur(input);

    expect(store.getState().historyIndex).toBe(indexBefore + 1);
    expect(store.getState().historyLabels.at(-1)).toBe('fill_slot');
    expect(slotElement(store, 'headline')).toMatchObject({
      text: 'Accepted',
      opacity: 0.4,
    });
    expect(toasterMock.show).toHaveBeenCalledWith(
      'This format is frozen. Unfreeze it to edit.',
      'warning'
    );
  });

  it('commits one history entry after an accepted edit and blur', () => {
    const store = storeWithSlots();
    render(<TemplateFillPanel store={store} />);
    const indexBefore = store.getState().historyIndex;

    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'Updated' } });
    expect(store.getState().historyIndex).toBe(indexBefore);

    fireEvent.blur(input);
    expect(store.getState().historyIndex).toBe(indexBefore + 1);
    expect(store.getState().historyLabels.at(-1)).toBe('fill_slot');
    expect(slotElement(store, 'headline').text).toBe('Updated');
  });
});

describe('TemplateFillPanel color slots', () => {
  it('does not record history for a rejected color change', () => {
    const store = storeWithSlots();
    render(<TemplateFillPanel store={store} />);
    withPeerChangeAndBlock(store, { frozen: true });
    const historyBefore = store.getState().history;
    const labelsBefore = store.getState().historyLabels;
    const indexBefore = store.getState().historyIndex;

    fireEvent.click(screen.getByRole('button', { name: 'color swatch' }));

    expect(store.getState().history).toBe(historyBefore);
    expect(store.getState().historyLabels).toBe(labelsBefore);
    expect(store.getState().historyIndex).toBe(indexBefore);
    expect(slotElement(store, 'accent')).toMatchObject({
      fill: '#000000',
      opacity: 0.4,
    });
    expect(toasterMock.show).toHaveBeenCalledWith(
      'This format is frozen. Unfreeze it to edit.',
      'warning'
    );
  });

  it('does not record history for a locked color slot', () => {
    const store = storeWithSlots();
    render(<TemplateFillPanel store={store} />);
    withPeerChangeAndBlock(store, { lockedId: 'accent' });
    const historyBefore = store.getState().history;

    fireEvent.click(screen.getByRole('button', { name: 'color swatch' }));

    expect(store.getState().history).toBe(historyBefore);
    expect(slotElement(store, 'accent')).toMatchObject({
      fill: '#000000',
      opacity: 0.4,
      locked: true,
    });
    expect(toasterMock.show).toHaveBeenCalledWith('Layer is locked', 'warning');
  });

  it('records and applies an accepted color change', () => {
    const store = storeWithSlots();
    render(<TemplateFillPanel store={store} />);

    fireEvent.click(screen.getByRole('button', { name: 'color swatch' }));

    expect(slotElement(store, 'accent').fill).toBe('#EF4444');
    expect(store.getState().historyLabels.at(-1)).toBe('fill_slot');
  });
});
