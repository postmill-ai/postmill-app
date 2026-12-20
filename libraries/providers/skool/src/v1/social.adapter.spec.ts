import { describe, it, expect, vi } from 'vitest';
import { setSocialFetchPorts } from '@postmill-ai/provider-kernel';
import { SkoolProvider } from './social.adapter';

vi.mock('@postmill-ai/helpers/auth/auth.service', () => ({
  AuthService: {
    fixedEncryption: vi.fn((value: string) => `encrypted:${value}`),
    fixedDecryption: vi.fn((value: string) =>
      value.startsWith('encrypted:') ? value.slice('encrypted:'.length) : value
    ),
  },
}));

const mockResponse = (body: any) =>
  ({
    json: async () => body,
  } as any);

const encodeCookies = (cookies: Record<string, string>) =>
  Buffer.from(JSON.stringify(cookies)).toString('base64');

describe('SkoolProvider.authenticate (S-19)', () => {
  it('rejects malformed base64/JSON', async () => {
    const provider = new SkoolProvider();
    const result = await provider.authenticate({
      code: 'not-base64!!!',
      codeVerifier: 'x',
    });
    expect(result).toBe('Invalid cookie data');
  });

  it('rejects missing client_id', async () => {
    const provider = new SkoolProvider();
    const result = await provider.authenticate({
      code: encodeCookies({ auth_token: 'tok-1' }),
      codeVerifier: 'x',
    });
    expect(result).toBe('Missing required cookies: client_id');
  });

  it('rejects missing auth_token', async () => {
    const provider = new SkoolProvider();
    const result = await provider.authenticate({
      code: encodeCookies({ client_id: 'cid-1' }),
      codeVerifier: 'x',
    });
    expect(result).toBe('Missing required cookies: auth_token');
  });
});

describe('SkoolProvider (S-02)', () => {
  it('routes authenticate through this.fetch()', async () => {
    const provider = new SkoolProvider();
    const fetchSpy = vi.spyOn(provider as any, 'fetch').mockResolvedValue(
      mockResponse({
        id: 'user-1',
        first_name: 'Test',
        last_name: 'User',
        name: 'testuser',
        metadata: { picture_profile: 'https://example.com/avatar.png' },
      })
    );

    const cookies = { client_id: 'cid-1', auth_token: 'tok-1' };
    const result = await provider.authenticate({
      code: encodeCookies(cookies),
      codeVerifier: 'verifier',
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://api2.skool.com/self',
      expect.objectContaining({
        method: 'GET',
        headers: {
          Cookie: 'auth_token=tok-1; client_id=cid-1',
        },
      })
    );
    expect(result).toMatchObject({
      id: 'user-1',
      name: 'Test User',
      username: 'testuser',
      picture: 'https://example.com/avatar.png',
    });
  });

  it('routes groups through this.fetch()', async () => {
    const provider = new SkoolProvider();
    const fetchSpy = vi.spyOn(provider as any, 'fetch').mockResolvedValue(
      mockResponse({
        groups: [
          { id: 'g1', metadata: { display_name: 'Group One' } },
          { id: 'g2', metadata: { display_name: 'Group Two' } },
        ],
      })
    );

    const cookies = JSON.stringify({
      client_id: 'cid-1',
      auth_token: 'tok-1',
    });
    const integration = {
      id: 'int-1',
      organizationId: 'org-1',
      customInstanceDetails: `encrypted:${cookies}`,
    } as any;

    const result = await provider.groups('access-token', {}, 'user-1', integration);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://api2.skool.com/users/user-1/groups?offset=0&limit=30',
      expect.objectContaining({
        headers: {
          Cookie: 'auth_token=tok-1; client_id=cid-1',
        },
      })
    );
    expect(result).toEqual([
      { id: 'g1', name: 'Group One' },
      { id: 'g2', name: 'Group Two' },
    ]);
  });

  it('returns an empty array when groups fetch fails', async () => {
    const provider = new SkoolProvider();
    vi.spyOn(provider as any, 'fetch').mockRejectedValue(new Error('network'));

    const cookies = JSON.stringify({
      client_id: 'cid-1',
      auth_token: 'tok-1',
    });
    const integration = {
      id: 'int-1',
      organizationId: 'org-1',
      customInstanceDetails: `encrypted:${cookies}`,
    } as any;

    const result = await provider.groups('access-token', {}, 'user-1', integration);

    expect(result).toEqual([]);
  });
});

