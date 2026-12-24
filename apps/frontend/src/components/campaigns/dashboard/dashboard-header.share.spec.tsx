import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const showMock = vi.fn();

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: showMock }),
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => vi.fn() }));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: vi.fn(), closeAll: vi.fn() }),
}));
vi.mock('@postmill-ai/frontend/components/campaigns/index/create-edit-campaign.modal', () => ({
  CreateEditCampaignModal: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/campaigns/index/copy-campaign.modal', () => ({
  CopyCampaignModal: (): null => null,
}));
vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

import { DashboardHeader } from './dashboard-header';

const campaign = {
  id: 'c1',
  name: 'Launch',
  color: '#2B5CD3',
  description: null as null,
  startDate: null as null,
  endDate: null as null,
  archived: false,
  utmEnabled: false,
  createdAt: '2024-01-01T00:00:00.000Z',
  tags: [] as never[],
  createdBy: null as null,
  shareToken: 'tok123',
  shareEnabled: true,
};

const manualCopyWarning =
  'Could not copy automatically — select the link and copy it manually';

beforeEach(() => {
  showMock.mockReset();
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: vi.fn() },
    configurable: true,
  });
});

afterEach(cleanup);

describe('DashboardHeader share link copy', () => {
  it('reports success only after the clipboard write resolves', async () => {
    vi.mocked(navigator.clipboard.writeText).mockResolvedValue(undefined);
    render(<DashboardHeader campaign={campaign} onMutate={vi.fn()} onNewPost={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Copy Link' }));

    await waitFor(() =>
      expect(showMock).toHaveBeenCalledWith('Link copied to clipboard', 'success')
    );
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
      `${window.location.origin}/share/campaign/tok123`
    );
  });

  it('shows the manual-copy warning instead of a false success when the write rejects', async () => {
    vi.mocked(navigator.clipboard.writeText).mockRejectedValue(new Error('denied'));
    render(<DashboardHeader campaign={campaign} onMutate={vi.fn()} onNewPost={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Copy Link' }));

    await waitFor(() => expect(showMock).toHaveBeenCalledWith(manualCopyWarning, 'warning'));
    expect(showMock).not.toHaveBeenCalledWith('Link copied to clipboard', 'success');
  });

  it('shows the manual-copy warning when the Clipboard API is unavailable', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    render(<DashboardHeader campaign={campaign} onMutate={vi.fn()} onNewPost={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Copy Link' }));

    await waitFor(() => expect(showMock).toHaveBeenCalledWith(manualCopyWarning, 'warning'));
    expect(showMock).not.toHaveBeenCalledWith('Link copied to clipboard', 'success');
  });
});
