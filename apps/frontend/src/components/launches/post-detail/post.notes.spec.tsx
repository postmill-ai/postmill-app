import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  show: vi.fn(),
  canCreate: true,
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mocks.show }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback || key,
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: true,
    hasPermission: (resource: string, action: string) =>
      resource === 'comments' && action === 'create' && mocks.canCreate,
  }),
}));

import { PostNotes } from './post.notes';

function renderNotes() {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <PostNotes postId="post-1" />
    </SWRConfig>
  );
}

describe('PostNotes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.canCreate = true;
  });

  it('keeps notes readable but hides the editor without comments:create', async () => {
    mocks.canCreate = false;
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        comments: [{ id: 'note-1', content: 'Existing launch note' }],
      }),
    });
    renderNotes();

    expect(await screen.findByText('Existing launch note')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save note' })).toBeNull();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).toHaveBeenCalledWith('/posts/post-1/comments');
  });

  it('loads internal notes and saves a new note', async () => {
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        comments: [{ id: 'note-1', content: 'Existing launch note' }],
      }),
    });
    renderNotes();

    expect(await screen.findByText('Existing launch note')).toBeTruthy();
    expect(mocks.fetch).toHaveBeenCalledWith('/posts/post-1/comments');
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'Keep the source URL' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save note' }));

    await waitFor(() =>
      expect(mocks.fetch).toHaveBeenCalledWith('/posts/post-1/comments', {
        method: 'POST',
        body: JSON.stringify({ comment: 'Keep the source URL' }),
      })
    );
    expect(mocks.show).toHaveBeenCalledWith('Note saved', 'success');
  });
});
