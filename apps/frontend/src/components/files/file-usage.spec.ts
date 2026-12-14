import { afterEach, describe, expect, it, vi } from 'vitest';
import { recordFileUsage, recordFilesUsage } from './file-usage';

type FetchMock = ReturnType<typeof vi.fn>;

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const bodyOf = (fetch: FetchMock, call = 0) =>
  JSON.parse((fetch.mock.calls[call][1] as RequestInit).body as string);

const stubInsecureCrypto = () => {
  let next = 0;
  const getRandomValues = vi.fn((bytes: Uint8Array) => {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = next;
      next += 1;
    }
    return bytes;
  });
  vi.stubGlobal('crypto', { getRandomValues });
  return getRandomValues;
};

describe('recordFileUsage', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('records usage with a UUID action id when randomUUID is unavailable', async () => {
    const getRandomValues = stubInsecureCrypto();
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
    expect(bodyOf(fetch).actionId).toMatch(UUID_V4);
    expect(getRandomValues).toHaveBeenCalledTimes(1);
  });

  it('works when the crypto global is absent entirely', async () => {
    vi.stubGlobal('crypto', undefined);
    const fetch = vi.fn().mockResolvedValue(new Response('{}'));

    await recordFileUsage(fetch as unknown as typeof window.fetch, 'file-1', 'replace');

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(bodyOf(fetch).actionId).toMatch(UUID_V4);
  });

  it('uses a distinct UUID action id per file', async () => {
    stubInsecureCrypto();
    const fetch = vi.fn().mockResolvedValue(new Response('{}'));

    await recordFilesUsage(fetch as unknown as typeof window.fetch, ['file-1', 'file-2'], 'insert');

    const ids = fetch.mock.calls.map((_, index) => bodyOf(fetch, index).actionId);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(ids.every((id) => UUID_V4.test(id))).toBe(true);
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
