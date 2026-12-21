import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';

let mode = 'dark';
const setMode = vi.fn((next: string) => {
  mode = next;
});

vi.mock('react-use-cookie', () => ({
  default: () => [mode, setMode],
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

import ModeComponent from './mode.component';

afterEach(() => {
  cleanup();
  mode = 'dark';
  setMode.mockClear();
});

describe('ModeComponent', () => {
  it('is a named button that keyboard and screen-reader users can reach', () => {
    render(<ModeComponent />);

    const toggle = screen.getByRole('button', { name: 'Switch to light mode' });
    expect(toggle.getAttribute('type')).toBe('button');
    fireEvent.click(toggle);
    expect(setMode).toHaveBeenCalledWith('light');
  });

  it('names the opposite theme in light mode', () => {
    mode = 'light';
    render(<ModeComponent />);

    expect(screen.getByRole('button', { name: 'Switch to dark mode' })).toBeTruthy();
  });
});
