import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { RemoveBadge } from './remove-badge';

describe('RemoveBadge', () => {
  it('exposes the label as its accessible name and tooltip', () => {
    render(<RemoveBadge label="Remove media" onClick={vi.fn()} />);

    const button = screen.getByRole('button', { name: 'Remove media' });
    expect(button.getAttribute('data-tooltip-id')).toBe('tooltip');
    expect(button.getAttribute('data-tooltip-content')).toBe('Remove media');
    expect(button.className).toContain('h-[16px]');
    expect(button.className).toContain('w-[16px]');
    expect(button.className).toContain('bg-red-500');
    expect(button.className).not.toContain('bg-white');

    const icon = button.querySelector('svg');
    expect(icon?.getAttribute('aria-hidden')).toBe('true');
    expect(icon?.querySelector('path')?.getAttribute('stroke')).toBe('currentColor');
  });

  it('forwards native button attributes', () => {
    render(
      <RemoveBadge
        label="Remove media"
        onClick={vi.fn()}
        data-composer-media-remove=""
      />
    );

    expect(
      screen
        .getByRole('button', { name: 'Remove media' })
        .hasAttribute('data-composer-media-remove')
    ).toBe(true);
  });

  it('invokes the supplied removal action', () => {
    const onClick = vi.fn();
    render(<RemoveBadge label="Remove from this post" onClick={onClick} />);

    fireEvent.click(screen.getByRole('button', { name: 'Remove from this post' }));

    expect(onClick).toHaveBeenCalledOnce();
  });
});
