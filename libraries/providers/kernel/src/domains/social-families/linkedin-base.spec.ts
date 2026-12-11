import { describe, expect, it, vi } from 'vitest';

// Media bytes come through readOrFetch (safeFetch for URLs, readFileSync for
// local-storage paths) — stub it at the module boundary.
const readOrFetchMock = vi.fn(async () => Buffer.from('media-bytes'));
vi.mock('@postmill-ai/helpers/utils/read.or.fetch', () => ({
  readOrFetch: (...args: unknown[]) => readOrFetchMock(...args),
}));

// Keep real sharp call sites observable; the chain is only used for stills.
vi.mock('sharp', () => ({
  default: vi.fn(() => ({
    toFormat: vi.fn(function (this: any) {
      return this;
    }),
    resize: vi.fn(function (this: any) {
      return this;
    }),
    toBuffer: vi.fn().mockResolvedValue(Buffer.from('resized-image')),
  })),
}));

import sharp from 'sharp';
import { LinkedinProvider } from './linkedin-base';

describe('LinkedinProvider.fetchComments', () => {
  it('propagates fetch failures instead of returning an authoritative empty result', async () => {
    const provider = new LinkedinProvider();
    const failure = new Error('refresh required');
    vi.spyOn(provider, 'fetch').mockRejectedValue(failure);

    await expect(
      provider.fetchComments('id', 'token', 'post-id', undefined, {} as any),
    ).rejects.toBe(failure);
  });

  it('returns an empty result for a successful response with no comments', async () => {
    const provider = new LinkedinProvider();
    vi.spyOn(provider, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ elements: [] }), { status: 200 }),
    );

    await expect(
      provider.fetchComments('id', 'token', 'post-id', undefined, {} as any),
    ).resolves.toEqual({ comments: [], nextCursor: undefined });
  });
});

describe('LinkedinProvider.prepareMediaBuffer', () => {
  it('uploads an animated GIF as-is when its URL has a query string', async () => {
    const provider = new LinkedinProvider();

    const buffer = await (provider as any).prepareMediaBuffer(
      'https://host/anim.gif?x=1'
    );

    expect(sharp).not.toHaveBeenCalled();
    expect(buffer.toString()).toBe('media-bytes');
  });
});
