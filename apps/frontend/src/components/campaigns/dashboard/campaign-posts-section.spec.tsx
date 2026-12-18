import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { CampaignPostFilter } from './campaign-dashboard-navigation';

const planningMock = vi.fn();
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/campaigns/dashboard/planning-workspace', () => ({
  PlanningWorkspace: (props: { approvalFilter: string }) => {
    planningMock(props);
    return <div data-testid={`planning-${props.approvalFilter}`} />;
  },
}));

import { CampaignPostsSection } from './campaign-posts-section';

const posts = [
  { id: 'p1', state: 'QUEUE', content: 'Scheduled content', integration: { id: 'i1', name: 'Channel' } },
  { id: 'p2', state: 'PUBLISHED', content: 'Published content', integration: { id: 'i1', name: 'Channel' } },
];
const baseProps = {
  campaignId: 'c1',
  posts,
  onFilterChange: vi.fn(),
  onMutate: vi.fn(),
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('CampaignPostsSection', () => {
  it('shows All and the four required filters without a New Draft action', () => {
    render(<CampaignPostsSection {...baseProps} filter="all" />);
    for (const label of ['All', 'Draft', 'In review', 'Scheduled', 'Published']) {
      expect(screen.getByRole('button', { name: label })).toBeTruthy();
    }
    expect(screen.queryByText(/New Draft/i)).toBeNull();
  });

  it.each([
    ['draft', 'all'],
    ['in-review', 'pending'],
  ] as [CampaignPostFilter, string][])('embeds Planning for %s with %s approval filtering', (filter, approvalFilter) => {
    render(<CampaignPostsSection {...baseProps} filter={filter} />);
    expect(screen.getByTestId(`planning-${approvalFilter}`)).toBeTruthy();
    expect(planningMock).toHaveBeenCalledWith(expect.objectContaining({ embedded: true, approvalFilter }));
  });

  it('navigates through the controlled filter', () => {
    const onFilterChange = vi.fn();
    render(<CampaignPostsSection {...baseProps} onFilterChange={onFilterChange} filter="all" />);
    fireEvent.click(screen.getByRole('button', { name: 'In review' }));
    expect(onFilterChange).toHaveBeenCalledWith('in-review');
  });

  it('keeps only the requested state in Scheduled and Published views', () => {
    const { rerender } = render(<CampaignPostsSection {...baseProps} filter="scheduled" />);
    expect(screen.getByText('Scheduled content')).toBeTruthy();
    expect(screen.queryByText('Published content')).toBeNull();
    rerender(<CampaignPostsSection {...baseProps} filter="published" />);
    expect(screen.getByText('Published content')).toBeTruthy();
    expect(screen.queryByText('Scheduled content')).toBeNull();
  });
});
