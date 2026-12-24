import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

let searchParams = new URLSearchParams();
const pushMock = vi.fn();
const replaceMock = vi.fn();

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'c1' }),
  useRouter: () => ({ push: pushMock, replace: replaceMock }),
  useSearchParams: () => searchParams,
}));
vi.mock('@postmill-ai/frontend/components/agent/agent-context-bridge', () => ({
  pushAgentUiContext: () => (): undefined => undefined,
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/campaigns/hooks/campaign.hooks', () => ({
  useCampaignDashboard: () => ({
    data: {
      campaign: { id: 'c1', name: 'Campaign', startDate: '2024-01-01', endDate: '2024-02-01' },
      posts: [{ id: 'p1' }],
      upcoming: [] as never[],
      stateCounts: {},
      itemPanels: {},
      channels: [] as never[],
      recentChangelog: [] as never[],
    },
    isLoading: false,
    error: undefined as undefined,
    mutate: vi.fn(),
  }),
}));
vi.mock('@postmill-ai/frontend/components/campaigns/dashboard/use-campaign-new-post', () => ({
  useCampaignNewPost: () => ({ openNewPost: vi.fn(), opening: false }),
}));
vi.mock('@postmill-ai/frontend/components/campaigns/dashboard/dashboard-header', () => ({
  DashboardHeader: () => <button type="button">New post</button>,
}));
vi.mock('@postmill-ai/frontend/components/campaigns/dashboard/campaign-overview', () => ({
  CampaignOverview: () => <div data-testid="overview" />,
}));
vi.mock('@postmill-ai/frontend/components/campaigns/dashboard/campaign-posts-section', () => ({
  CampaignPostsSection: () => <div data-testid="posts" />,
}));
vi.mock('@postmill-ai/frontend/components/campaigns/dashboard/campaign-files-section', () => ({
  CampaignFilesSection: () => <div data-testid="files" />,
}));
vi.mock('@postmill-ai/frontend/components/campaigns/dashboard/campaign-discussion-section', () => ({
  CampaignDiscussionSection: () => <div data-testid="discussion" />,
}));
vi.mock('@postmill-ai/frontend/components/campaigns/dashboard/changelog-panel', () => ({
  ChangelogPanel: () => <div data-testid="activity" />,
}));
vi.mock('@postmill-ai/frontend/components/campaigns/dashboard/campaign-settings', () => ({
  CampaignSettings: () => <div data-testid="settings" />,
}));

import { CampaignDashboardPage } from './campaign-dashboard.page';

beforeEach(() => {
  searchParams = new URLSearchParams();
  pushMock.mockClear();
  replaceMock.mockClear();
});
afterEach(cleanup);

describe('CampaignDashboardPage', () => {
  it('renders exactly six top-level tabs and one New post action', () => {
    render(<CampaignDashboardPage />);
    const tablist = screen.getByRole('tablist', { name: 'Campaign sections' });
    expect(tablist.querySelectorAll('[role="tab"]')).toHaveLength(6);
    expect(screen.getAllByRole('button', { name: 'New post' })).toHaveLength(1);
    expect(screen.getByTestId('overview')).toBeTruthy();
    expect(screen.queryByTestId('discussion')).toBeNull();
  });

  it('mounts Discussion once and only in Team notes', () => {
    searchParams = new URLSearchParams('tab=team-notes');
    render(<CampaignDashboardPage />);
    expect(screen.getAllByTestId('discussion')).toHaveLength(1);
    expect(screen.queryByTestId('overview')).toBeNull();
  });

  it('navigates to canonical tab URLs', () => {
    render(<CampaignDashboardPage />);
    fireEvent.click(screen.getByRole('tab', { name: 'Posts 1' }));
    expect(pushMock).toHaveBeenCalledWith('/campaigns/c1?tab=posts');
  });

  it.each([
    ['channels', '/campaigns/c1?tab=settings&section=channels'],
    ['templates', '/campaigns/c1?tab=settings&section=templates'],
    ['items', '/campaigns/c1?tab=settings&section=items'],
    ['drafts', '/campaigns/c1?tab=posts&filter=draft'],
    ['planning', '/campaigns/c1?tab=posts&filter=in-review'],
    ['comments', '/replies?campaignId=c1'],
  ])('redirects legacy tab %s before rendering the dashboard', (tab, target) => {
    searchParams = new URLSearchParams(`tab=${tab}`);
    const { container } = render(<CampaignDashboardPage />);
    expect(replaceMock).toHaveBeenCalledWith(target);
    expect(container.innerHTML).toBe('');
  });

  it.each(['posts', 'files', 'activity'])('keeps canonical legacy key %s without a redirect', (tab) => {
    searchParams = new URLSearchParams(`tab=${tab}`);
    render(<CampaignDashboardPage />);
    expect(replaceMock).not.toHaveBeenCalled();
    expect(screen.getByTestId(tab)).toBeTruthy();
  });

  it('falls back to Overview for an unknown tab', () => {
    searchParams = new URLSearchParams('tab=unknown');
    render(<CampaignDashboardPage />);
    expect(screen.getByTestId('overview')).toBeTruthy();
    expect(replaceMock).not.toHaveBeenCalled();
  });
});
