import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Toaster, useToaster } from '@postmill-ai/react/toaster/toaster';

// Toaster reads its dismiss label through useT, which suspends until i18next
// has loaded catalogs; this timing spec does not need real translations.
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback ?? key,
}));

const ToastControls = () => {
  const toast = useToaster();
  return (
    <>
      <button onClick={() => toast.show('First message')}>Show first</button>
      <button onClick={() => toast.show('Second message', 'warning')}>Show second</button>
    </>
  );
};

const renderToaster = () => render(
  <>
    <ToastControls />
    <Toaster />
  </>
);

describe('Toaster dismissal timing', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('keeps the newest toast visible for its full timeout', () => {
    renderToaster();

    fireEvent.click(screen.getByRole('button', { name: 'Show first' }));
    act(() => vi.advanceTimersByTime(3000));
    fireEvent.click(screen.getByRole('button', { name: 'Show second' }));
    act(() => vi.advanceTimersByTime(1200));

    expect(screen.getByText('Second message')).toBeTruthy();
    act(() => vi.advanceTimersByTime(3000));
    expect(screen.queryByText('Second message')).toBeNull();
  });

  it('cancels the active dismissal timer on unmount', () => {
    const { unmount } = renderToaster();
    fireEvent.click(screen.getByRole('button', { name: 'Show first' }));

    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
