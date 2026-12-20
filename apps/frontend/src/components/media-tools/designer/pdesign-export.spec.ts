import { describe, expect, it, vi } from 'vitest';
import { createDesignerStore } from './designer.store';
import { runPdesignExport } from './pdesign-export';

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const loadSavedDesign = (name = 'QR source') => {
  const store = createDesignerStore();
  store.getState().loadDesign(store.getState().doc, 'design-1', name);
  return store;
};

describe('runPdesignExport', () => {
  it('refuses to export an existing design with unsaved changes', async () => {
    const store = loadSavedDesign();
    store.getState().setDesignName('Renamed but not saved');
    const fetchFn = vi.fn();
    const download = vi.fn();

    await expect(
      runPdesignExport({
        store,
        fetchFn,
        download,
        failedMessage: 'Export failed',
        timeoutMessage: 'Timed out',
      })
    ).resolves.toEqual({ status: 'blocked', reason: 'unsaved' });

    expect(fetchFn).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
  });

  it('refuses to export a design that has never been saved', async () => {
    const store = createDesignerStore();
    const fetchFn = vi.fn();

    await expect(
      runPdesignExport({
        store,
        fetchFn,
        download: vi.fn(),
        failedMessage: 'Export failed',
        timeoutMessage: 'Timed out',
      })
    ).resolves.toEqual({ status: 'blocked', reason: 'no-design' });

    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('exports the stored design once the canvas is clean', async () => {
    const store = loadSavedDesign();
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ id: 'job-1' }))
      .mockResolvedValueOnce(
        jsonResponse({ status: 'completed', artifactUrl: '/artifact.pdesign' })
      );
    const download = vi.fn().mockResolvedValue(undefined);

    const result = await runPdesignExport({
      store,
      fetchFn,
      download,
      failedMessage: 'Export failed',
      timeoutMessage: 'Timed out',
      wait: async () => {},
    });

    expect(result).toEqual({ status: 'completed', artifactUrl: '/artifact.pdesign' });
    expect(fetchFn).toHaveBeenNthCalledWith(1, '/media/designs/design-1/export', {
      method: 'POST',
    });
    expect(fetchFn).toHaveBeenNthCalledWith(2, '/media/designs/export/job-1');
    expect(download).toHaveBeenCalledWith('/artifact.pdesign', 'QR source');
  });

  it('names the download after the design that started the export', async () => {
    const store = loadSavedDesign('Exported design');
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ id: 'job-1' }))
      .mockResolvedValueOnce(
        jsonResponse({ status: 'completed', artifactUrl: '/artifact.pdesign' })
      );
    const download = vi.fn().mockResolvedValue(undefined);

    const result = await runPdesignExport({
      store,
      fetchFn,
      download,
      failedMessage: 'Export failed',
      timeoutMessage: 'Timed out',
      wait: async () => {
        store.getState().loadDesign(store.getState().doc, 'design-2', 'Other design');
      },
    });

    expect(result).toEqual({ status: 'completed', artifactUrl: '/artifact.pdesign' });
    expect(download).toHaveBeenCalledWith('/artifact.pdesign', 'Exported design');
  });

  it('surfaces the job failure message instead of downloading', async () => {
    const store = loadSavedDesign();
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ id: 'job-1' }))
      .mockResolvedValueOnce(jsonResponse({ status: 'failed', errorMessage: 'render exploded' }));
    const download = vi.fn();

    await expect(
      runPdesignExport({
        store,
        fetchFn,
        download,
        failedMessage: 'Export failed',
        timeoutMessage: 'Timed out',
        wait: async () => {},
      })
    ).resolves.toEqual({ status: 'failed', message: 'render exploded' });

    expect(download).not.toHaveBeenCalled();
  });

  it('surfaces the enqueue error message', async () => {
    const store = loadSavedDesign();
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ message: 'Design not found' }, 404));

    await expect(
      runPdesignExport({
        store,
        fetchFn,
        download: vi.fn(),
        failedMessage: 'Export failed',
        timeoutMessage: 'Timed out',
      })
    ).resolves.toEqual({ status: 'failed', message: 'Design not found' });
  });

  it('replaces a throttled export start body with the rate-limit notice', async () => {
    const store = loadSavedDesign();
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(
          { statusCode: 429, message: 'ThrottlerException: Too Many Requests' },
          429
        )
      );

    const result = await runPdesignExport({
      store,
      fetchFn,
      download: vi.fn(),
      failedMessage: 'Export failed',
      timeoutMessage: 'Timed out',
      wait: async () => {},
    });

    expect(result.status).toBe('failed');
    if (result.status !== 'failed') return;
    expect(result.message).not.toContain('ThrottlerException');
    expect(result.message).toMatch(/too many requests/i);
  });

  it('replaces a throttled export poll body with the rate-limit notice', async () => {
    const store = loadSavedDesign();
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ id: 'job-1' }))
      .mockResolvedValueOnce(
        jsonResponse(
          { statusCode: 429, message: 'ThrottlerException: Too Many Requests' },
          429
        )
      );
    const download = vi.fn();

    const result = await runPdesignExport({
      store,
      fetchFn,
      download,
      failedMessage: 'Export failed',
      timeoutMessage: 'Timed out',
      wait: async () => {},
    });

    expect(result.status).toBe('failed');
    if (result.status !== 'failed') return;
    expect(result.message).not.toContain('ThrottlerException');
    expect(result.message).toMatch(/too many requests/i);
    expect(download).not.toHaveBeenCalled();
  });
});
