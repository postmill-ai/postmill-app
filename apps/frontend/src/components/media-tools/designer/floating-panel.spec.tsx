import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { FloatingPanel } from './floating-panel';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

const originalWidth = window.innerWidth;
const originalHeight = window.innerHeight;

beforeEach(() => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
});

afterEach(() => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalHeight });
});

const props = {
  title: 'Layers',
  onClose: vi.fn(),
  onPositionChange: vi.fn(),
  position: { x: 72, y: 16, height: 360 },
};

describe('FloatingPanel mobile viewport', () => {
  it('portals to the viewport and clamps below the Designer header', () => {
    const onPositionChange = vi.fn();
    render(
      <FloatingPanel {...props} mobile onPositionChange={onPositionChange}>
        <div>Layer rows</div>
      </FloatingPanel>
    );

    const dialog = screen.getByRole('dialog', { name: 'Layers' });
    expect(dialog.parentElement).toBe(document.body);
    expect(dialog.className).toContain('fixed');
    expect(onPositionChange).toHaveBeenCalledWith({ x: 72, y: 176, height: 360 });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(props.onClose).toHaveBeenCalled();
  });

  it('clamps restored off-screen coordinates and height to the viewport', () => {
    const onPositionChange = vi.fn();
    render(
      <FloatingPanel
        {...props}
        mobile
        position={{ x: 500, y: 800, height: 600 }}
        onPositionChange={onPositionChange}
      >
        <div>Layer rows</div>
      </FloatingPanel>
    );

    expect(onPositionChange).toHaveBeenCalledWith({ x: 122, y: 236, height: 600 });
  });

  it('keeps desktop panels in their existing relative container', () => {
    const onPositionChange = vi.fn();
    const { container } = render(
      <FloatingPanel {...props} onPositionChange={onPositionChange}>
        <div>Layer rows</div>
      </FloatingPanel>
    );

    const dialog = screen.getByRole('dialog', { name: 'Layers' });
    expect(dialog.parentElement).toBe(container);
    expect(dialog.className).toContain('absolute');
    expect(onPositionChange).not.toHaveBeenCalled();
  });
});
