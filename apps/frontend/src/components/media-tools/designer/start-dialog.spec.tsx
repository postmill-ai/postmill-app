import React from 'react';
import { beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StartDialog } from './start-dialog';
import { createDesignerStore } from './designer.store';

const brandKit = vi.hoisted(() => ({
  activeBrand: { preferredFormats: [] as string[] },
}));

const toast = vi.hoisted(() => vi.fn());

vi.mock('./brand-kit-context', () => ({ useBrandKit: () => brandKit }));
vi.mock('./panels/my-designs-panel', () => ({ MyDesignsPanel: (): null => null }));
vi.mock('./panels/templates-panel', () => ({ TemplatesPanel: (): null => null }));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({ useToaster: () => ({ show: toast }) }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, unknown>) =>
    Object.entries(params || {}).reduce(
      (text, [key, value]) => text.replaceAll(`{{${key}}}`, String(value)),
      fallback,
    ),
}));

beforeEach(() => {
  toast.mockClear();
});

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

const importResponse = (doc: unknown, id: string, name: string) =>
  ({
    ok: true,
    json: async () => ({ doc, id, name }),
  }) as unknown as Response;

const renderDialog = (
  preferredFormats: string[],
  fetchFn: (url: string, init?: RequestInit) => Promise<Response> = vi.fn() as never,
) => {
  brandKit.activeBrand.preferredFormats = preferredFormats;
  const store = createDesignerStore();
  const onDone = vi.fn();
  render(
    <StartDialog
      store={store}
      fetchFn={fetchFn as never}
      onImportSuccess={vi.fn()}
      onBulkCreate={vi.fn()}
      onDone={onDone}
    />,
  );
  return { store, onDone };
};

const pickFile = (name = 'design.pdesign') => {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [new File(['{}'], name)] } });
};

