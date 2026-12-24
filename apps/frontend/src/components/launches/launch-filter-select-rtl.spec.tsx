import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback || key,
}));

vi.mock('@postmill-ai/frontend/components/shared/platform-avatar', () => ({
  PlatformAvatar: (): null => null,
}));

import { ChannelFilterSelect } from './channel-filter-select';
import { TagFilterSelect } from './tag-filter-select';
import { SimpleMultiSelect } from './simple-multi-select';

const expectLogicalStart = (option: HTMLElement) => {
  expect(option.className).toContain('text-start');
  expect(option.className).not.toContain('text-left');
};

const integrations = Array.from({ length: 5 }, (_, i) => ({
  id: `i${i}`,
  name: `Channel ${i}`,
  identifier: 'x',
  picture: null,
  inBetweenSteps: false,
  disabled: false,
})) as any[];

describe('launch filter dropdown option alignment in RTL', () => {
  it('aligns channel options with the logical start edge', () => {
    render(
      <div dir="rtl">
        <ChannelFilterSelect
          integrations={integrations}
          selectedIds={[]}
          onToggle={vi.fn()}
        />
      </div>
    );

    fireEvent.click(screen.getByRole('button', { name: 'All channels' }));
    expectLogicalStart(screen.getByRole('option', { name: /Channel 0/ }));
  });

  it('aligns tag options with the logical start edge', () => {
    render(
      <div dir="rtl">
        <TagFilterSelect
          tags={[{ id: 't1', name: 'Tag A', color: '#111111' }]}
          selectedIds={[]}
          onToggle={vi.fn()}
        />
      </div>
    );

    fireEvent.click(screen.getByRole('button', { name: 'All tags' }));
    expectLogicalStart(screen.getByRole('option', { name: 'Tag A' }));
  });

  it('aligns multi-select options with the logical start edge', () => {
    render(
      <div dir="rtl">
        <SimpleMultiSelect
          options={[{ value: 'o1', label: 'Option A' }]}
          selectedIds={[]}
          onToggle={vi.fn()}
          emptyLabel="Platform"
        />
      </div>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Platform' }));
    expectLogicalStart(screen.getByRole('option', { name: 'Option A' }));
  });
});
