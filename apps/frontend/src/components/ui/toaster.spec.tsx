import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Toaster, useToaster } from '@postmill-ai/react/toaster/toaster';

const ToastControls = () => {
  const toast = useToaster();
  return (
    <>
      <button onClick={() => toast.show('First message')}>Show first</button>
      <button onClick={() => toast.show('Second message', 'warning')}>Show second</button>
      <button
        onClick={() =>
          toast.show(
            'Saved to Files',
            'success',
            '/files?highlight=file-1',
            'Open in Files',
            true
          )
        }
      >
        Show sticky
      </button>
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

  it('keeps a sticky toast until it is dismissed', () => {
    renderToaster();

    fireEvent.click(screen.getByRole('button', { name: 'Show sticky' }));
    act(() => vi.advanceTimersByTime(10000));

    expect(screen.getByText('Saved to Files')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open in Files' })).toBeTruthy();
    expect(vi.getTimerCount()).toBe(0);

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText('Saved to Files')).toBeNull();
  });

  it('shows a queued transient toast after a sticky notice is dismissed', () => {
    renderToaster();

    fireEvent.click(screen.getByRole('button', { name: 'Show sticky' }));
    fireEvent.click(screen.getByRole('button', { name: 'Show first' }));
    expect(screen.getByText('Saved to Files')).toBeTruthy();
    expect(screen.queryByText('First message')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.getByText('First message')).toBeTruthy();
    act(() => vi.advanceTimersByTime(4300));
    expect(screen.queryByText('First message')).toBeNull();
  });
});
