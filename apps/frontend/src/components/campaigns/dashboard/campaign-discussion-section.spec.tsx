import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockFetch = vi.fn();
const mockMutate = vi.fn();
const mockShow = vi.fn();
let editorProps: any;

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockShow }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/campaigns/hooks/campaign.hooks', () => ({
  useCampaignNotes: () => ({
    data: [] as never[],
    isLoading: false,
    error: undefined as undefined,
    mutate: mockMutate,
  }),
  useTeamMembers: () => ({ data: [] as never[] }),
}));
vi.mock('@postmill-ai/frontend/components/campaigns/dashboard/note-card', () => ({
  NoteCard: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/campaigns/dashboard/discussion-editor', () => ({
  DiscussionEditor: (props: any) => {
    editorProps = props;
    return <div>{props.submitting ? 'Submitting' : 'Idle'}</div>;
  },
}));

import { CampaignDiscussionSection } from './campaign-discussion-section';

beforeEach(() => {
  vi.clearAllMocks();
  editorProps = undefined;
  render(<CampaignDiscussionSection campaignId="campaign-1" />);
});

describe('CampaignDiscussionSection note creation', () => {
  it('reports HTTP failure without revalidating', async () => {
    mockFetch.mockResolvedValue({ ok: false });

    let result: boolean | void;
    await act(async () => {
      result = await editorProps.onSubmit('<p>Note</p>');
    });

    expect(result).toBe(false);
    expect(mockShow).toHaveBeenCalledWith('Failed to post note', 'warning');
    expect(mockMutate).not.toHaveBeenCalled();
    expect(screen.getByText('Idle')).toBeTruthy();
  });

  it('reports network failure without revalidating', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));

    let result: boolean | void;
    await act(async () => {
      result = await editorProps.onSubmit('<p>Note</p>');
    });

    expect(result).toBe(false);
    expect(mockShow).toHaveBeenCalledWith('Failed to post note', 'warning');
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it('reports success only after the POST succeeds', async () => {
    mockFetch.mockResolvedValue({ ok: true });

    let result: boolean | void;
    await act(async () => {
      result = await editorProps.onSubmit('<p>Note</p>');
    });

    expect(result).toBe(true);
    expect(mockFetch).toHaveBeenCalledWith('/campaigns/campaign-1/notes', {
      method: 'POST',
      body: JSON.stringify({ content: '<p>Note</p>' }),
    });
    expect(mockMutate).toHaveBeenCalledOnce();
    expect(mockShow).not.toHaveBeenCalled();
  });
});
