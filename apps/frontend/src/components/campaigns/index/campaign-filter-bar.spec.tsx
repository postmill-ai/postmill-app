import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import {
  CampaignFilterBar,
  DEFAULT_CAMPAIGN_FILTERS,
} from './campaign-filter-bar';
import type { Campaign } from '../campaign-types';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback?: string) => fallback || _key,
}));

const campaigns: Campaign[] = [
  {
    id: 'c1',
    name: 'Launch',
    color: null,
    description: null,
    startDate: null,
    endDate: null,
    archived: false,
    utmEnabled: false,
    brandId: 'b1',
    brand: { id: 'b1', name: 'Acme' },
    createdAt: '2026-01-01T00:00:00.000Z',
    _count: { posts: 0 },
  },
];

describe('CampaignFilterBar brand filter', () => {
  it('selects a campaign brand and includes it in clear-all state', () => {
    const onChange = vi.fn();
    render(
      <CampaignFilterBar
        campaigns={campaigns}
        filters={DEFAULT_CAMPAIGN_FILTERS}
        onChange={onChange}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    fireEvent.change(screen.getByLabelText('Brand'), { target: { value: 'b1' } });
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ brandId: 'b1' }),
    );
  });

  it('clears the brand chip', () => {
    const onChange = vi.fn();
    render(
      <CampaignFilterBar
        campaigns={campaigns}
        filters={{ ...DEFAULT_CAMPAIGN_FILTERS, brandId: 'b1' }}
        onChange={onChange}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Remove filter' }));
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ brandId: '' }),
    );
  });
});
