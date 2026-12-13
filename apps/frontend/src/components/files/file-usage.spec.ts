import { afterEach, describe, expect, it, vi } from 'vitest';
import { recordFileUsage, recordFilesUsage } from './file-usage';

type FetchMock = ReturnType<typeof vi.fn>;

const bodyOf = (fetch: FetchMock, call = 0) =>
  JSON.parse((fetch.mock.calls[call][1] as RequestInit).body as string);

describe('recordFileUsage', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('records usage when crypto.randomUUID is unavailable on an insecure origin', async () => {
    vi.stubGlobal('crypto', {});
    const fetch = vi.fn().mockResolvedValue(new Response('{}'));

    await expect(
      recordFileUsage(fetch as unknown as typeof window.fetch, 'file-1', 'insert')
    ).resolves.toBeUndefined();

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe('/files/file-1/usage');
    expect(bodyOf(fetch)).toEqual({
      action: 'insert',
      actionId: expect.any(String),
    });
    expect(bodyOf(fetch).actionId.length).toBeGreaterThan(0);
  });

  it('works when the crypto global is absent entirely', async () => {
    vi.stubGlobal('crypto', undefined);
    const fetch = vi.fn().mockResolvedValue(new Response('{}'));

    await recordFileUsage(fetch as unknown as typeof window.fetch, 'file-1', 'replace');

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(bodyOf(fetch).actionId.length).toBeGreaterThan(0);
  });

  it('uses a distinct action id per file', async () => {
    vi.stubGlobal('crypto', {});
    const fetch = vi.fn().mockResolvedValue(new Response('{}'));

    await recordFilesUsage(fetch as unknown as typeof window.fetch, ['file-1', 'file-2'], 'insert');

    const ids = fetch.mock.calls.map((_, index) => bodyOf(fetch, index).actionId);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });

  it('prefers crypto.randomUUID when the browser provides it', async () => {
    const randomUUID = vi.fn(() => '11111111-1111-1111-1111-111111111111');
    vi.stubGlobal('crypto', { randomUUID });
    const fetch = vi.fn().mockResolvedValue(new Response('{}'));

    await recordFileUsage(fetch as unknown as typeof window.fetch, 'file-1', 'insert');

    expect(randomUUID).toHaveBeenCalledTimes(1);
    expect(bodyOf(fetch).actionId).toBe('11111111-1111-1111-1111-111111111111');
  });
});
