import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { ToolRail } from './tool-rail';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

describe('ToolRail pending tools', () => {
  it('keeps Perspective Crop visible but disabled with an explanation', () => {
    render(
      <ToolRail activeTool="crop" lastToolPerGroup={{}} onSelect={vi.fn()} aiAvailable onOpenBrand={vi.fn()} />
    );
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Rectangular Marquee (M)', exact: true }));
    const pending = screen.getByRole('menuitem', { name: /Perspective Crop/ });
    expect(pending.hasAttribute('disabled')).toBe(true);
    expect(pending.getAttribute('data-tooltip-content')).toContain('not available yet');
  });
});

describe('ToolRail consolidated tools', () => {
  it('renders eight tool slots plus Brand and includes action hints', () => {
    render(<ToolRail activeTool="move" lastToolPerGroup={{}} onSelect={vi.fn()} aiAvailable onOpenBrand={vi.fn()} />);
    const toolbar = screen.getByRole('toolbar', { name: 'Tools' });
    expect(toolbar.querySelectorAll('[aria-pressed]')).toHaveLength(9);
    expect(screen.queryByRole('button', { name: 'Crop (C)', exact: true })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Gradient (G)', exact: true })).toBeNull();
    expect(screen.getByRole('button', { name: 'Rectangular Marquee (M)' }).getAttribute('data-tooltip-content'))
      .toContain('Drag from grey canvas space');
  });

  it('keeps a hold-open flyout open on release-click and selects a member with its own shortcut', () => {
    vi.useFakeTimers();
    const onSelect = vi.fn();
    render(<ToolRail activeTool="move" lastToolPerGroup={{}} onSelect={onSelect} aiAvailable onOpenBrand={vi.fn()} />);
    const retouch = screen.getByRole('button', { name: 'Blur (R)', exact: true });
    fireEvent.pointerDown(retouch, { button: 0 });
    act(() => vi.advanceTimersByTime(300));
    fireEvent.pointerUp(retouch);
    fireEvent.click(retouch);
    const burn = screen.getByRole('menuitem', { name: /Burn/ });
    expect(burn).toBeTruthy();
    expect(burn.getAttribute('data-tooltip-content')).toContain('(O)');
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.click(burn);
    expect(onSelect).toHaveBeenCalledWith('burn');
    vi.useRealTimers();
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
