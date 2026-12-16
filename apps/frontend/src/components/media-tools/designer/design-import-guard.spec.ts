import { describe, it, expect, vi } from 'vitest';
import {
  beginDesignImport,
  classifyDesignImport,
  settleDesignImport,
  type DesignImportState,
  type DesignImportStore,
} from './design-import-guard';

const state = (over: Partial<DesignImportState> = {}): DesignImportState => ({
  designSession: 1,
  doc: { version: 1 } as unknown as DesignImportState['doc'],
  designName: 'Campaign',
  ...over,
});

const storeFor = (initial: DesignImportState) => {
  const store: DesignImportStore & { state: DesignImportState } = {
    state: initial,
    getState: () => store.state,
  };
  return store;
};

describe('design import guard', () => {
  it('adopts an import while the document and session are unchanged', async () => {
    const store = storeFor(state());
    const token = beginDesignImport(store, 3);

    expect(classifyDesignImport(store, token, 3)).toBe('current');
    await expect(settleDesignImport(store, token, () => 3)).resolves.toBe('adopt');
  });

  it('supersedes an older response when a newer selection or action started', () => {
    const store = storeFor(state());
    const token = beginDesignImport(store, 3);

    expect(classifyDesignImport(store, token, 4)).toBe('superseded');
  });

  it('refuses to replace a newer design session', async () => {
    const store = storeFor(state());
    const token = beginDesignImport(store, 3);
    store.state = state({ designSession: 2 });

    expect(classifyDesignImport(store, token, 3)).toBe('session-changed');
    await expect(settleDesignImport(store, token, () => 3)).resolves.toBe('session-changed');
  });

  it('refuses to replace a document edited while the import was pending', async () => {
    const store = storeFor(state());
    const token = beginDesignImport(store, 3);
    store.state = state({ doc: { version: 2 } as unknown as DesignImportState['doc'] });

    expect(classifyDesignImport(store, token, 3)).toBe('document-changed');
    await expect(settleDesignImport(store, token, () => 3)).resolves.toBe('document-changed');
  });

  it('treats a rename as a newer edit', () => {
    const store = storeFor(state());
    const token = beginDesignImport(store, 3);
    store.state = state({ designName: 'Renamed' });

    expect(classifyDesignImport(store, token, 3)).toBe('document-changed');
  });

  it('adopts only after a fresh discard confirmation for a changed document', async () => {
    const store = storeFor(state());
    const token = beginDesignImport(store, 3);
    store.state = state({ doc: { version: 2 } as unknown as DesignImportState['doc'] });
    const confirm = vi.fn(async () => true);

    await expect(settleDesignImport(store, token, () => 3, confirm)).resolves.toBe('adopt');
    expect(confirm).toHaveBeenCalledOnce();
  });

  it('keeps the newer edits when the fresh discard confirmation is declined', async () => {
    const store = storeFor(state());
    const token = beginDesignImport(store, 3);
    store.state = state({ doc: { version: 2 } as unknown as DesignImportState['doc'] });

    await expect(
      settleDesignImport(store, token, () => 3, async () => false)
    ).resolves.toBe('declined');
  });

  it('rechecks after the confirmation, so a newer session still wins', async () => {
    const store = storeFor(state());
    const token = beginDesignImport(store, 3);
    store.state = state({ doc: { version: 2 } as unknown as DesignImportState['doc'] });

    await expect(
      settleDesignImport(store, token, () => 3, async () => {
        store.state = state({ designSession: 2 });
        return true;
      })
    ).resolves.toBe('session-changed');
  });

  it('rechecks after the confirmation, so a newer selection still wins', async () => {
    const store = storeFor(state());
    let sequence = 3;
    const token = beginDesignImport(store, sequence);
    store.state = state({ doc: { version: 2 } as unknown as DesignImportState['doc'] });

    await expect(
      settleDesignImport(store, token, () => sequence, async () => {
        sequence = 4;
        return true;
      })
    ).resolves.toBe('superseded');
  });
});
