import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  show: vi.fn(),
  saved: vi.fn(),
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
vi.mock('@postmill-ai/frontend/components/campaigns/hooks/campaign.hooks', () => ({
  useCampaigns: () => ({
    data: [
      { id: 'campaign-1', name: 'Winter launch' },
      { id: 'campaign-2', name: 'Evergreen' },
    ],
  }),
}));
vi.mock('@postmill-ai/frontend/components/launches/tags.component', () => ({
  TagsComponent: ({ onChange }: any) => (
    <button
      type="button"
      onClick={() =>
        onChange({
          target: {
            name: 'metadata-tags',
            value: [{ value: 'Launch', label: 'Launch' }],
          },
        })
      }
    >
      Change tags
    </button>
  ),
}));

import { PostMetadataEditor } from './post.metadata';

describe('PostMetadataEditor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('saves campaign and tags through the narrow metadata route', async () => {
    mocks.fetch.mockResolvedValue({ ok: true });
    render(
      <PostMetadataEditor
        postId="post-1"
        campaignId="campaign-1"
        initialTags={[]}
        onSaved={mocks.saved}
      />
    );

    fireEvent.change(screen.getByRole('combobox'), {
      target: { value: 'campaign-2' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Change tags' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save details' }));

    await waitFor(() =>
      expect(mocks.fetch).toHaveBeenCalledWith('/posts/post-1/metadata', {
        method: 'PUT',
        body: JSON.stringify({
          campaignId: 'campaign-2',
          tags: [{ value: 'Launch', label: 'Launch' }],
        }),
      })
    );
    expect(mocks.saved).toHaveBeenCalledTimes(1);
    expect(mocks.show).toHaveBeenCalledWith('Post details saved', 'success');
  });

  it('surfaces metadata save failures', async () => {
    mocks.fetch.mockResolvedValue({
      ok: false,
      json: async () => ({ message: 'Campaign not found' }),
    });
    render(
      <PostMetadataEditor postId="post-1" initialTags={[]} onSaved={mocks.saved} />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Save details' }));

    await waitFor(() =>
      expect(mocks.show).toHaveBeenCalledWith('Campaign not found', 'warning')
    );
    expect(mocks.saved).not.toHaveBeenCalled();
  });
});
