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

const savedRow = (name: string) => ({
  id: `id-${name}`,
  path: `/uploads/${name}`,
  name,
});

const response = (
  body: unknown,
  ok = true,
  status = 200,
  bodyIsJson = true
) =>
  ({
    ok,
    status,
    json: async () => {
      if (!bodyIsJson) throw new Error('not json');
      return body;
    },
  }) as unknown as Response;

describe('saveMediaBatch', () => {
  it('saves every result and returns persisted rows in add order', async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      return response(savedRow(body.name));
    });

    const result = await saveMediaBatch(
      [item('second.png', 1), item('first.png', 0)],
      fetchImpl
    );

    expect(result.failed).toEqual([]);
    expect(result.saved).toEqual([
      savedRow('first.png'),
      savedRow('second.png'),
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

  it('forwards folderId when present and omits it for root uploads', async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      return response(savedRow(body.name));
    });

    await saveMediaBatch(
      [{ ...item('foldered.png', 0), folderId: 'folder-1' }, item('root.png', 1)],
      fetchImpl
    );

    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({
      name: 'foldered.png',
      originalName: 'foldered.png',
      path: 'https://cdn.example.com/uploads/foldered.png',
      folderId: 'folder-1',
    });
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toEqual({
      name: 'root.png',
      originalName: 'root.png',
      path: 'https://cdn.example.com/uploads/root.png',
    });
  });

  it('treats a non-2xx response as a failure without parsing the error body', async () => {
    const json = vi.fn(async () => ({
      message: 'Storage quota exceeded for this provider.',
    }));
    const fetchImpl = vi.fn(async () =>
      ({ ok: false, status: 413, json }) as unknown as Response
    );

    const result = await saveMediaBatch([item('asset.png', 0)], fetchImpl);

    expect(result.saved).toEqual([]);
    expect(result.failed).toEqual([{ name: 'asset.png', status: 413 }]);
    expect(json).not.toHaveBeenCalled();
  });

  it('never passes a 4xx error envelope through as a saved file', async () => {
    const fetchImpl = vi.fn(async () =>
      response({ statusCode: 404, message: 'Storage object not found' }, false, 404)
    );

    const result = await saveMediaBatch([item('asset.png', 0)], fetchImpl);

    expect(result.saved).toEqual([]);
    expect(result.failed).toHaveLength(1);
  });

  it.each([
    [{ statusCode: 402, message: 'quota reached' }],
    [{ id: 'missing-path.png' }],
    [false],
  ])('treats a 2xx body without a persisted File row as a failure: %j', async (body) => {
    const fetchImpl = vi.fn(async () => response(body));

    const result = await saveMediaBatch([item('asset.png', 0)], fetchImpl);

    expect(result.saved).toEqual([]);
    expect(result.failed).toEqual([
      {
        name: 'asset.png',
        status: 200,
        reason: 'The server did not return a saved file',
      },
    ]);
  });

  it('treats an unreadable body as a failure', async () => {
    const fetchImpl = vi.fn(async () =>
      response(undefined, true, 200, false)
    );

    const result = await saveMediaBatch([item('asset.png', 0)], fetchImpl);

    expect(result.saved).toEqual([]);
    expect(result.failed).toHaveLength(1);
  });

  it('settles a rejected request without dropping the rest of the batch', async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (body.name === 'flaky.png') throw new Error('connection dropped');
      return response(savedRow(body.name));
    });

    const result = await saveMediaBatch(
      [item('ok.png', 0), item('flaky.png', 1)],
      fetchImpl
    );

    expect(result.saved).toEqual([savedRow('ok.png')]);
    expect(result.failed).toEqual([
      { name: 'flaky.png', reason: 'The save request failed' },
    ]);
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
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => {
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