describe('StartDialog preferred formats', () => {
  it('preselects known image preferences in saved order and ignores unknown and video ids', () => {
    const { store, onDone } = renderDialog([
      'linkedin-post',
      'legacy-format',
      'ig-story',
      'tiktok-video',
      'ig-post',
    ]);

    fireEvent.click(screen.getByRole('button', { name: /New Photo/ }));

    for (const name of ['LinkedIn Post', 'Instagram Story', 'Instagram Post']) {
      expect(screen.getByRole('button', { name: new RegExp(name) }).getAttribute('aria-pressed')).toBe('true');
    }
    expect(screen.queryByText('legacy-format')).toBeNull();
    expect(document.querySelector('[data-format-id="tiktok"]')).toBeNull();
    expect(document.querySelector('[data-format-id="tiktok-video"]')).toBeNull();
    expect(screen.queryByRole('button', { name: /Custom Size/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Create (3)' }));

    expect(store.getState().doc.outputs.map((output) => ({
      formatId: output.formatId,
      width: output.width,
      height: output.height,
    }))).toEqual([
      { formatId: 'linkedin-post', width: 1200, height: 627 },
      { formatId: 'ig-story', width: 1080, height: 1920 },
      { formatId: 'ig-post', width: 1080, height: 1080 },
    ]);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('hides story-category reel and TikTok presets from the image format list', () => {
    renderDialog(['tiktok', 'ig-reel', 'tiktok-video']);

    fireEvent.click(screen.getByRole('button', { name: /New Photo/ }));

    expect(document.querySelector('[data-format-id="ig-reel"]')).toBeNull();
    expect(document.querySelector('[data-format-id="tiktok"]')).toBeNull();
  });

  it('uses only the highest-priority video preference and preserves single-selection toggling', () => {
    const { store } = renderDialog(['short', 'legacy-format', 'tiktok-video', 'reel']);

    fireEvent.click(screen.getByRole('button', { name: /New Video/ }));
    expect(screen.getByRole('button', { name: /YouTube Short/ }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: /TikTok Video/ }).getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(screen.getByRole('button', { name: /TikTok Video/ }));
    expect(screen.getByRole('button', { name: /YouTube Short/ }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('button', { name: /TikTok Video/ }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Create (1)' }));

    expect(store.getState().doc.mode).toBe('video');
    expect(store.getState().doc.outputs).toHaveLength(1);
    expect(store.getState().doc.outputs[0]).toMatchObject({
      formatId: 'tiktok-video',
      width: 1080,
      height: 1920,
    });
  });
});

describe('StartDialog design-file import ownership', () => {
  it('opens an import response when nothing else changed', async () => {
    const pending = deferred<Response>();
    const fetchFn = vi.fn(() => pending.promise);
    const { store, onDone } = renderDialog([], fetchFn);
    const loadDesign = vi.spyOn(store.getState(), 'loadDesign');

    pickFile();
    await act(async () => {
      pending.resolve(importResponse(store.getState().doc, 'imported', 'Imported'));
    });

    await waitFor(() => expect(loadDesign).toHaveBeenCalledOnce());
    expect(store.getState().designId).toBe('imported');
    expect(onDone).toHaveBeenCalledOnce();
  });

  it('does not replace a New design flow started while the import was pending', async () => {
    const pending = deferred<Response>();
    const fetchFn = vi.fn(() => pending.promise);
    const { store, onDone } = renderDialog([], fetchFn);
    const loadDesign = vi.spyOn(store.getState(), 'loadDesign');

    pickFile();
    fireEvent.click(screen.getByRole('button', { name: /New Photo/ }));
    await act(async () => {
      pending.resolve(importResponse(store.getState().doc, 'imported', 'Imported'));
    });

    expect(loadDesign).not.toHaveBeenCalled();
    expect(store.getState().designId).toBeNull();
    expect(onDone).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('the editor moved on'), 'warning');
  });

  it('does not replace a design opened while the import was pending', async () => {
    const pending = deferred<Response>();
    const fetchFn = vi.fn(() => pending.promise);
    const { store, onDone } = renderDialog([], fetchFn);
    const loadDesign = vi.spyOn(store.getState(), 'loadDesign');

    pickFile();
    act(() => {
      store.getState().loadDesign(store.getState().doc, 'opened', 'Opened');
    });
    loadDesign.mockClear();
    await act(async () => {
      pending.resolve(importResponse(store.getState().doc, 'imported', 'Imported'));
    });

    expect(loadDesign).not.toHaveBeenCalled();
    expect(store.getState().designId).toBe('opened');
    expect(onDone).not.toHaveBeenCalled();
  });

  it('lets a newer file selection win over an older response', async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    const fetchFn = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { store, onDone } = renderDialog([], fetchFn);
    const loadDesign = vi.spyOn(store.getState(), 'loadDesign');

    pickFile('first.pdesign');
    pickFile('second.pdesign');
    await act(async () => {
      first.resolve(importResponse(store.getState().doc, 'first', 'First'));
    });
    expect(loadDesign).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();

    await act(async () => {
      second.resolve(importResponse(store.getState().doc, 'second', 'Second'));
    });

    await waitFor(() => expect(loadDesign).toHaveBeenCalledOnce());
    expect(loadDesign.mock.calls[0][1]).toBe('second');
    expect(store.getState().designId).toBe('second');
    expect(onDone).toHaveBeenCalledOnce();
  });
});

describe('StartDialog throttled design import', () => {
  it('shows the localized rate-limit notice instead of the throttled framework body', async () => {
    const fetchFn = vi.fn(async () =>
      ({
        ok: false,
        status: 429,
        json: async () => ({
          statusCode: 429,
          message: 'ThrottlerException: Too Many Requests',
        }),
      }) as unknown as Response,
    );
    renderDialog([], fetchFn);

    pickFile();

    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(toast).not.toHaveBeenCalledWith(
      expect.stringContaining('ThrottlerException'),
      expect.anything(),
    );
    expect(toast).toHaveBeenCalledWith(
      'Too many requests. Please slow down and try again in a moment.',
      'warning',
    );
    expect(fetchFn).toHaveBeenCalledWith(
      '/media/designs/import',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
});
