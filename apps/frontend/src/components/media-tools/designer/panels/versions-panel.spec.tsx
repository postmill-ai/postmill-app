import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { SaveVersionDialog, VersionsPanel } from './versions-panel';
import { createDesignerStore, type DesignerDoc } from '../designer.store';
import { createAutosaveSubscription, createDesignAutosave, type DesignAutosave, type PreviewUpload } from '../designer-autosave';

const fetchMock = vi.hoisted(() => vi.fn());
const openModal = vi.hoisted(() => vi.fn());
const decisionOpen = vi.hoisted(() => vi.fn());
const toasterShow = vi.hoisted(() => vi.fn());
const saveVersion = vi.hoisted(() => vi.fn());

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => fetchMock }));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal, closeAll: vi.fn() }),
  useDecisionModal: () => ({ open: decisionOpen }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({ useToaster: () => ({ show: toasterShow }) }));

const version = {
  id: 'v1',
  name: 'Launch candidate',
  auto: false,
  width: 1080,
  height: 1080,
  previewDataUrl: 'data:image/jpeg;base64,saved',
  createdAt: '2026-11-08T12:00:00.000Z',
};

const setup = (
  designId: string | null = 'design-1',
  designAutosave?: ReturnType<typeof createDesignAutosave>,
  existingStore?: ReturnType<typeof createDesignerStore>,
) => {
  const store = existingStore ?? createDesignerStore();
  store.setState({ designId });
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <VersionsPanel store={store} onSaveVersion={saveVersion} designAutosave={designAutosave} />
    </SWRConfig>
  );
  return store;
};

const renderDialog = (
  store: ReturnType<typeof createDesignerStore>,
  saveDesign: () => Promise<boolean>,
  close = vi.fn(),
) => {
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <SaveVersionDialog store={store} onClose={close} saveDesign={saveDesign} />
    </SWRConfig>
  );
  return close;
};

