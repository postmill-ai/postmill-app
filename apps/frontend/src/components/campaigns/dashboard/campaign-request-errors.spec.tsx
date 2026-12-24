import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CampaignFilesSection } from './campaign-files-section';
import { CampaignOverview } from './campaign-overview';

let mockFiles: any;
let mockNotes: any;

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/frontend/components/campaigns/hooks/campaign.hooks', () => ({
  useCampaignFiles: () => mockFiles,
  useCampaignNotes: () => mockNotes,
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: vi.fn(), closeAll: vi.fn() }),
  areYouSure: vi.fn(),
}));

vi.mock('@postmill-ai/frontend/components/media-tools/use-media-picker', () => ({
  useMediaPicker: () => ({ open: vi.fn(), element: null as null }),
}));

vi.mock('@postmill-ai/frontend/components/composer/composer', () => ({
  Composer: (): null => null,
}));

vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: Object.assign(vi.fn(), { getState: () => ({ setCampaignId: vi.fn() }) }),
}));

vi.mock('@postmill-ai/frontend/components/files/file-preview-modal', () => ({
  FilePreviewModal: (): null => null,
}));

vi.mock('@postmill-ai/frontend/components/campaigns/dashboard/dashboard-kpis', () => ({
  DashboardKpis: (): null => null,
}));

vi.mock('@postmill-ai/frontend/components/campaigns/dashboard/campaign-analytics-section', () => ({
  CampaignAnalyticsSection: (): null => null,
}));

vi.mock('swr', () => ({
  default: () => ({ data: [] as never[] }),
}));

describe('campaign request errors', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows a retryable error instead of no campaign files after an initial failure', () => {
    const mutate = vi.fn();
    mockFiles = {
      data: undefined,
      error: new Error('Failed to load campaign files'),
      isLoading: false,
      mutate,
    };
    render(<CampaignFilesSection campaignId="c1" onMutate={vi.fn()} />);

    expect(screen.queryByText(/No files yet/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(mutate).toHaveBeenCalledTimes(1);
  });

  it('shows a retryable error instead of no team notes after an initial failure', () => {
    const mutate = vi.fn();
    mockNotes = {
      data: undefined,
      error: new Error('Failed to load discussion'),
      isLoading: false,
      mutate,
    };
    render(
      <CampaignOverview
        campaignId="c1"
        dashboard={{ campaign: { id: 'c1' }, upcoming: [] }}
        onSelectPosts={vi.fn()}
      />
    );

    expect(screen.queryByText(/No team notes yet/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(mutate).toHaveBeenCalledTimes(1);
  });
});
