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

import { RenderComponents } from './comments.components';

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
      json: async () => ({ comments: [] }),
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
