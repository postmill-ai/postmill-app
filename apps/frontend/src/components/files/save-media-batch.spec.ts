import { describe, expect, it, vi } from 'vitest';
import {
  reportSaveMediaFailures,
  saveMediaBatch,
  type SaveMediaRequest,
} from './save-media-batch';

const item = (name: string, order: number): SaveMediaRequest => ({
  name,
  originalName: name,
  path: `https://cdn.example.com/uploads/${name}`,
  order,
});

const response = (body: unknown, ok = true, status = 200) =>
  ({
    ok,
    status,
    json: async () => body,
  }) as Response;

describe('saveMediaBatch', () => {
  it('saves every result and returns persisted rows in add order', async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      return response({
        id: `id-${body.name}`,
        name: body.name,
        path: `/uploads/${body.name}`,
      });
    });

    const result = await saveMediaBatch([item('second.png', 1), item('first.png', 0)], fetchImpl);

    expect(result.failed).toEqual([]);
    expect(result.saved).toEqual([
      { id: 'id-first.png', name: 'first.png', path: '/uploads/first.png' },
      { id: 'id-second.png', name: 'second.png', path: '/uploads/second.png' },
    ]);
    expect(fetchImpl).toHaveBeenNthCalledWith(1, '/files/save-media', {
      method: 'POST',
      body: JSON.stringify({
        name: 'second.png',
        originalName: 'second.png',
        path: 'https://cdn.example.com/uploads/second.png',
      }),
    });
  });

  it('forwards the upload folder when the save is scoped to one', async () => {
    const fetchImpl = vi.fn(async () =>
      response({ id: 'id-asset.png', path: '/uploads/asset.png' })
    );

    await saveMediaBatch(
      [{ ...item('asset.png', 0), folderId: 'folder-1' }],
      fetchImpl
    );

    expect(fetchImpl).toHaveBeenCalledWith('/files/save-media', {
      method: 'POST',
      body: JSON.stringify({
        name: 'asset.png',
        originalName: 'asset.png',
        path: 'https://cdn.example.com/uploads/asset.png',
        folderId: 'folder-1',
      }),
    });
  });

  it('treats a non-2xx response as a failure and keeps the status', async () => {
    const fetchImpl = vi.fn(async () => response({ message: 'quota reached' }, false, 402));

    const result = await saveMediaBatch([item('asset.png', 0)], fetchImpl);

    expect(result.saved).toEqual([]);
    expect(result.failed).toEqual([{ name: 'asset.png', status: 402 }]);
  });

  it('treats a 2xx body without a persisted File row as a failure', async () => {
    const fetchImpl = vi.fn(async () => response({ statusCode: 402, message: 'quota reached' }));

    const result = await saveMediaBatch([item('asset.png', 0)], fetchImpl);

    expect(result.saved).toEqual([]);
    expect(result.failed).toEqual([{ name: 'asset.png', status: 200 }]);
  });

  it('treats a 2xx body without a path as a failure', async () => {
    const fetchImpl = vi.fn(async () => response({ id: 'id-asset.png' }));

    const result = await saveMediaBatch([item('asset.png', 0)], fetchImpl);

    expect(result.saved).toEqual([]);
    expect(result.failed).toEqual([{ name: 'asset.png', status: 200 }]);
  });

  it('treats an unreadable body as a failure', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('not json');
      },
    }) as Response);

    const result = await saveMediaBatch([item('asset.png', 0)], fetchImpl);

    expect(result.failed).toEqual([{ name: 'asset.png', status: 200 }]);
  });

  it('settles a rejected request without dropping the rest of the batch', async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (body.name === 'flaky.png') throw new Error('connection dropped');
      return response({ id: `id-${body.name}`, path: `/uploads/${body.name}` });
    });

    const result = await saveMediaBatch([item('ok.png', 0), item('flaky.png', 1)], fetchImpl);

    expect(result.saved).toEqual([{ id: 'id-ok.png', path: '/uploads/ok.png' }]);
    expect(result.failed).toEqual([{ name: 'flaky.png' }]);
  });
});

describe('reportSaveMediaFailures', () => {
  it('posts the failed names with total and status so the notice survives a reload', async () => {
    const fetchImpl = vi.fn(async () => response({ success: true }));

    await reportSaveMediaFailures(
      fetchImpl,
      [
        { name: 'a.png', status: 402 },
        { name: 'b.png' },
      ],
      5
    );

    expect(fetchImpl).toHaveBeenCalledWith('/notifications/media-save-failed', {
      method: 'POST',
      body: JSON.stringify({ files: ['a.png', 'b.png'], total: 5, status: 402 }),
      keepalive: true,
    });
  });

  it('caps names at the API limit and never throws when reporting fails', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('offline');
    });
    const failures = Array.from({ length: 60 }, (_, index) => ({
      name: `file-${index}.png`,
      status: 500,
    }));

    await expect(reportSaveMediaFailures(fetchImpl, failures)).resolves.toBeUndefined();

    const body = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body));
    expect(body.files).toHaveLength(50);
    expect(body.total).toBe(60);
  });

  it('does not call the API when there is nothing to report', async () => {
    const fetchImpl = vi.fn();

    await reportSaveMediaFailures(fetchImpl, []);

    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
