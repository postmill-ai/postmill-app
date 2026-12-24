import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';

const mockFetch = vi.fn();

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));

vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ id: 'user-1' }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback || key,
}));

import {
  RETURN_URL_PARAM,
  sameOriginPath,
} from '@postmill-ai/frontend/lib/return-url';
import { RenderComponents, buildCommentsLoginUrl } from './comments.components';

function renderComments() {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <RenderComponents postId="post-1" />
    </SWRConfig>
  );
}

describe('internal post comments', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('loads comments through the authenticated post route', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        comments: [{ id: 'comment-1', userId: 'user-1', content: 'Remember the launch note' }],
      }),
    });

    renderComments();

    expect(await screen.findByText('Remember the launch note')).toBeTruthy();
    expect(mockFetch).toHaveBeenCalledWith('/posts/post-1/comments');
    expect(mockFetch).not.toHaveBeenCalledWith('/public/posts/post-1/comments');
  });

  it('posts a new internal comment and revalidates the list', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ comments: [] as never[] }),
    });

    renderComments();
    const input = await screen.findByPlaceholderText('Add a comment...');
    fireEvent.change(input, { target: { value: 'A new internal note' } });
    fireEvent.click(screen.getByRole('button', { name: 'Post' }));

    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith('/posts/post-1/comments', {
        method: 'POST',
        body: JSON.stringify({ comment: 'A new internal note' }),
      })
    );
  });
});

describe('comments sign-in URL', () => {
  const origin = 'https://app.example.com';
  const preview = `${origin}/p/post-1?a=1&b=2#c`;

  it('round-trips a preview URL with multiple query params and a hash', () => {
    const loginUrl = buildCommentsLoginUrl(preview, origin);

    expect(loginUrl).toBe(
      `/auth?${RETURN_URL_PARAM}=${encodeURIComponent(
        '/p/post-1?a=1&b=2#c'
      )}`
    );

    const parsed = new URL(loginUrl, origin);
    expect(parsed.pathname).toBe('/auth');
    // `b=2` and `#c` belong to the preview URL, not to the auth request.
    expect(parsed.searchParams.get('b')).toBeNull();
    expect(parsed.searchParams.get(RETURN_URL_PARAM)).toBe(
      '/p/post-1?a=1&b=2#c'
    );
    expect(
      sameOriginPath(parsed.searchParams.get(RETURN_URL_PARAM), origin)
    ).toBe('/p/post-1?a=1&b=2#c');
  });

  it('does not carry an off-origin destination into the auth flow', () => {
    expect(buildCommentsLoginUrl('https://evil.example.com/p/1', origin)).toBe(
      '/auth'
    );
  });
});
