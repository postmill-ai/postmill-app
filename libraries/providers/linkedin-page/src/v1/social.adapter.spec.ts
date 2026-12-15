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
