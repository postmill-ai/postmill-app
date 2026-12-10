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

describe('FloatingPanel keyboard resizing', () => {
  it('resizes with arrows and Home/End within the configured bounds', () => {
    const onPositionChange = vi.fn();
    render(
      <FloatingPanel {...props} maxHeight={600} onPositionChange={onPositionChange}>
        <div>Layer rows</div>
      </FloatingPanel>
    );

    const separator = screen.getByRole('slider');
    expect(separator.tabIndex).toBe(0);
    expect(separator.getAttribute('aria-orientation')).toBe('vertical');
    expect(separator.getAttribute('aria-valuenow')).toBe('360');
    expect(separator.getAttribute('aria-valuemin')).toBe('160');
    expect(separator.getAttribute('aria-valuemax')).toBe('600');

    fireEvent.keyDown(separator, { key: 'ArrowUp' });
    expect(onPositionChange).toHaveBeenLastCalledWith({ x: 72, y: 16, height: 368 });
    fireEvent.keyDown(separator, { key: 'ArrowDown', shiftKey: true });
    expect(onPositionChange).toHaveBeenLastCalledWith({ x: 72, y: 16, height: 336 });
    fireEvent.keyDown(separator, { key: 'Home' });
    expect(onPositionChange).toHaveBeenLastCalledWith({ x: 72, y: 16, height: 160 });
    fireEvent.keyDown(separator, { key: 'End' });
    expect(onPositionChange).toHaveBeenLastCalledWith({ x: 72, y: 16, height: 600 });
  });
});

describe('FloatingPanel mobile viewport', () => {
  it('portals to the viewport and clamps below the Designer header', () => {
    const onPositionChange = vi.fn();
    render(
      <FloatingPanel {...props} mobile topInset={176} onPositionChange={onPositionChange}>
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
        topInset={176}
        position={{ x: 500, y: 800, height: 600 }}
        onPositionChange={onPositionChange}
      >
        <div>Layer rows</div>
      </FloatingPanel>
    );

    expect(onPositionChange).toHaveBeenCalledWith({ x: 122, y: 236, height: 600 });
  });

  it('uses the fallback header inset before the Designer has measured it', () => {
    const onPositionChange = vi.fn();
    render(
      <FloatingPanel {...props} mobile onPositionChange={onPositionChange}>
        <div>Layer rows</div>
      </FloatingPanel>
    );

    expect(onPositionChange).toHaveBeenCalledWith({ x: 72, y: 176, height: 360 });
  });

  it('honors the measured header inset instead of a hard-coded header height', () => {
    const onPositionChange = vi.fn();
    render(
      <FloatingPanel {...props} mobile topInset={40} onPositionChange={onPositionChange}>
        <div>Layer rows</div>
      </FloatingPanel>
    );

    expect(onPositionChange).toHaveBeenCalledWith({ x: 72, y: 40, height: 360 });
  });

  it('treats a measured header bottom of zero as real, not as missing', () => {
    const onPositionChange = vi.fn();
    render(
      <FloatingPanel
        {...props}
        mobile
        topInset={0}
        position={{ x: 72, y: 0, height: 360 }}
        onPositionChange={onPositionChange}
      >
        <div>Layer rows</div>
      </FloatingPanel>
    );

    expect(onPositionChange).toHaveBeenCalledWith({ x: 72, y: 8, height: 360 });
  });

  it('portals into the provided container instead of the body', () => {
    const onPositionChange = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);
    render(
      <FloatingPanel {...props} mobile topInset={176} portalContainer={host} onPositionChange={onPositionChange}>
        <div>Layer rows</div>
      </FloatingPanel>
    );

    const dialog = screen.getByRole('dialog', { name: 'Layers' });
    expect(dialog.parentElement).toBe(host);
    host.remove();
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
