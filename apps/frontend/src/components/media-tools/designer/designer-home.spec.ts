import { describe, expect, it, vi } from 'vitest';
import type { DesignAutosave, SaveResult } from './designer-autosave';
import { isDesignerHomeClick, saveAndResetForDesignerHome } from './designer-home';
import { createDesignerStore } from './designer.store';

const autosaveFor = (
  store: ReturnType<typeof createDesignerStore>,
  result: SaveResult,
  onSaveNow?: () => void
): DesignAutosave => ({
  save: vi.fn(),
  ensureCreated: vi.fn(async () => {
    store.getState().setDesignId('design-1');
    return 'design-1';
  }),
  saveNow: vi.fn(async () => {
    const sentDoc = store.getState().doc;
    const sentName = store.getState().designName;
    onSaveNow?.();
    if (
      result === 'persisted' &&
      store.getState().doc === sentDoc &&
      store.getState().designName === sentName
    ) {
      store.getState().markSaved();
    }
    return result;
  }),
  createInFlight: vi.fn(() => null),
  invalidatePendingWrites: vi.fn(),
  persistRestored: vi.fn(async () => 'persisted' as const),
});

const dirtyDesign = () => {
  const store = createDesignerStore();
  store.getState().loadDesign(store.getState().doc, 'design-1', 'Original');
  store.getState().setDesignName('Changed');
  return store;
};

describe('saveAndResetForDesignerHome', () => {
  it('creates and resets a pristine started design without asking for confirmation', async () => {
    const store = createDesignerStore();
    const designAutosave = autosaveFor(store, 'persisted');
    const confirmDiscardIfDirty = vi.fn(async () => true);
    const reset = vi.spyOn(store.getState(), 'reset');

    await expect(saveAndResetForDesignerHome({
      store,
      designAutosave,
      confirmDiscardIfDirty,
      onSaveFailed: vi.fn(),
    })).resolves.toBe(true);

    expect(designAutosave.ensureCreated).toHaveBeenCalledOnce();
    expect(designAutosave.saveNow).not.toHaveBeenCalled();
    expect(confirmDiscardIfDirty).not.toHaveBeenCalled();
    expect(reset).toHaveBeenCalledOnce();
  });

  it('does not ask for confirmation after dirty work saves cleanly', async () => {
    const store = dirtyDesign();
    const designAutosave = autosaveFor(store, 'persisted');
    const confirmDiscardIfDirty = vi.fn(async () => true);

    await expect(saveAndResetForDesignerHome({
      store,
      designAutosave,
      confirmDiscardIfDirty,
      onSaveFailed: vi.fn(),
    })).resolves.toBe(true);

    expect(designAutosave.saveNow).toHaveBeenCalledOnce();
    expect(confirmDiscardIfDirty).not.toHaveBeenCalled();
    expect(store.getState().isDirty).toBe(false);
  });

  it('keeps a failed dirty design open when discard is cancelled', async () => {
    const store = dirtyDesign();
    const designAutosave = autosaveFor(store, 'failed');
    const reset = vi.spyOn(store.getState(), 'reset');

    await expect(saveAndResetForDesignerHome({
      store,
      designAutosave,
      confirmDiscardIfDirty: vi.fn(async () => false),
      onSaveFailed: vi.fn(),
    })).resolves.toBe(false);

    expect(reset).not.toHaveBeenCalled();
    expect(store.getState().designName).toBe('Changed');
  });

  it('resets a failed dirty design only after explicit discard approval', async () => {
    const store = dirtyDesign();
    const designAutosave = autosaveFor(store, 'failed');
    const confirmDiscardIfDirty = vi.fn(async () => true);
    const reset = vi.spyOn(store.getState(), 'reset');

    await expect(saveAndResetForDesignerHome({
      store,
      designAutosave,
      confirmDiscardIfDirty,
      onSaveFailed: vi.fn(),
    })).resolves.toBe(true);

    expect(confirmDiscardIfDirty).toHaveBeenCalledOnce();
    expect(reset).toHaveBeenCalledOnce();
  });

  it('asks again when an edit arrives while the save is in flight', async () => {
    const store = dirtyDesign();
    const designAutosave = autosaveFor(store, 'persisted', () => {
      store.getState().setDesignName('Edit during save');
    });
    const confirmDiscardIfDirty = vi.fn(async () => false);
    const reset = vi.spyOn(store.getState(), 'reset');

    await expect(saveAndResetForDesignerHome({
      store,
      designAutosave,
      confirmDiscardIfDirty,
      onSaveFailed: vi.fn(),
    })).resolves.toBe(false);

    expect(confirmDiscardIfDirty).toHaveBeenCalledOnce();
    expect(reset).not.toHaveBeenCalled();
    expect(store.getState().designName).toBe('Edit during save');
  });

  it('aborts a failed pristine create without resetting or asking to discard', async () => {
    const store = createDesignerStore();
    const designAutosave: DesignAutosave = {
      save: vi.fn(),
      ensureCreated: vi.fn(async () => Promise.reject(new Error('offline'))),
      saveNow: vi.fn(),
      createInFlight: vi.fn(() => null),
  invalidatePendingWrites: vi.fn(),
  persistRestored: vi.fn(async () => 'persisted' as const),
    };
    const confirmDiscardIfDirty = vi.fn(async () => true);
    const onSaveFailed = vi.fn();
    const reset = vi.spyOn(store.getState(), 'reset');

    await expect(saveAndResetForDesignerHome({
      store,
      designAutosave,
      confirmDiscardIfDirty,
      onSaveFailed,
    })).resolves.toBe(false);

    expect(onSaveFailed).toHaveBeenCalledOnce();
    expect(confirmDiscardIfDirty).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
  });
});

describe('isDesignerHomeClick', () => {
  const click = (href: string, init: MouseEventInit = {}, target = '') => {
    const anchor = document.createElement('a');
    anchor.href = href;
    anchor.target = target;
    document.body.appendChild(anchor);
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, ...init });
    Object.defineProperty(event, 'target', { value: anchor });
    anchor.remove();
    return isDesignerHomeClick(event);
  };

  it('accepts primary unmodified clicks on the exact home route', () => {
    expect(click('/media/designer')).toBe(true);
    expect(click(`${window.location.origin}/media/designer`)).toBe(true);
  });

  it('rejects other Designer destinations and external links', () => {
    expect(click('/media/designer?designId=design-1')).toBe(false);
    expect(click('/media/designer?batchId=batch-1')).toBe(false);
    expect(click('/media/designer/view')).toBe(false);
    expect(click('https://example.com/media/designer')).toBe(false);
  });

  it('preserves modified clicks and new-tab behavior', () => {
    expect(click('/media/designer', { metaKey: true })).toBe(false);
    expect(click('/media/designer', { ctrlKey: true })).toBe(false);
    expect(click('/media/designer', { shiftKey: true })).toBe(false);
    expect(click('/media/designer', { altKey: true })).toBe(false);
    expect(click('/media/designer', { button: 1 })).toBe(false);
    expect(click('/media/designer', {}, '_blank')).toBe(false);
  });
});
