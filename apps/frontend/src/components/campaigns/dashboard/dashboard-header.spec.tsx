import React, { ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => vi.fn() }));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({ useToaster: () => ({ show: vi.fn() }) }));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: vi.fn(), closeAll: vi.fn() }),
}));
// The header only mounts these from its Edit/Copy actions; keep them out of this render.
vi.mock('@postmill-ai/frontend/components/campaigns/index/create-edit-campaign.modal', () => ({
  CreateEditCampaignModal: () => null,
}));
vi.mock('@postmill-ai/frontend/components/campaigns/index/copy-campaign.modal', () => ({
  CopyCampaignModal: () => null,
}));

import { DashboardHeader } from './dashboard-header';

type CampaignProp = ComponentProps<typeof DashboardHeader>['campaign'];

const campaign = {
  id: 'c1',
  name: 'Launch',
  archived: false,
  createdAt: '2026-01-01T00:00:00.000Z',
} as unknown as CampaignProp;

afterEach(cleanup);

describe('Campaign DashboardHeader', () => {
  it('labels the campaign inbox action Inbox and keeps it pointed at /replies', () => {
    render(<DashboardHeader campaign={campaign} onMutate={vi.fn()} onNewPost={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Campaign actions' }));

    const inbox = screen.getByRole('menuitem', { name: 'Inbox' });
    expect(inbox.getAttribute('href')).toBe('/replies?campaignId=c1');
    expect(screen.queryByRole('menuitem', { name: 'Replies' })).toBeNull();
  });
});
