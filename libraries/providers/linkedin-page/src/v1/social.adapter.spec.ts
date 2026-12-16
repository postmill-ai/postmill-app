import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { LinkedinPageProvider } from './social.adapter';

describe('LinkedinPageProvider plug metadata', () => {
  it('uses corrected repost and auto-plug copy', () => {
    const plugs = Reflect.getMetadata(
      'custom:plug',
      LinkedinPageProvider.prototype
    ) as any[];
    const repost = plugs.find((p) => p.methodName === 'autoRepostPost');
    const plug = plugs.find((p) => p.methodName === 'autoPlugPost');

    expect(repost.description).toBe(
      'When a post reaches a certain number of likes, repost it to increase engagement (1 week old posts)'
    );
    expect(plug.description).toBe(
      'When a post reaches a certain number of likes, add another post to it so your followers get a notification about your promotion'
    );
    expect(
      plug.fields.find((field: any) => field.name === 'likesAmount').description
    ).toBe('The amount of likes to trigger the plug');
  });
});

describe('LinkedinPageProvider.deletePost', () => {
  it('includes the organization actor when deleting a comment', async () => {
    const provider = new LinkedinPageProvider();
    const fetchMock = vi
      .spyOn(provider, 'fetch')
      .mockResolvedValue(new Response(null, { status: 204 }));

    await provider.deletePost(
      'organization-1',
      'token',
      {
        id: 'post-1',
        releaseId: 'comment-1',
        parentReleaseId: 'urn:li:share:parent',
      },
      {} as any
    );

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.linkedin.com/rest/socialActions/urn%3Ali%3Ashare%3Aparent/comments/comment-1?actor=urn%3Ali%3Aorganization%3Aorganization-1',
      expect.objectContaining({ method: 'DELETE' })
    );
  });

  it('does not add a comment actor when deleting a root post', async () => {
    const provider = new LinkedinPageProvider();
    const fetchMock = vi
      .spyOn(provider, 'fetch')
      .mockResolvedValue(new Response(null, { status: 204 }));

    await provider.deletePost(
      'organization-1',
      'token',
      { id: 'post-1', releaseId: 'urn:li:share:1' },
      {} as any
    );

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.linkedin.com/rest/posts/urn%3Ali%3Ashare%3A1',
      expect.objectContaining({ method: 'DELETE' })
    );
  });
});

const jsonResponse = (body: any) =>
  ({
    json: async () => body,
  } as any);

const acl = (id: string) => ({
  organizationalTarget: `urn:li:organization:${id}`,
  'organizationalTarget~': {
    localizedName: `Page ${id}`,
    vanityName: `page-${id}`,
    logoV2: {
      'original~': {
        elements: [{ identifiers: [{ identifier: `pic-${id}` }] }],
      },
    },
  },
});

describe('LinkedinPageProvider.companies pagination', () => {
  it('follows start/count paging until every administered page is returned', async () => {
    const provider = new LinkedinPageProvider();
    const fetchSpy = vi
      .spyOn(provider as any, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse({
          elements: [acl('1'), acl('2')],
          paging: { start: 0, count: 2, total: 3 },
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          elements: [acl('3')],
          paging: { start: 2, count: 2, total: 3 },
        })
      );

    const result = await provider.companies('access-token');

    expect(result.map((company) => company.id)).toEqual(['1', '2', '3']);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[0][0]).toContain('start=0');
    expect(fetchSpy.mock.calls[1][0]).toContain('start=2');
  });

  it('stops when a page repeats entries instead of making progress', async () => {
    const provider = new LinkedinPageProvider();
    const fetchSpy = vi
      .spyOn(provider as any, 'fetch')
      .mockResolvedValue(
        jsonResponse({
          elements: [acl('1'), acl('2')],
          paging: { start: 0, count: 2 },
        })
      );

    const result = await provider.companies('access-token');

    expect(result.map((company) => company.id)).toEqual(['1', '2']);
    // Second page adds no new ACLs, so the loop stops without spinning.
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('caps pagination at 100 pages when fresh pages never report a total', async () => {
    let call = 0;
    const provider = new LinkedinPageProvider();
    const fetchSpy = vi
      .spyOn(provider as any, 'fetch')
      .mockImplementation(async () => {
        call += 1;
        return jsonResponse({
          elements: [acl(`${call}`)],
          paging: { start: call - 1, count: 1 },
        });
      });

    const result = await provider.companies('access-token');

    expect(fetchSpy).toHaveBeenCalledTimes(100);
    expect(result).toHaveLength(100);
  });

  it('returns an empty list when LinkedIn returns no administered pages', async () => {
    const provider = new LinkedinPageProvider();
    vi.spyOn(provider as any, 'fetch').mockResolvedValueOnce(
      jsonResponse({ elements: [], paging: { start: 0, count: 0, total: 0 } })
    );

    expect(await provider.companies('access-token')).toEqual([]);
  });
});
