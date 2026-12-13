import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import React from 'react';
import { OverflowTabs } from '@postmill-ai/frontend/components/ui/overflow-tabs';

const items = [
  { key: 'My Files', label: 'My Files' },
  { key: 'Stock Audio', label: 'Stock Audio', section: 'Stock' },
  { key: 'Stock Photos', label: 'Stock Photos', section: 'Stock' },
  { key: 'Stock Videos', label: 'Stock Videos', section: 'Stock' },
];

const inlineNames = () =>
  [...document.querySelectorAll('[data-overflow-slot="inline"]')].map((el) => el.textContent);

describe('media picker tabs', () => {
  it('uses self-describing stock labels without an inline section label', () => {
    const { container } = render(
      <OverflowTabs items={items} activeKey="My Files" ariaLabel="More media sources" />
    );

    expect(inlineNames()).toEqual(['My Files', 'Stock Audio', 'Stock Photos']);
    expect(screen.getAllByRole('tab', { name: 'Stock Videos' })).toHaveLength(1);
    expect(screen.queryByText('Stock:')).toBeNull();
    expect(container.querySelector('[data-slot="tabs-section"]')).toBeNull();
  });

  it('keeps section grouping in the overflow menu only', () => {
    render(<OverflowTabs items={items} activeKey="My Files" ariaLabel="More media sources" />);

    expect(screen.queryByText('Stock')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'More media sources' }));
    expect(within(screen.getByRole('menu')).getByText('Stock')).toBeTruthy();
  });
});
