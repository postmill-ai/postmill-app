import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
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
    expect(button.className).toContain('btn-size-default');
    expect(button.className).not.toContain('h-[40px]');
    expect(button.className).not.toContain('px-[20px]');
    expect(button.className).not.toContain('text-[14px]');
  });

  it('uses compact sizing without competing default classes', () => {
    render(<Button size="compact">Apply</Button>);

    const button = screen.getByRole('button', { name: 'Apply' });
    expect(button.className).toContain('btn-size-compact');
    expect(button.className).not.toContain('btn-size-default');
    expect(button.className).not.toContain('h-[40px]');
    expect(button.className).not.toContain('px-[20px]');
    expect(button.className).not.toContain('text-[14px]');
  });

  it('uses compact icon sizing without default classes', () => {
    render(<Button size="compact-icon" aria-label="Preview template">○</Button>);

    const button = screen.getByRole('button', { name: 'Preview template' });
    expect(button.className).toContain('btn-size-compact-icon');
    expect(button.className).not.toContain('btn-size-default');
    expect(button.className).not.toContain('h-[40px]');
    expect(button.className).not.toContain('px-[20px]');
    expect(button.className).not.toContain('text-[14px]');
  });

  it('keeps caller size utilities so they win over the variant dimensions', () => {
    render(<Button className="h-[34px] px-[10px] text-[12px]">Caller sized</Button>);

    const button = screen.getByRole('button', { name: 'Caller sized' });
    expect(button.className).toContain('btn-size-default');
    expect(button.className).toContain('h-[34px]');
    expect(button.className).toContain('px-[10px]');
    expect(button.className).toContain('text-[12px]');
  });

  it('defines the variant dimensions in the components layer so utility overrides win', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../../app/tailwind.css'), 'utf8');
    const block = css
      .match(/@layer components \{[\s\S]*?\n\}/g)
      ?.find((candidate) => candidate.includes('.btn-size-default'));

    expect(block).toBeTruthy();
    for (const sizeClass of ['btn-size-default', 'btn-size-compact', 'btn-size-compact-icon']) {
      expect(block).toContain(`.${sizeClass}`);
    }
  });
});
