import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const fetchMock = vi.fn();
const draftData = {
  g1: [{
    id: 'p1',
    group: 'g1',
    content: 'First draft',
    approvalStatus: 'approved',
    integration: { id: 'i1', name: 'Channel', providerIdentifier: 'instagram' },
  }],
  g2: [{
    id: 'p2',
    group: 'g2',
    content: 'Second draft',
    approvalStatus: 'approved',
    integration: { id: 'i1', name: 'Channel', providerIdentifier: 'instagram' },
  }],
};

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => fetchMock }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, unknown>) =>
    Object.entries(params || {}).reduce(
      (text, [key, value]) => text.replaceAll(`{{${key}}}`, String(value)),
      fallback
    ),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({ useToaster: () => ({ show: vi.fn() }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: vi.fn(), closeAll: vi.fn() }),
}));
vi.mock('@postmill-ai/frontend/components/composer/composer', () => ({ Composer: () => null }));
vi.mock('@postmill-ai/frontend/components/campaigns/hooks/campaign.hooks', () => ({
  useCampaignDrafts: () => ({ data: draftData, error: undefined, mutate: vi.fn() }),
}));

import { PlanningWorkspace } from './planning-workspace';

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({ ok: true, json: async () => [] });
});
afterEach(cleanup);

describe('PlanningWorkspace cross-group selection', () => {
  it('promotes each selected draft once when drafts belong to different groups', async () => {
    render(<PlanningWorkspace campaignId="c1" onMutate={vi.fn()} />);
    const checkboxes = screen.getAllByRole('checkbox');
    fireEvent.click(checkboxes[1]);
    fireEvent.click(checkboxes[3]);

    expect(screen.queryAllByRole('button', { name: 'Promote 3' })).toHaveLength(0);
    fireEvent.click(screen.getAllByRole('button', { name: 'Promote 2' })[0]);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/campaigns/c1/promote',
      expect.objectContaining({ body: JSON.stringify({ postIds: ['p1', 'p2'] }) })
    ));
  });
});
