import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useDesignExportedFormats } from './use-design-exported-formats';
import { shouldRetryReadError } from '@postmill-ai/frontend/components/shared/swr-read-retry';

const { fetchMock, swrMock } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  swrMock: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));
vi.mock('swr', () => ({
  default: swrMock,
}));

describe('useDesignExportedFormats', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    swrMock.mockReset();
  });

  it('loads a deduplicated media set with one batch request', async () => {
    const response = { results: {} };
    fetchMock.mockResolvedValue({ ok: true, json: async () => response });
    swrMock.mockReturnValue({ data: undefined });

    useDesignExportedFormats(['plain', 'file-ig', 'plain', 'file-fb']);

    const [key, fetcher] = swrMock.mock.calls[0];
    expect(key).toBe('/media/designs/exported-formats?ids=file-fb%2Cfile-ig%2Cplain');
    await expect(fetcher(key)).resolves.toBe(response);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(key);
  });

  it('does not request an empty media set', () => {
    swrMock.mockReturnValue({ data: undefined });

    useDesignExportedFormats([]);

    expect(swrMock.mock.calls.at(-1)?.[0]).toBeNull();
  });

  it('uses the read retry policy with transient revalidation enabled', () => {
    swrMock.mockReturnValue({ error: new Error('request failed') });

    useDesignExportedFormats(['file-ig']);

    expect(swrMock.mock.calls.at(-1)?.[2]).toEqual({
      shouldRetryOnError: shouldRetryReadError,
    });
  });

  it('tags refusal and transient statuses while allowing a later retry to succeed', async () => {
    const response = { results: { 'file-ig': null as null } };
    fetchMock
      .mockResolvedValueOnce({ ok: false, status: 403 })
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce({ ok: true, json: async () => response });
    swrMock.mockReturnValue({ data: response });

    useDesignExportedFormats(['file-ig']);

    const [key, fetcher, options] = swrMock.mock.calls[0];
    const refusal = await fetcher(key).catch((error: unknown) => error);
    expect(refusal).toMatchObject({ status: 403 });
    expect(options.shouldRetryOnError(refusal)).toBe(false);
    const transient = await fetcher(key).catch((error: unknown) => error);
    expect(transient).toMatchObject({ status: 503 });
    expect(options.shouldRetryOnError(transient)).toBe(true);
    await expect(fetcher(key)).resolves.toBe(response);
  });
});
