import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ToolRail } from './tool-rail';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

describe('ToolRail pending tools', () => {
  it('keeps Perspective Crop visible but disabled with an explanation', () => {
    render(
      <ToolRail activeTool="crop" lastToolPerGroup={{}} onSelect={vi.fn()} aiAvailable onOpenBrand={vi.fn()} />
    );
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Crop (C)', exact: true }));
    const pending = screen.getByRole('menuitem', { name: /Perspective Crop/ });
    expect(pending.hasAttribute('disabled')).toBe(true);
    expect(pending.getAttribute('data-tooltip-content')).toContain('not available yet');
  });
});

describe('ToolRail Brand access', () => {
  it('opens Brand from a visible rail action and reflects its open state', () => {
    const onOpenBrand = vi.fn();
    const { rerender } = render(
      <ToolRail
        activeTool="move"
        lastToolPerGroup={{}}
        onSelect={vi.fn()}
        aiAvailable
        onOpenBrand={onOpenBrand}
      />
    );
    const brand = screen.getByRole('button', { name: 'Brand', exact: true });
    expect(brand.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(brand);
    expect(onOpenBrand).toHaveBeenCalledOnce();

    rerender(
      <ToolRail
        activeTool="move"
        lastToolPerGroup={{}}
        onSelect={vi.fn()}
        aiAvailable
        onOpenBrand={onOpenBrand}
        brandOpen
      />
    );
    expect(screen.getByRole('button', { name: 'Brand', exact: true }).getAttribute('aria-pressed')).toBe('true');
  });
});
