import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

let currentPath = '/dashboard';
vi.mock('next/navigation', () => ({
  usePathname: () => currentPath,
}));

import { MenuItem } from './menu-item';

const icon = <svg aria-hidden="true" />;

describe('MenuItem', () => {
  beforeEach(() => {
    currentPath = '/dashboard';
  });

  it('uses a lighter hover treatment on an inactive link', () => {
    render(<MenuItem label="Campaigns" path="/campaigns" icon={icon} />);

    const className = screen.getByRole('link', { name: 'Campaigns' }).className;
    expect(className).toContain('hover:bg-boxHover');
    expect(className).not.toContain('hover:bg-boxFocused');
    expect(className).not.toContain('bg-boxFocused');
  });

  it('keeps the active treatment distinct from hover', () => {
    render(<MenuItem label="Home" path="/dashboard" icon={icon} />);

    const className = screen.getByRole('link', { name: 'Home' }).className;
    expect(className).toContain('bg-boxFocused');
    expect(className).toContain('before:bg-btnPrimary');
    expect(className).not.toContain('hover:bg-boxHover');
  });

  it('applies the same inactive treatment to button menu items', () => {
    render(<MenuItem label="More" path="/more" icon={icon} onClick={vi.fn()} />);

    const className = screen.getByRole('button', { name: 'More' }).className;
    expect(className).toContain('hover:bg-boxHover');
    expect(className).not.toContain('bg-boxFocused');
  });
});
