import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setSocialFetchPorts } from '@postmill-ai/provider-kernel';
import { WhopProvider } from './social.adapter';

// Avoid waiting 5 s between each of the 120 capped status-poll iterations.
vi.mock('@postmill-ai/helpers/utils/timer', () => ({
  timer: () => Promise.resolve(),
}));

// Records every call the port-bound `safeFetch` (imported from the kernel by the
// whop adapter) receives, so we can assert the provider-returned upload_url is
// routed through the SSRF-validated path (5.4) rather than a bare fetch.
const safeFetchCalls: Array<{ url: string; init: any }> = [];

beforeEach(() => {
  safeFetchCalls.length = 0;
  setSocialFetchPorts({
    safeFetch: async (url: string, init?: any) => {
      safeFetchCalls.push({ url, init });
      // download leg (item.path) needs bytes; the PUT leg just needs to resolve
      return {
        ok: true,
        arrayBuffer: async () => new ArrayBuffer(8),
      } as any;
    },
    isSafePublicHttpsUrl: async () => true,
  } as any);
});

describe('WhopProvider.uploadMediaToWhop (5.4 — upload_url is SSRF-validated)', () => {
  it('PUTs file bytes to the provider-returned upload_url through safeFetch', async () => {
    const provider = new WhopProvider();

    // this.fetch handles the api.whop.com create-file + status calls.
    (provider as any).fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/api/v1/files')) {
        return {
          json: async () => ({
            id: 'file_1',
            upload_url: 'https://uploads.whopcdn.com/put/abc',
            upload_headers: { 'x-amz': '1' },
          }),
        } as any;
      }
      // status poll
      return { json: async () => ({ upload_status: 'ready' }) } as any;
    });

    const attachments = await (provider as any).uploadMediaToWhop(
      [{ path: 'https://cdn.example.com/pic.png' }],
      'access-token'
    );

    expect(attachments).toEqual([{ id: 'file_1' }]);

    // The upload PUT must go through safeFetch (validated), not a bare fetch.
    const putCall = safeFetchCalls.find((c) => c.init?.method === 'PUT');
    expect(putCall).toBeTruthy();
    expect(putCall!.url).toBe('https://uploads.whopcdn.com/put/abc');
    expect(putCall!.init.headers).toEqual({ 'x-amz': '1' });
  });
});

describe('WhopProvider.uploadMediaToWhop (POSTS-06 — status polling is capped)', () => {
  it('rejects after the configured max attempts when upload_status stays pending', async () => {
    const provider = new WhopProvider();
    let statusCalls = 0;

    (provider as any).fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/api/v1/files')) {
        return {
          json: async () => ({
            id: 'file_2',
            upload_url: 'https://uploads.whopcdn.com/put/xyz',
          }),
        } as any;
      }
      statusCalls += 1;
      return { json: async () => ({ upload_status: 'pending' }) } as any;
    });

    await expect(
      (provider as any).uploadMediaToWhop(
        [{ path: 'https://cdn.example.com/pic.png' }],
        'access-token'
      )
    ).rejects.toThrow('exceeded 120 attempts');

    expect(statusCalls).toBe(120);
  });
});

describe('WhopProvider.uploadMediaToWhop (filename)', () => {
  it('strips the query string from the upload filename', async () => {
    const provider = new WhopProvider();
    let createBody: any;

    (provider as any).fetch = vi.fn(async (url: string, init: any) => {
      if (url.endsWith('/api/v1/files')) {
        createBody = JSON.parse(init.body);
        return {
          json: async () => ({
            id: 'file_1',
            upload_url: 'https://uploads.whopcdn.com/put/abc',
          }),
        } as any;
      }
      return { json: async () => ({ upload_status: 'ready' }) } as any;
    });

    const attachments = await (provider as any).uploadMediaToWhop(
      [{ path: 'https://host/pic.png?x=1' }],
      'access-token'
    );

    expect(attachments).toEqual([{ id: 'file_1' }]);
    expect(createBody.filename).toBe('pic.png');
  });
});