describe('VersionsPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockResolvedValue({ ok: true, json: async () => [version] });
    decisionOpen.mockResolvedValue(true);
  });

  it('opens comparison without loading the saved document into the store', async () => {
    const store = setup();
    const before = store.getState().doc;

    fireEvent.click(await screen.findByRole('button', { name: 'Preview' }));

    expect(openModal).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Compare version',
      size: 960,
    }));
    const modal = openModal.mock.calls[0][0];
    const dialog = modal.children(vi.fn());
    expect(dialog.props.currentDoc).toBe(before);
    expect(store.getState().doc).toBe(before);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('/media/designs/design-1/versions');
  });

  it('shows the raw date for unnamed versions instead of escaped HTML entities', async () => {
    const date = '12/8/2026, 9:00:00 AM';
    const localeSpy = vi.spyOn(Date.prototype, 'toLocaleString').mockReturnValue(date);
    try {
      fetchMock.mockResolvedValue({ ok: true, json: async () => [{ ...version, name: null as null }] });
      setup();

      const label = await screen.findByText(/^Version /);

      expect(label.textContent).toBe(`Version ${date}`);
      expect(label.textContent).not.toContain('&#x2F;');
    } finally {
      localeSpy.mockRestore();
    }
  });

  it('keeps restore on the confirmation and single-history-entry path', async () => {
    const store = setup();
    await screen.findByRole('button', { name: 'Preview' });
    const nextDoc = {
      ...store.getState().doc,
      outputs: store.getState().doc.outputs.map((output, index) =>
        index === 0 ? { ...output, name: 'Restored output' } : output),
    };
    fetchMock.mockImplementation((url: string) => Promise.resolve({
      ok: true,
      json: async () => url.endsWith('/restore')
        ? { doc: nextDoc, name: store.getState().designName, updatedAt: '2026-12-10T12:02:00.000Z' }
        : [version],
    }));
    const before = store.getState().historyIndex;

    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));

    await waitFor(() => expect(store.getState().doc.outputs[0].name).toBe('Restored output'));
    expect(decisionOpen).toHaveBeenCalledWith(expect.objectContaining({ title: 'Restore this version?' }));
    expect(store.getState().historyIndex).toBe(before + 1);
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/versions/v1/restore'))).toBe(true);
    // Without an autosave pipeline attached the restored doc stays dirty: it
    // must not be shown as Saved before it is persisted.
    expect(store.getState().savedHistoryIndex).not.toBe(store.getState().historyIndex);
    expect(store.getState().isDirty).toBe(true);
    expect(store.getState().designUpdatedAt).toBe('2026-12-10T12:02:00.000Z');

    store.getState().undo();
    expect(store.getState().isDirty).toBe(false);
    store.getState().redo();
    expect(store.getState().isDirty).toBe(true);
    expect(store.getState().historyLabels.at(-1)).toBe('restore_version');
  });

  it('re-persists the restored document after a pending save and only then marks it saved', async () => {
    const store = createDesignerStore();
    store.setState({ designId: 'design-1' });
    store.getState().setDesignName('Working name');
    const oldDoc = store.getState().doc;
    let resolvePreview!: (preview: PreviewUpload) => void;
    const oldPreview = new Promise<PreviewUpload>((resolve) => {
      resolvePreview = resolve;
    });
    const uploadPreview = vi.fn((doc: DesignerDoc) =>
      doc === oldDoc ? oldPreview : Promise.resolve({ previewFileId: 'restored-preview' }));
    const autosave = createDesignAutosave({ store, fetchFn: fetchMock, uploadPreview });
    autosave.save(oldDoc);
    // Let the pre-restore write reach the preview upload and park there.
    await waitFor(() => expect(uploadPreview).toHaveBeenCalled());

    const nextDoc = JSON.parse(JSON.stringify(oldDoc));
    nextDoc.outputs[0].name = 'Restored output';
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (String(url).endsWith('/versions/v1/restore')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ doc: nextDoc, name: store.getState().designName }),
        });
      }
      if ((init as RequestInit | undefined)?.method === 'PUT') {
        return Promise.resolve({ ok: true, json: async () => ({}) });
      }
      return Promise.resolve({ ok: true, json: async () => [version] });
    });

    setup('design-1', autosave, store);
    await screen.findByRole('button', { name: 'Restore' });
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));

    await waitFor(() => expect(store.getState().doc.outputs[0].name).toBe('Restored output'));
    // The pre-restore write is still parked on its preview, so the restored
    // document is not durable yet.
    expect(store.getState().isDirty).toBe(true);
    expect(store.getState().savedHistoryIndex).not.toBe(store.getState().historyIndex);

    resolvePreview({ previewFileId: 'stale-preview' });

    await waitFor(() => expect(store.getState().isDirty).toBe(false));
    expect(store.getState().savedHistoryIndex).toBe(store.getState().historyIndex);
    const puts = fetchMock.mock.calls.filter(([url, init]) =>
      String(url) === '/media/designs/design-1' &&
      (init as RequestInit | undefined)?.method === 'PUT');
    expect(puts).toHaveLength(1);
    const body = JSON.parse((puts[0][1] as RequestInit).body as string);
    expect(body.doc.outputs[0].name).toBe('Restored output');
    expect(fetchMock.mock.calls.some(([url]) => String(url) === '/files/stale-preview/trash')).toBe(true);
  });

  it('re-saves the current document when the restore request fails over a pending save', async () => {
    const store = createDesignerStore();
    store.setState({ designId: 'design-1' });
    store.getState().addElement({
      id: '',
      type: 'text',
      x: 0,
      y: 0,
      width: 100,
      height: 30,
      rotation: 0,
      opacity: 1,
      locked: false,
      hidden: false,
      text: 'Pending edit',
    });
    const pendingDoc = store.getState().doc;
    let resolvePreview!: (preview: PreviewUpload) => void;
    const parkedPreview = new Promise<PreviewUpload>((resolve) => {
      resolvePreview = resolve;
    });
    const uploadPreview = vi
      .fn()
      .mockReturnValueOnce(parkedPreview)
      .mockResolvedValue({ previewFileId: 'recovery-preview' });
    const autosave = createDesignAutosave({ store, fetchFn: fetchMock, uploadPreview });
    autosave.save(pendingDoc);
    // Let the pending write reach the preview upload and park there.
    await waitFor(() => expect(uploadPreview).toHaveBeenCalled());

    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (String(url).endsWith('/versions/v1/restore')) {
        return Promise.resolve({ ok: false, json: async () => ({}) });
      }
      if ((init as RequestInit | undefined)?.method === 'PUT') {
        return Promise.resolve({ ok: true, json: async () => ({}) });
      }
      return Promise.resolve({ ok: true, json: async () => [version] });
    });

    setup('design-1', autosave, store);
    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));

    await waitFor(() => expect(toasterShow).toHaveBeenCalledWith('Failed to restore version', 'warning'));
    expect(store.getState().isDirty).toBe(true);
    const puts = () => fetchMock.mock.calls.filter(([url, init]) =>
      String(url) === '/media/designs/design-1' &&
      (init as RequestInit | undefined)?.method === 'PUT');
    // The invalidated pre-restore write is still parked, so nothing has been
    // written for the pending document yet.
    expect(puts()).toHaveLength(0);

    resolvePreview({ previewFileId: 'stale-preview' });

    await waitFor(() => expect(store.getState().isDirty).toBe(false));
    expect(puts()).toHaveLength(1);
    const body = JSON.parse((puts()[0][1] as RequestInit).body as string);
    expect(body.doc).toEqual(pendingDoc);
  });

  it('keeps a pending rename dirty so restore does not cancel its autosave', async () => {
    const store = setup();
    await screen.findByRole('button', { name: 'Preview' });
    const nextDoc = {
      ...store.getState().doc,
      outputs: store.getState().doc.outputs.map((output, index) =>
        index === 0 ? { ...output, name: 'Restored output' } : output),
    };
    fetchMock.mockImplementation((url: string) => Promise.resolve({
      ok: true,
      json: async () => url.endsWith('/restore')
        ? { doc: nextDoc, name: 'Previously saved name', updatedAt: '2026-12-10T12:02:00.000Z' }
        : [version],
    }));
    const save = vi.fn();
    const unsubscribe = createAutosaveSubscription(store, {
      save,
      saveNow: vi.fn(),
      ensureCreated: vi.fn(),
      createInFlight: (): null => null,
    } as unknown as DesignAutosave, 100);
    try {
      store.getState().renameDesign('Pending rename');
      fireEvent.click(screen.getByRole('button', { name: 'Restore' }));

      await waitFor(() => expect(store.getState().doc.outputs[0].name).toBe('Restored output'));
      expect(store.getState().designName).toBe('Pending rename');
      expect(store.getState().isDirty).toBe(true);
      expect(store.getState().designUpdatedAt).toBe('2026-12-10T12:02:00.000Z');

      await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
      expect(save).toHaveBeenCalledWith(nextDoc);
    } finally {
      unsubscribe();
    }
  });

  it.each([
    { alreadySaved: false },
    { alreadySaved: true },
  ])('preserves and re-saves concurrent edits (alreadySaved: $alreadySaved)', async ({ alreadySaved }) => {
    const store = setup();
    await screen.findByRole('button', { name: 'Preview' });
    const restoredDoc = {
      ...store.getState().doc,
      outputs: store.getState().doc.outputs.map((output, index) =>
        index === 0 ? { ...output, name: 'Stale restored output' } : output),
    };
    let resolveRestore!: () => void;
    fetchMock.mockImplementation((url: string) => {
      if (url.endsWith('/restore')) {
        return new Promise((resolve) => {
          resolveRestore = () => resolve({
            ok: true,
            json: async () => ({ doc: restoredDoc, name: store.getState().designName }),
          });
        });
      }
      return Promise.resolve({ ok: true, json: async () => [version] });
    });
    const save = vi.fn();
    const unsubscribe = createAutosaveSubscription(store, {
      save,
      saveNow: vi.fn(),
      ensureCreated: vi.fn(),
      createInFlight: (): null => null,
    } as unknown as DesignAutosave, 20);
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
      await waitFor(() => expect(fetchMock.mock.calls.some(([url]) =>
        String(url).endsWith('/versions/v1/restore'))).toBe(true));
      store.getState().addElement({
        id: '', type: 'text', x: 0, y: 0, width: 100, height: 30,
        rotation: 0, opacity: 1, locked: false, hidden: false, text: 'Concurrent edit',
      });
      const editedDoc = store.getState().doc;
      const historyIndex = store.getState().historyIndex;
      if (alreadySaved) store.getState().markSaved();

      resolveRestore();

      await waitFor(() => expect(
        (screen.getByRole('button', { name: 'Restore' }) as HTMLButtonElement).disabled
      ).toBe(false));
      expect(store.getState().doc).toEqual(editedDoc);
      expect(store.getState().doc).not.toEqual(restoredDoc);
      expect(store.getState().historyIndex).toBe(historyIndex);
      expect(store.getState().isDirty).toBe(true);
      await waitFor(() => expect(save).toHaveBeenCalledWith(store.getState().doc));
      expect(toasterShow).toHaveBeenCalledWith('Failed to restore version', 'warning');
    } finally {
      unsubscribe();
    }
  });

  it('restores a differing document over a frozen output with one history entry', async () => {
    const store = setup();
    store.getState().setOutputFrozen(0, true);
    await screen.findByRole('button', { name: 'Preview' });
    const nextDoc = {
      ...store.getState().doc,
      outputs: store.getState().doc.outputs.map((output, index) =>
        index === 0 ? { ...output, name: 'Server restored output', frozen: true } : output),
    };
    fetchMock.mockImplementation((url: string) => Promise.resolve({
      ok: true,
      json: async () => url.endsWith('/restore')
        ? { doc: nextDoc, name: store.getState().designName, updatedAt: '2026-12-10T12:02:00.000Z' }
        : [version],
    }));
    const before = store.getState().historyIndex;

    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));

    await waitFor(() => expect(store.getState().doc.outputs[0].name).toBe('Server restored output'));
    expect(store.getState().historyIndex).toBe(before + 1);
    expect(store.getState().historyLabels.at(-1)).toBe('restore_version');
    expect(toasterShow).toHaveBeenCalledWith('Version restored', 'success');
  });

  it.each([
    { outcome: 'cancelled', approved: false },
    { outcome: 'failed', approved: true },
  ])('keeps comparison open through the real wrapper when restore is $outcome', async ({ approved }) => {
    setup();
    fetchMock.mockImplementation((url: string) => Promise.resolve({
      ok: approved ? !String(url).endsWith('/restore') : true,
      json: async () => [version],
      blob: async () => new Blob(['png']),
    }));
    decisionOpen.mockResolvedValue(approved);

    fireEvent.click(await screen.findByRole('button', { name: 'Preview' }));
    const close = vi.fn();
    const modal = openModal.mock.calls[0][0];
    const dialog = render(modal.children(close));
    await waitFor(() => expect((dialog.getAllByRole('button', { name: 'Restore' }).at(-1)! as HTMLButtonElement).disabled).toBe(false));

    fireEvent.click(dialog.getAllByRole('button', { name: 'Restore' }).at(-1)!);

    await waitFor(() => expect(decisionOpen).toHaveBeenCalledTimes(1));
    await waitFor(() => expect((dialog.getAllByRole('button', { name: 'Restore' }).at(-1)! as HTMLButtonElement).disabled).toBe(false));
    expect(close).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/versions/v1/restore'))).toBe(approved);
  });

  it.each([null, 'design-1'])('opens Save version from the panel when designId is %s', async (designId) => {
    setup(designId);
    fireEvent.click(await screen.findByRole('button', { name: 'Save version' }));
    expect(saveVersion).toHaveBeenCalledTimes(1);
    if (!designId) expect(fetchMock).not.toHaveBeenCalled();
  });

  it('creates the design before its first named version', async () => {
    const store = createDesignerStore();
    const saveDesign = vi.fn(async () => {
      store.setState({ designId: 'design-new' });
      return true;
    });
    const close = renderDialog(store, saveDesign);
    fetchMock.mockResolvedValue({ ok: true, json: async () => version });

    fireEvent.change(screen.getByRole('textbox', { name: 'Version name (optional)' }), {
      target: { value: 'First milestone' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save version' }));

    await waitFor(() => expect(close).toHaveBeenCalled());
    expect(saveDesign).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/media/designs/design-new/versions', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ name: 'First milestone' }),
    }));
    expect(toasterShow).toHaveBeenCalledWith('Version saved', 'success');
  });

  it('ignores repeated Enter while the design and version save is pending', async () => {
    const store = createDesignerStore();
    store.setState({ designId: 'design-1' });
    let finishSave!: (saved: boolean) => void;
    const saveDesign = vi.fn(() => new Promise<boolean>((resolve) => {
      finishSave = resolve;
    }));
    const close = renderDialog(store, saveDesign);
    fetchMock.mockResolvedValue({ ok: true, json: async () => version });
    const input = screen.getByRole('textbox', { name: 'Version name (optional)' });

    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(saveDesign).toHaveBeenCalledTimes(1);
    expect(input).toHaveProperty('disabled', true);
    expect(fetchMock).not.toHaveBeenCalled();

    await act(async () => finishSave(true));

    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect(saveDesign).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/media/designs/design-1/versions', expect.objectContaining({
      method: 'POST',
    }));
  });

  it('does not create a version when the design save fails', async () => {
    const store = createDesignerStore();
    const close = renderDialog(store, vi.fn(async () => false));

    fireEvent.click(screen.getByRole('button', { name: 'Save version' }));

    await waitFor(() => expect((screen.getByRole('button', { name: 'Save version' }) as HTMLButtonElement).disabled).toBe(false));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(toasterShow).not.toHaveBeenCalledWith('Version saved', 'success');
  });

  it('keeps the dialog open and reports a version-create failure', async () => {
    const store = createDesignerStore();
    store.setState({ designId: 'design-1' });
    const close = renderDialog(store, vi.fn(async () => true));
    fetchMock.mockResolvedValue({ ok: false, json: async () => ({}) });

    fireEvent.click(screen.getByRole('button', { name: 'Save version' }));

    await waitFor(() => expect(toasterShow).toHaveBeenCalledWith('Failed to save version', 'warning'));
    expect(close).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox', { name: 'Version name (optional)' })).toHaveProperty('disabled', false);
  });

  it('refreshes the panel list after a version is created', async () => {
    const store = createDesignerStore();
    store.setState({ designId: 'design-1' });
    let listRequests = 0;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return Promise.resolve({ ok: true, json: async () => version });
      listRequests++;
      return Promise.resolve({ ok: true, json: async () => listRequests === 1 ? [] : [version] });
    });

    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <VersionsPanel store={store} onSaveVersion={saveVersion} />
        <SaveVersionDialog store={store} onClose={vi.fn()} saveDesign={vi.fn(async () => true)} />
      </SWRConfig>
    );
    await screen.findByText('No versions yet. Save a version to keep a named snapshot.');
    fireEvent.click(screen.getAllByRole('button', { name: 'Save version' }).at(-1)!);

    expect(await screen.findByText('Launch candidate')).not.toBeNull();
    expect(listRequests).toBeGreaterThanOrEqual(2);
  });
});
