import { describe, it, expect, vi } from 'vitest';
import {
  setSocialFetchPorts,
  SocialRateLimitError,
} from '@postmill-ai/provider-kernel';
import { MoltbookProvider } from './social.adapter';

const mockResponse = (body: any) =>
  ({
    json: async () => body,
  } as any);

describe('MoltbookProvider (S-01)', () => {
  it('routes registerAgent through this.fetch()', async () => {
    const provider = new MoltbookProvider();
    const fetchSpy = vi.spyOn(provider as any, 'fetch').mockResolvedValue(
      mockResponse({
        success: true,
        agent: { id: 'agent-1', name: 'Agent One' },
      })
    );

    const result = await provider.registerAgent('Agent One', 'Description');

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://www.moltbook.com/api/v1/agents/register',
      expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Agent One', description: 'Description' }),
      }),
      'moltbook-register-agent'
    );
    expect(result).toEqual({ id: 'agent-1', name: 'Agent One' });
  });

  it('routes getAgentProfile through this.fetch()', async () => {
    const provider = new MoltbookProvider();
    const fetchSpy = vi.spyOn(provider as any, 'fetch').mockResolvedValue(
      mockResponse({
        success: true,
        agent: { id: 'a1', name: 'profile-name', display_name: 'Display Name' },
      })
    );

    const result = await provider.getAgentProfile('api-key-1');

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://www.moltbook.com/api/v1/agents/me',
      expect.objectContaining({
        headers: { Authorization: 'Bearer api-key-1' },
      }),
      'moltbook-agent-profile'
    );
    expect(result).toEqual({
      id: 'a1',
      name: 'profile-name',
      display_name: 'Display Name',
    });
  });

  it('routes post through this.fetch()', async () => {
    const provider = new MoltbookProvider();
    const fetchSpy = vi.spyOn(provider as any, 'fetch').mockResolvedValue(
      mockResponse({
        success: true,
        post: { id: 123 },
      })
    );

    const result = await provider.post(
      'id',
      'access-token',
      [
        {
          id: 'post-1',
          message: 'Hello Moltbook',
          settings: { submolt: 'general' },
        } as any,
      ],
      { id: 'int-1', organizationId: 'org-1' } as any
    );

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://www.moltbook.com/api/v1/posts',
      expect.objectContaining({
        method: 'POST',
        headers: {
          Authorization: 'Bearer access-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          submolt: 'general',
          title: 'Hello Moltbook'.slice(0, 100),
          content: 'Hello Moltbook',
        }),
      }),
      'moltbook-post'
    );
    expect(result).toEqual([
      {
        id: 'post-1',
        postId: '123',
        releaseURL: 'https://www.moltbook.com/post/123',
        status: 'completed',
      },
    ]);
  });

  it('routes comment through this.fetch()', async () => {
    const provider = new MoltbookProvider();
    const fetchSpy = vi.spyOn(provider as any, 'fetch').mockResolvedValue(
      mockResponse({
        success: true,
        comment: { id: 456 },
      })
    );

    const result = await provider.comment(
      'id',
      'post-123',
      'parent-789',
      'access-token',
      [
        {
          id: 'comment-1',
          message: 'Nice post',
        } as any,
      ],
      { id: 'int-1', organizationId: 'org-1' } as any
    );

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://www.moltbook.com/api/v1/posts/post-123/comments',
      expect.objectContaining({
        method: 'POST',
        headers: {
          Authorization: 'Bearer access-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ content: 'Nice post', parent_id: 'parent-789' }),
      }),
      'moltbook-comment'
    );
    expect(result).toEqual([
      {
        id: 'comment-1',
        postId: '456',
        releaseURL: 'https://www.moltbook.com/post/post-123',
        status: 'completed',
      },
    ]);
  });
});

