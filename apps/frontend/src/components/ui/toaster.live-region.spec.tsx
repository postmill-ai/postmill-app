import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Toaster, useToaster } from '@postmill-ai/react/toaster/toaster';

const ShowToast = ({
  text,
  type,
  label = 'Show toast',
}: {
  text: string;
  type?: 'success' | 'warning';
  label?: string;
}) => {
  const toaster = useToaster();
  return (
    <button type="button" onClick={() => toaster.show(text, type)}>
      {label}
    </button>
  );
};

describe('Toaster live region', () => {
  it('mounts a polite status region before any toast is shown', () => {
    render(<Toaster />);

    const region = screen.getByRole('status');
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(region.getAttribute('aria-atomic')).toBe('true');
    expect(region.textContent).toBe('');
  });

  it('announces the message inside the existing live region', () => {
    render(
      <>
        <Toaster />
        <ShowToast text='Saved to "Brand assets"' type="success" />
      </>
    );

    const region = screen.getByRole('status');
    act(() => {
      screen.getByRole('button', { name: 'Show toast' }).click();
    });

    expect(region.textContent).toContain('Saved to "Brand assets"');
  });

  it('reuses the same region for consecutive messages and swaps its text', () => {
    render(
      <>
        <Toaster />
        <ShowToast text="First notice" label="Show first" />
        <ShowToast text="Second notice" type="warning" label="Show second" />
      </>
    );

    const region = screen.getByRole('status');
    act(() => {
      screen.getByRole('button', { name: 'Show first' }).click();
    });
    expect(region.textContent).toContain('First notice');

    act(() => {
      screen.getByRole('button', { name: 'Show second' }).click();
    });
    expect(screen.getByRole('status')).toBe(region);
    expect(region.textContent).toContain('Second notice');
    expect(region.textContent).not.toContain('First notice');
  });
});
