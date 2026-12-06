import { afterEach, describe, expect, it, vi } from 'vitest';
import { customFetch } from '@postmill-ai/helpers/utils/custom.fetch.func';

describe('customFetch', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([true, false])(
    'includes credentials when the secured flag is %s',
    async (secured) => {
      const fetchMock = vi.fn().mockResolvedValue(new Response('{}'));
      vi.stubGlobal('fetch', fetchMock);
      const fetchData = customFetch(
        { baseUrl: 'http://localhost:3000' },
        undefined,
        undefined,
        secured,
      );

      await fetchData('/auth/login', { method: 'POST' });

      expect(fetchMock).toHaveBeenCalledWith(
        'http://localhost:3000/auth/login',
        expect.objectContaining({ credentials: 'include' }),
      );
    },
  );
});
