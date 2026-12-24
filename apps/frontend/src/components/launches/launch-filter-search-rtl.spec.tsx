import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  openModal: vi.fn(),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback || key,
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: mocks.openModal }),
}));
vi.mock('swr', () => ({
  default: () => ({ data: undefined as undefined, isLoading: false, error: undefined as undefined }),
}));

import { CampaignFilterSelect } from './campaign-filter-select';
import { ChannelFilterSelect } from './channel-filter-select';
import { TagFilterSelect } from './tag-filter-select';
import { AiSearch } from './ai.search';

const campaign = { id: 'c1', name: 'Spring launch' };
const tag = { id: 't1', name: 'promo', color: '#2B5CD3' };
const integration = {
  id: 'i1',
  name: 'Postmill HQ',
  identifier: 'x',
  providerName: 'X',
  picture: '',
  type: 'social',
  display: 'social',
  editor: 'normal' as const,
  inBetweenSteps: false,
  changeProfilePicture: false,
  changeNickName: false,
  additionalSettings: '',
  time: [] as never[],
};

// The search icon is absolutely positioned inside the field, so assert the
// logical inset/padding utilities that keep it on the start edge in RTL.
const expectLogicalSearchField = (placeholder: string) => {
  const input = screen.getByPlaceholderText(placeholder);
  expect(input.className).toContain('ps-[');
  expect(input.className).toContain('pe-[');
  expect(input.className).not.toMatch(/\bpl-\[/);
  expect(input.className).not.toMatch(/\bpr-\[/);

  const icon = input.parentElement?.querySelector('svg');
  expect(icon).toBeTruthy();
  expect(icon!.getAttribute('class')).toContain('start-[');
  expect(icon!.getAttribute('class')).not.toMatch(/\bleft-\[/);
};

describe('launch filter search fields in RTL', () => {
  it('campaign filter search icon and padding use logical start/end', () => {
    render(
      <div dir="rtl">
        <CampaignFilterSelect
          campaigns={[campaign]}
          selectedIds={[]}
          onToggle={vi.fn()}
        />
      </div>
    );

    fireEvent.click(screen.getByRole('button', { name: 'All campaigns' }));
    expectLogicalSearchField('Search campaigns...');
  });

  it('tag filter search icon and padding use logical start/end', () => {
    render(
      <div dir="rtl">
        <TagFilterSelect tags={[tag]} selectedIds={[]} onToggle={vi.fn()} />
      </div>
    );

    fireEvent.click(screen.getByRole('button', { name: 'All tags' }));
    expectLogicalSearchField('Search tags...');
  });

  it('channel filter search icon and padding use logical start/end', () => {
    render(
      <div dir="rtl">
        <ChannelFilterSelect
          integrations={[integration]}
          selectedIds={[]}
          onToggle={vi.fn()}
          forceDropdown
        />
      </div>
    );

    fireEvent.click(screen.getByRole('button', { name: 'All channels' }));
    expectLogicalSearchField('Search channels...');
  });

  it('AI semantic search field uses logical start/end', () => {
    mocks.openModal.mockClear();
    render(
      <div dir="rtl">
        <AiSearch />
      </div>
    );

    fireEvent.click(screen.getByRole('button', { name: 'AI Search' }));
    expect(mocks.openModal).toHaveBeenCalledTimes(1);
    const config = mocks.openModal.mock.calls[0][0];
    render(<div dir="rtl">{config.children(vi.fn())}</div>);

    expectLogicalSearchField('Search past content semantically...');
  });
});
