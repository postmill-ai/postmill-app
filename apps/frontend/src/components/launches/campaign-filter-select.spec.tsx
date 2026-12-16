import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback || key,
}));

import { CampaignFilterSelect } from './campaign-filter-select';

const campaigns = [
  { id: 'c1', name: 'Spring launch' },
  { id: 'c2', name: 'Summer launch' },
];

describe('CampaignFilterSelect RTL alignment', () => {
  it('aligns campaign option labels with the logical start edge', () => {
    render(
      <div dir="rtl">
        <CampaignFilterSelect
          campaigns={campaigns}
          selectedIds={[]}
          onToggle={vi.fn()}
        />
      </div>
    );

    fireEvent.click(screen.getByRole('button', { name: 'All campaigns' }));

    const option = screen.getByRole('option', { name: 'Spring launch' });
    expect(option.className).toContain('text-start');
    expect(option.className).not.toContain('text-left');
  });
});