describe('SkoolProvider.uploadMediaToSkool', () => {
  it('strips the query string from the upload filename', async () => {
    setSocialFetchPorts({
      safeFetch: vi.fn(async () => ({
        arrayBuffer: async () => new ArrayBuffer(8),
        headers: { get: () => 'image/png' },
      })),
    } as any);

    const provider = new SkoolProvider();
    let createBody: any;
    (provider as any).fetch = vi.fn(async (url: string, init: any) => {
      if (url === 'https://api2.skool.com/files') {
        createBody = JSON.parse(init.body);
        return {
          json: async () => ({
            write_url: 'https://upload.skool.test/file',
            content_type: 'image/png',
            acl: 'public',
            file: { id: 'file-1' },
          }),
        } as any;
      }
      return {} as any;
    });

    const ids = await (provider as any).uploadMediaToSkool(
      [{ path: 'https://host/pic.png?x=1' }],
      'user-1',
      { client_id: 'cid-1', auth_token: 'tok-1' }
    );

    expect(ids).toBe('file-1');
    expect(createBody.file_name).toBe('pic.png');
  });
});

describe('SkoolProvider.groups pagination', () => {
  const integrationFor = () =>
    ({
      id: 'int-1',
      organizationId: 'org-1',
      customInstanceDetails: `encrypted:${JSON.stringify({
        client_id: 'cid-1',
        auth_token: 'tok-1',
      })}`,
    } as any);

  it('follows offset paging until every group is returned', async () => {
    const provider = new SkoolProvider();
    const firstPage = Array.from({ length: 30 }, (_, index) => ({
      id: `g${index}`,
      metadata: { display_name: `Group ${index}` },
    }));
    const fetchSpy = vi
      .spyOn(provider as any, 'fetch')
      .mockResolvedValueOnce(mockResponse({ groups: firstPage }))
      .mockResolvedValueOnce(
        mockResponse({
          groups: [{ id: 'g30', metadata: { display_name: 'Group 30' } }],
        })
      );

    const result = await provider.groups(
      'access-token',
      {},
      'user-1',
      integrationFor()
    );

    expect(result).toHaveLength(31);
    expect(result[30]).toEqual({ id: 'g30', name: 'Group 30' });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[0][0]).toBe(
      'https://api2.skool.com/users/user-1/groups?offset=0&limit=30'
    );
    expect(fetchSpy.mock.calls[1][0]).toBe(
      'https://api2.skool.com/users/user-1/groups?offset=30&limit=30'
    );
  });

  it('stops when a full page repeats entries instead of making progress', async () => {
    const provider = new SkoolProvider();
    const page = Array.from({ length: 30 }, (_, index) => ({
      id: `g${index}`,
      metadata: { display_name: `Group ${index}` },
    }));
    const fetchSpy = vi
      .spyOn(provider as any, 'fetch')
      .mockResolvedValue(mockResponse({ groups: page }));

    const result = await provider.groups(
      'access-token',
      {},
      'user-1',
      integrationFor()
    );

    expect(result).toHaveLength(30);
    // Second page adds nothing, so the loop stops instead of spinning.
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('caps pagination at 100 pages when every page is full of new groups', async () => {
    let call = 0;
    const provider = new SkoolProvider();
    const fetchSpy = vi
      .spyOn(provider as any, 'fetch')
      .mockImplementation(async () => {
        call += 1;
        return mockResponse({
          groups: Array.from({ length: 30 }, (_, index) => ({
            id: `g${call}-${index}`,
            metadata: { display_name: `Group ${call}-${index}` },
          })),
        });
      });

    const result = await provider.groups(
      'access-token',
      {},
      'user-1',
      integrationFor()
    );

    expect(fetchSpy).toHaveBeenCalledTimes(100);
    expect(result).toHaveLength(3000);
  });
});
