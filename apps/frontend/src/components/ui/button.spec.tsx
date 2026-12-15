import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { Button } from '@postmill-ai/react/form/button';

describe('Button loading accessibility', () => {
  it('keeps its accessible name and disables activation while loading', () => {
    const onClick = vi.fn();
    render(<Button loading onClick={onClick}>Submit for review</Button>);

    const button = screen.getByRole('button', { name: 'Submit for review' }) as HTMLButtonElement;
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('retains the accessible name with native disabled behavior', () => {
    render(<Button loading disabled>Submit for review</Button>);

    const button = screen.getByRole('button', { name: 'Submit for review' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute('aria-busy')).toBe('true');
  });
});

describe('Button sizing', () => {
  it('keeps the existing default dimensions', () => {
    render(<Button>Default</Button>);

    const button = screen.getByRole('button', { name: 'Default' });
    expect(button.className).toContain('h-[40px]');
    expect(button.className).toContain('px-[20px]');
    expect(button.className).toContain('text-[14px]');
  });

  it('uses compact text sizing without competing default classes', () => {
    render(<Button size="compact">Apply</Button>);

    const button = screen.getByRole('button', { name: 'Apply' });
    expect(button.className).toContain('h-[30px]');
    expect(button.className).toContain('px-[12px]');
    expect(button.className).toContain('text-[11px]');
    expect(button.className).not.toContain('h-[40px]');
    expect(button.className).not.toContain('px-[20px]');
    expect(button.className).not.toContain('text-[14px]');
  });

  it('uses compact icon sizing without horizontal padding or default classes', () => {
    render(<Button size="compact-icon" aria-label="Preview template">○</Button>);

    const button = screen.getByRole('button', { name: 'Preview template' });
    expect(button.className).toContain('h-[30px]');
    expect(button.className).toContain('px-0');
    expect(button.className).toContain('text-[11px]');
    expect(button.className).not.toContain('h-[40px]');
    expect(button.className).not.toContain('px-[20px]');
    expect(button.className).not.toContain('text-[14px]');
  });
});
