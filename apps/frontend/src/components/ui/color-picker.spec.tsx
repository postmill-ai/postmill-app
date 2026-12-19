import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

import { ColorPicker } from './color-picker';

afterEach(cleanup);

describe('ColorPicker', () => {
  it('exposes the selected preset through aria-pressed', () => {
    const { rerender } = render(<ColorPicker value={null} onChange={vi.fn()} />);

    expect(screen.getByRole('button', { name: 'Default' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: '#e5484d' }).getAttribute('aria-pressed')).toBe('false');

    rerender(<ColorPicker value="#e5484d" onChange={vi.fn()} />);

    expect(screen.getByRole('button', { name: 'Default' }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('button', { name: '#e5484d' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('selects presets with normal button activation and exposes the default as null', () => {
    const onChange = vi.fn();
    const { rerender } = render(<ColorPicker value={null} onChange={onChange} />);

    fireEvent.click(screen.getByRole('button', { name: '#30a46c' }));
    expect(onChange).toHaveBeenLastCalledWith('#30a46c');

    rerender(<ColorPicker value="#30a46c" onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'Default' }));
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it('gives every preset swatch a visible keyboard-focus treatment', () => {
    render(<ColorPicker value={null} onChange={vi.fn()} />);

    for (const swatch of screen.getAllByRole('button')) {
      expect(swatch.className).toContain('focus-visible:ring-textColor');
      expect(swatch.className).not.toContain('focus-visible:outline');
    }
  });

  it('labels the custom color input and shows focus on its control', () => {
    const onChange = vi.fn();
    render(<ColorPicker value={null} onChange={onChange} />);

    const input = screen.getByLabelText('Custom color');
    expect(input.getAttribute('type')).toBe('color');
    expect(input.parentElement?.className).toContain('focus-within:ring-textColor');
    expect(input.parentElement?.className).not.toContain('focus-within:outline');

    fireEvent.change(input, { target: { value: '#123456' } });
    expect(onChange).toHaveBeenLastCalledWith('#123456');
  });

  it('names the group after the visible label', () => {
    render(<ColorPicker value={null} onChange={vi.fn()} label="Color on the calendar" />);

    expect(screen.getByRole('group', { name: 'Color on the calendar' })).toBeTruthy();
  });
});