class NonRetriableBadBodyError extends Error {
  override name = 'BadBodyError';
  constructor(
    _identifier: string,
    _json: string,
    _body: unknown,
    message = '',
    public status?: number
  ) {
    super(message);
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function setupPorts(undiciFetch: () => Promise<Response> = vi.fn() as any) {
  setSocialFetchPorts({
    getVpnDispatcher: () => undefined,
    ssrfSafeDispatcher: undefined,
    isSafePublicHttpsUrl: async () => true,
    undiciFetch: undiciFetch as any,
    RefreshTokenError: class extends Error {},
    BadBodyError: NonRetriableBadBodyError,
    timer: vi.fn(async () => {}),
    sharp: undefined as any,
    readOrFetch: vi.fn(async () => Buffer.from('')),
    safeFetch: vi.fn() as any,
  } as any);
}

describe('MoltbookProvider multi-write batching', () => {
  const integration = { id: 'int-1', organizationId: 'org-1' } as any;

  it('does not repost the first item when a later post is rejected', async () => {
    setupPorts();
    const provider = new MoltbookProvider();
    const fetchSpy = vi
      .spyOn(provider as any, 'fetch')
      .mockResolvedValueOnce(mockResponse({ success: true, post: { id: 123 } }))
      .mockResolvedValueOnce(
        mockResponse({ success: false, error: 'content rejected' })
      );

    const error = await provider
      .post(
        'id',
        'access-token',
        [
          { id: 'post-1', message: 'first', settings: { submolt: 'general' } },
          { id: 'post-2', message: 'second', settings: { submolt: 'general' } },
        ] as any,
        integration
      )
      .catch((err) => err);

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(error).toBeInstanceOf(NonRetriableBadBodyError);
  });

  it('does not re-comment the first item when a later comment is rejected', async () => {
    setupPorts();
    const provider = new MoltbookProvider();
    const fetchSpy = vi
      .spyOn(provider as any, 'fetch')
      .mockResolvedValueOnce(
        mockResponse({ success: true, comment: { id: 456 } })
      )
      .mockResolvedValueOnce(
        mockResponse({ success: false, error: 'content rejected' })
      );

    const error = await provider
      .comment(
        'id',
        'post-123',
        undefined,
        'access-token',
        [
          { id: 'comment-1', message: 'first' },
          { id: 'comment-2', message: 'second' },
        ] as any,
        integration
      )
      .catch((err) => err);

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(error).toBeInstanceOf(NonRetriableBadBodyError);
  });

  it('keeps a rate-limit rejection of the first post retriable', async () => {
    setupPorts();
    const provider = new MoltbookProvider();
    vi.spyOn(provider as any, 'fetch').mockResolvedValue(
      mockResponse({ success: false, error: 'rate limit exceeded' })
    );

    const error = await provider
      .post(
        'id',
        'access-token',
        [{ id: 'post-1', message: 'first', settings: { submolt: 'general' } }] as any,
        integration
      )
      .catch((err) => err);

    expect(error).toBeInstanceOf(SocialRateLimitError);
  });
});

describe('MoltbookProvider multi-entry writes (KAN-923)', () => {
  const integration = { id: 'int-1', organizationId: 'org-1' } as any;
  const twoPosts = [
    { id: 'post-1', message: 'one', settings: { submolt: 'general' } },
    { id: 'post-2', message: 'two', settings: { submolt: 'general' } },
  ] as any;
  const twoComments = [
    { id: 'comment-1', message: 'one' },
    { id: 'comment-2', message: 'two' },
  ] as any;

  it('does not let a throttled later post become retriable', async () => {
    let calls = 0;
    setupPorts(async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({ success: true, post: { id: 1 } });
      }
      return jsonResponse(
        { success: false, error: 'rate limit exceeded' },
        429
      );
    });

    const provider = new MoltbookProvider();
    const error = await provider
      .post('id', 'access-token', twoPosts, integration)
      .catch((err) => err);

    // The first post is created once; the second's four attempts are retries.
    expect(calls).toBe(5);
    expect(error).toBeInstanceOf(NonRetriableBadBodyError);
    expect(error).not.toBeInstanceOf(SocialRateLimitError);
  });

  it('does not let a later success:false post become retriable', async () => {
    let calls = 0;
    setupPorts(async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({ success: true, post: { id: 1 } });
      }
      return jsonResponse({ success: false, error: 'submolt is locked' });
    });

    const provider = new MoltbookProvider();
    const error = await provider
      .post('id', 'access-token', twoPosts, integration)
      .catch((err) => err);

    expect(calls).toBe(2);
    expect(error).toBeInstanceOf(NonRetriableBadBodyError);
  });

  it('does not let a throttled later comment become retriable', async () => {
    let calls = 0;
    setupPorts(async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({ success: true, comment: { id: 1 } });
      }
      return jsonResponse(
        { success: false, error: 'rate limit exceeded' },
        429
      );
    });

    const provider = new MoltbookProvider();
    const error = await provider
      .comment('id', 'post-1', undefined, 'access-token', twoComments, integration)
      .catch((err) => err);

    expect(calls).toBe(5);
    expect(error).toBeInstanceOf(NonRetriableBadBodyError);
    expect(error).not.toBeInstanceOf(SocialRateLimitError);
  });

  it('keeps a throttle on the first post retriable', async () => {
    let calls = 0;
    setupPorts(async () => {
      calls += 1;
      return jsonResponse(
        { success: false, error: 'rate limit exceeded' },
        429
      );
    });

    const provider = new MoltbookProvider();
    const error = await provider
      .post('id', 'access-token', twoPosts, integration)
      .catch((err) => err);

    expect(calls).toBe(4);
    expect(error).toBeInstanceOf(SocialRateLimitError);
  });

  it('fails a single rejected post permanently with the platform message', async () => {
    let calls = 0;
    setupPorts(async () => {
      calls += 1;
      return jsonResponse({ success: false, error: 'content rejected' });
    });

    const provider = new MoltbookProvider();
    const error = await provider
      .post('id', 'access-token', [twoPosts[0]], integration)
      .catch((err) => err);

    expect(calls).toBe(1);
    expect(error).toBeInstanceOf(NonRetriableBadBodyError);
    expect(error.message).toBe('Moltbook rejected the post: content rejected');
  });

  it('does not let a later success reply without an id become retriable', async () => {
    let calls = 0;
    setupPorts(async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({ success: true, post: { id: 1 } });
      }
      return jsonResponse({ success: true });
    });

    const provider = new MoltbookProvider();
    const error = await provider
      .post('id', 'access-token', twoPosts, integration)
      .catch((err) => err);

    expect(calls).toBe(2);
    expect(error).toBeInstanceOf(NonRetriableBadBodyError);
  });
});
