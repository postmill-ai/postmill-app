import React from 'react';
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ShortcutsOverlay } from './shortcuts';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

afterEach(() => vi.restoreAllMocks());

describe('ShortcutsOverlay platform labels', () => {
  it('uses Ctrl, Alt, and Shift on Windows/Linux, including touchpad and video rows', () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Linux x86_64');
    render(<ShortcutsOverlay onClose={vi.fn()} videoMode touchpadMode />);

    for (const label of [
      'Ctrl + Z',
      'Shift + Ctrl + Z',
      'Alt + Ctrl + A',
      'Shift + Ctrl + >',
      'Ctrl + K',
      'Ctrl + F',
      'Shift / Ctrl + click',
      'Pinch / Ctrl + scroll',
    ]) {
      expect(screen.getByText(label)).toBeDefined();
    }
    expect(document.body.textContent).not.toContain('⌘/Ctrl');
    expect(document.body.textContent).not.toContain('⌘');
  });

  it('distinguishes pixel and layer selection labels per key', () => {
    render(<ShortcutsOverlay onClose={vi.fn()} />);

    expect(screen.getByText('Deselect pixels')).toBeDefined();
    expect(screen.getByText('Deselect layers')).toBeDefined();
    expect(screen.getByText('Select all pixels')).toBeDefined();
    expect(screen.getByText('Select all layers')).toBeDefined();
    expect(screen.queryAllByText('Deselect')).toHaveLength(0);
  });

  it('uses Command and macOS modifier symbols on macOS', async () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    render(<ShortcutsOverlay onClose={vi.fn()} videoMode touchpadMode />);

    for (const label of ['⌘Z', '⇧⌘Z', '⌥⌘A', '⇧⌘>', '⌘K', '⌘F']) {
      expect(await screen.findByText(label)).toBeDefined();
    }
    expect(document.body.textContent).not.toContain('Ctrl');
    expect(document.body.textContent).toContain('Shift / ⌘ + click');
    expect(document.body.textContent).toContain('Pinch / ⌘ + scroll');
  });
});
