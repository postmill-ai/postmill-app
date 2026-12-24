import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';

const { campaigns, mockFetch } = vi.hoisted(() => ({
  campaigns: [{ id: 'c1', name: 'Spring launch', color: '#2b5cd3', archived: false }],
  mockFetch: vi.fn(),
}));

vi.mock('swr', () => ({ mutate: vi.fn() }));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/campaigns/hooks/campaign.hooks', () => ({
  useCampaigns: () => ({ data: campaigns }),
  useCampaignsForEntity: () => ({ data: [] as never[] }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: true,
    hasPermission: (resource: string, action: string) =>
      resource === 'posts' && action === 'update',
  }),
}));

import { CampaignSelector } from './campaign-selector';

describe('CampaignSelector label association', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({}) });
  });

  it('generates an input id and points the label at it when no id is supplied', () => {
    render(<CampaignSelector entityType="file" entityId="file-1" />);

    const input = screen.getByPlaceholderText('Add to campaign…');
    const label = screen.getByText('Campaigns').closest('label');

    expect(input.id).not.toBe('');
    expect(label).not.toBeNull();
    expect(label?.htmlFor).toBe(input.id);
    expect(screen.getByLabelText('Campaigns')).toBe(input);
  });

  it('keeps an explicit id on both the input and its label', () => {
    render(
      <CampaignSelector entityType="file" entityId="file-1" id="campaigns-input" />
    );

    const input = screen.getByPlaceholderText('Add to campaign…');
    const label = screen.getByText('Campaigns').closest('label');

    expect(input.id).toBe('campaigns-input');
    expect(label?.htmlFor).toBe('campaigns-input');
    expect(screen.getByLabelText('Campaigns')).toBe(input);
  });
});