describe('WhopProvider.companies pagination', () => {
  const jsonResponse = (body: any) =>
    ({
      json: async () => body,
    } as any);

  it('follows page_info cursors until every company is returned', async () => {
    const provider = new WhopProvider();
    const fetchSpy = vi
      .spyOn(provider as any, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse({
          data: [{ id: 'c1', title: 'One' }],
          page_info: { has_next_page: true, end_cursor: 'cursor-1' },
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          data: [{ id: 'c2', title: 'Two' }],
          page_info: { has_next_page: false, end_cursor: 'cursor-2' },
        })
      );

    const result = await provider.companies('access-token', {}, 'id');

    expect(result).toEqual([
      { id: 'c1', name: 'One' },
      { id: 'c2', name: 'Two' },
    ]);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[0][0]).toBe(
      'https://api.whop.com/api/v1/companies?first=50'
    );
    expect(fetchSpy.mock.calls[1][0]).toBe(
      'https://api.whop.com/api/v1/companies?first=50&after=cursor-1'
    );
  });

  it('stops when Whop repeats a cursor', async () => {
    const provider = new WhopProvider();
    const fetchSpy = vi.spyOn(provider as any, 'fetch').mockResolvedValue(
      jsonResponse({
        data: [{ id: 'c1', title: 'One' }],
        page_info: { has_next_page: true, end_cursor: 'same-cursor' },
      })
    );

    const result = await provider.companies('access-token', {}, 'id');

    expect(result).toEqual([{ id: 'c1', name: 'One' }]);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('caps pagination at 100 pages when the provider keeps issuing fresh cursors', async () => {
    let call = 0;
    const provider = new WhopProvider();
    const fetchSpy = vi
      .spyOn(provider as any, 'fetch')
      .mockImplementation(async () => {
        call += 1;
        return jsonResponse({
          data: [{ id: `c${call}`, title: `Company ${call}` }],
          page_info: { has_next_page: true, end_cursor: `cursor-${call}` },
        });
      });

    const result = await provider.companies('access-token', {}, 'id');

    expect(fetchSpy).toHaveBeenCalledTimes(100);
    expect(result).toHaveLength(100);
  });
});

describe('WhopProvider.experiences pagination', () => {
  const jsonResponse = (body: any) =>
    ({
      json: async () => body,
    } as any);

  it('follows page_info cursors until every forum is returned', async () => {
    const provider = new WhopProvider();
    const fetchSpy = vi
      .spyOn(provider as any, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse({
          data: [{ id: 'f1', experience: { id: 'e1', name: 'Forum One' } }],
          page_info: { has_next_page: true, end_cursor: 'cursor-1' },
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          data: [{ id: 'f2', experience: { id: 'e2', name: 'Forum Two' } }],
          page_info: { has_next_page: false, end_cursor: 'cursor-2' },
        })
      );

    const result = await provider.experiences(
      'access-token',
      { id: 'company-1' },
      'id'
    );

    expect(result).toEqual([
      { id: 'e1', name: 'Forum One' },
      { id: 'e2', name: 'Forum Two' },
    ]);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[0][0]).toBe(
      'https://api.whop.com/api/v1/forums?company_id=company-1&first=50'
    );
    expect(fetchSpy.mock.calls[1][0]).toBe(
      'https://api.whop.com/api/v1/forums?company_id=company-1&first=50&after=cursor-1'
    );
  });

  it('caps pagination at 100 pages when the provider keeps issuing fresh cursors', async () => {
    let call = 0;
    const provider = new WhopProvider();
    const fetchSpy = vi
      .spyOn(provider as any, 'fetch')
      .mockImplementation(async () => {
        call += 1;
        return jsonResponse({
          data: [
            {
              id: `f${call}`,
              experience: { id: `e${call}`, name: `Forum ${call}` },
            },
          ],
          page_info: { has_next_page: true, end_cursor: `cursor-${call}` },
        });
      });

    const result = await provider.experiences(
      'access-token',
      { id: 'company-1' },
      'id'
    );

    expect(fetchSpy).toHaveBeenCalledTimes(100);
    expect(result).toHaveLength(100);
  });
});
