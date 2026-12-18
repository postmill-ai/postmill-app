import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasInspector } from './canvas-inspector';
import { createDesignerStore, type VideoOutput } from '../designer.store';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ orgId: 'org-1' }),
}));
vi.mock('./use-brand-colors', () => ({ useBrandColors: () => [] }));
const toasterMock = vi.hoisted(() => ({ show: vi.fn() }));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => toasterMock,
}));

const pickerMocks = vi.hoisted(() => ({
  options: null as Record<string, any> | null,
}));
vi.mock('../../use-media-picker', () => ({
  useMediaPicker: (options: Record<string, any>) => {
    pickerMocks.options = options;
    return { open: vi.fn(), element: null };
  },
}));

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

const videoStore = () => {
  const store = createDesignerStore(400, 400);
  store.getState().setMode('video');
  return store;
};

const output = (store: ReturnType<typeof videoStore>) =>
  store.getState().doc.outputs[0] as VideoOutput;

describe('CanvasInspector video background', () => {
  it('offers the Designer color presets without exposing image-only controls', () => {
    const store = videoStore();
    render(<CanvasInspector store={store} />);

    expect(screen.getByText('Background')).toBeTruthy();
    expect(screen.getByText('Custom color')).toBeTruthy();
    expect(screen.getByText('Duration · {{fps}} fps')).toBeTruthy();
    expect(screen.queryByText('Canvas size')).toBeNull();
    expect(screen.queryByText('Gradient')).toBeNull();
    expect(screen.queryByText('Texture')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Blue', exact: true }));

    expect(output(store).bg).toEqual({ type: 'color', color: '#2B5CD3' });
    expect('background' in output(store)).toBe(false);
    expect(screen.getByRole('button', { name: 'Blue', exact: true }).className).toContain('border-designerAccent');
  });

  it('applies and displays a custom video background color', () => {
    const store = videoStore();
    render(<CanvasInspector store={store} />);

    fireEvent.click(screen.getByRole('button', { name: '#000000', exact: true }));
    const hex = screen.getByRole('textbox', { name: 'Hex color' });
    fireEvent.change(hex, { target: { value: '#B61A32' } });
    fireEvent.keyDown(hex, { key: 'Enter' });

    expect(output(store).bg).toEqual({ type: 'color', color: '#B61A32' });
    expect(screen.getByRole('button', { name: '#B61A32', exact: true })).toBeTruthy();
  });
});

describe('CanvasInspector gradient history', () => {
  it('commits a stop drag once and restores the prior background with one Undo', () => {
    const store = createDesignerStore(400, 400);
    render(<CanvasInspector store={store} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Gradient', exact: true }));
    const before = store.getState().doc;
    const historyBefore = store.getState().history.length;
    const stop = document.querySelector('[data-stop-index="0"]')!;

    act(() => {
      fireEvent.pointerDown(stop, { pointerId: 1, clientX: 10 });
      fireEvent.pointerMove(stop, { pointerId: 1, clientX: 20 });
      fireEvent.pointerMove(stop, { pointerId: 1, clientX: 30 });
    });
    expect(store.getState().history.length).toBe(historyBefore);
    act(() => {
      fireEvent.pointerUp(stop, { pointerId: 1 });
    });

    expect(store.getState().history.length).toBe(historyBefore + 1);
    act(() => store.getState().undo());
    expect(store.getState().doc).toBe(before);
  });

  it('commits an added stop as one history entry', () => {
    const store = createDesignerStore(400, 400);
    render(<CanvasInspector store={store} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Gradient', exact: true }));
    const historyBefore = store.getState().history.length;

    fireEvent.click(screen.getByRole('button', { name: 'Add stop', exact: true }));

    expect(store.getState().history.length).toBe(historyBefore + 1);
  });

  it('commits a Linear/Radial switch as one history entry', () => {
    const store = createDesignerStore(400, 400);
    render(<CanvasInspector store={store} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Gradient', exact: true }));
    const historyBefore = store.getState().history.length;

    fireEvent.click(screen.getByRole('radio', { name: 'Radial', exact: true }));

    expect(store.getState().history.length).toBe(historyBefore + 1);
  });
});

describe('CanvasInspector background image', () => {
  it('mints a content-pack image before setting it as the background', async () => {
    const store = createDesignerStore(400, 400);
    mediaImportMocks.importStock.mockResolvedValue({
      source: 'file', url: '/uploads/licensed.png', fileId: 'licensed-1',
      width: 400, height: 300, type: 'image',
    });
    render(<CanvasInspector store={store} />);
    const onSelect = pickerMocks.options!.onSelect as (item: Record<string, unknown>) => Promise<unknown>;

    let outcome: unknown;
    await act(async () => {
      outcome = await onSelect({
        source: 'stock', url: 'https://cdn.example.test/preview.png', width: 400, height: 300,
        type: 'image', stockSource: 'vecteezy', id: 'vecteezy-1', stockType: 'photo',
      });
    });

    expect(outcome).toEqual(['licensed-1']);
    expect(mediaImportMocks.importStock).toHaveBeenCalledWith(expect.objectContaining({
      id: 'vecteezy-1', stockSource: 'vecteezy', stockType: 'photo',
    }));
    expect((store.getState().doc.outputs[0] as any).bg).toMatchObject({
      type: 'image', src: '/uploads/licensed.png', fileId: 'licensed-1',
    });
  });

  it('rejects a frozen format before minting a content-pack background import', async () => {
    const store = createDesignerStore(400, 400);
    store.getState().setOutputFrozen(0, true);
    mediaImportMocks.importStock.mockResolvedValue({
      source: 'file', url: '/uploads/licensed.png', fileId: 'licensed-1',
      width: 400, height: 300, type: 'image',
    });
    render(<CanvasInspector store={store} />);
    const onSelect = pickerMocks.options!.onSelect as (item: Record<string, unknown>) => Promise<unknown>;

    let outcome: unknown;
    await act(async () => {
      outcome = await onSelect({
        source: 'stock', url: 'https://cdn.example.test/preview.png', width: 400, height: 300,
        type: 'image', stockSource: 'vecteezy', id: 'vecteezy-1', stockType: 'photo',
      });
    });

    expect(outcome).toBe(false);
    expect(mediaImportMocks.importStock).not.toHaveBeenCalled();
    expect((store.getState().doc.outputs[0] as any).bg).toBeUndefined();
    expect(toasterMock.show).toHaveBeenCalledWith(
      'This format is frozen. Unfreeze it to edit.',
      'warning'
    );
  });

  it('notifies where a content-pack background import landed if the format freezes during import', async () => {
    const store = createDesignerStore(400, 400);
    let resolveImport!: (value: Record<string, unknown>) => void;
    mediaImportMocks.importStock.mockReturnValue(new Promise((resolve) => {
      resolveImport = resolve;
    }));
    render(<CanvasInspector store={store} />);
    const onSelect = pickerMocks.options!.onSelect as (item: Record<string, unknown>) => Promise<unknown>;

    let pending!: Promise<unknown>;
    await act(async () => {
      pending = onSelect({
        source: 'stock', url: 'https://cdn.example.test/preview.png', width: 400, height: 300,
        type: 'image', stockSource: 'vecteezy', id: 'vecteezy-1', stockType: 'photo',
      });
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
    expect((store.getState().doc.outputs[0] as any).bg).toBeUndefined();
    expect(toasterMock.show).toHaveBeenCalledWith(
      'This format is frozen. Unfreeze it to edit. Saved to Files',
      'warning',
      '/files?highlight=licensed-1',
      'Open Files',
      true
    );
  });

  it('applies a content-pack background to the format it was picked for after switching formats mid-import', async () => {
    const store = createDesignerStore(400, 400);
    store.getState().addOutput({ formatId: 'x-post', name: 'Format B', width: 800, height: 600 });
    store.getState().setCurrentOutput(0);
    let resolveImport!: (value: Record<string, unknown>) => void;
    mediaImportMocks.importStock.mockReturnValue(new Promise((resolve) => {
      resolveImport = resolve;
    }));
    render(<CanvasInspector store={store} />);
    const onSelect = pickerMocks.options!.onSelect as (item: Record<string, unknown>) => Promise<unknown>;

    let pending!: Promise<unknown>;
    await act(async () => {
      pending = onSelect({
        source: 'stock', url: 'https://cdn.example.test/preview.png', width: 400, height: 300,
        type: 'image', stockSource: 'vecteezy', id: 'vecteezy-1', stockType: 'photo',
      });
    });
    act(() => store.getState().setCurrentOutput(1));
    let outcome: unknown;
    await act(async () => {
      resolveImport({
        source: 'file', url: '/uploads/licensed.png', fileId: 'licensed-1',
        width: 400, height: 300, type: 'image',
      });
      outcome = await pending;
    });

    expect(outcome).toEqual(['licensed-1']);
    expect((store.getState().doc.outputs[0] as any).bg).toMatchObject({
      type: 'image', src: '/uploads/licensed.png', fileId: 'licensed-1',
    });
    expect((store.getState().doc.outputs[1] as any).bg).toBeUndefined();
  });

  it('rejects a content-pack background import when its original format freezes after switching formats', async () => {
    const store = createDesignerStore(400, 400);
    store.getState().addOutput({ formatId: 'x-post', name: 'Format B', width: 800, height: 600 });
    store.getState().setCurrentOutput(0);
    let resolveImport!: (value: Record<string, unknown>) => void;
    mediaImportMocks.importStock.mockReturnValue(new Promise((resolve) => {
      resolveImport = resolve;
    }));
    render(<CanvasInspector store={store} />);
    const onSelect = pickerMocks.options!.onSelect as (item: Record<string, unknown>) => Promise<unknown>;

    let pending!: Promise<unknown>;
    await act(async () => {
      pending = onSelect({
        source: 'stock', url: 'https://cdn.example.test/preview.png', width: 400, height: 300,
        type: 'image', stockSource: 'vecteezy', id: 'vecteezy-1', stockType: 'photo',
      });
    });
    act(() => {
      store.getState().setCurrentOutput(1);
      store.getState().setOutputFrozen(0, true);
    });
    let outcome: unknown;
    await act(async () => {
      resolveImport({
        source: 'file', url: '/uploads/licensed.png', fileId: 'licensed-1',
        width: 400, height: 300, type: 'image',
      });
      outcome = await pending;
    });

    expect(outcome).toBe(false);
    expect((store.getState().doc.outputs[0] as any).bg).toBeUndefined();
    expect((store.getState().doc.outputs[1] as any).bg).toBeUndefined();
    expect(toasterMock.show).toHaveBeenCalledWith(
      'This format is frozen. Unfreeze it to edit. Saved to Files',
      'warning',
      '/files?highlight=licensed-1',
      'Open Files',
      true
    );
  });

  it('sets a free stock image without an unnecessary import', async () => {
    const store = createDesignerStore(400, 400);
    render(<CanvasInspector store={store} />);
    const onSelect = pickerMocks.options!.onSelect as (item: Record<string, unknown>) => Promise<boolean>;

    await act(async () => {
      await onSelect({
        source: 'stock', url: 'https://cdn.example.test/photo.png', width: 400, height: 300,
        type: 'image', stockSource: 'unsplash',
      });
    });

    expect(mediaImportMocks.importStock).not.toHaveBeenCalled();
    expect((store.getState().doc.outputs[0] as any).bg).toMatchObject({
      type: 'image', src: 'https://cdn.example.test/photo.png',
    });
  });
});
