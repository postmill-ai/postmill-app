import React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DashboardHeader } from './dashboard-header';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: vi.fn(), closeAll: vi.fn() }),
}));

vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: vi.fn(),
}));

vi.mock('@postmill-ai/react/form/button', () => ({
  Button: ({ children }: { children: React.ReactNode }) => <button>{children}</button>,
}));

vi.mock('@postmill-ai/frontend/components/ui/kebab-menu', () => ({
  KebabMenu: () => null,
}));

vi.mock('@postmill-ai/frontend/components/campaigns/index/create-edit-campaign.modal', () => ({
  CreateEditCampaignModal: () => null,
}));

vi.mock('@postmill-ai/frontend/components/campaigns/index/copy-campaign.modal', () => ({
  CopyCampaignModal: () => null,
}));

vi.mock('@postmill-ai/frontend/components/launches/helpers/date.display', () => ({
  formatDisplayDate: () => 'Jan 1, 2026',
}));

vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

describe('DashboardHeader', () => {
  it('uses the translated teammate fallback instead of creator email', () => {
    render(
      <DashboardHeader
        campaign={{
          id: 'c1',
          name: 'Launch',
          createdAt: '2026-01-01T00:00:00.000Z',
          createdBy: { id: 'u1', name: null, email: 'private@example.com' },
        } as any}
        onMutate={vi.fn()}
        onNewPost={vi.fn()}
      />
    );

    expect(screen.getByRole('link', { name: 'Team member' })).toBeTruthy();
    expect(screen.queryByText(/private@example.com/)).toBeNull();
  });
});
