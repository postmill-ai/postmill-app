import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Toaster, useToaster } from '@postmill-ai/react/toaster/toaster';

const Harness = () => {
  const toaster = useToaster();
  return (
    <>
      <button
        type="button"
        onClick={() =>
          toaster.show('Files uploaded to Brand assets', 'success', '/files/Brand%20assets', 'Open folder', true)
        }
      >
        show sticky
      </button>
      <button type="button" onClick={() => toaster.show('Saved', 'success')}>
        show transient
      </button>
      <Toaster />
    </>
  );
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('Toaster sticky notices', () => {
  it('keeps a sticky notice and its folder action until dismissed', () => {
    render(<Harness />);
    vi.useFakeTimers();

    fireEvent.click(screen.getByText('show sticky'));
    expect(screen.getByText('Files uploaded to Brand assets')).toBeTruthy();
    expect(screen.getByText('Open folder').getAttribute('href')).toBe('/files/Brand%20assets');

    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByText('Files uploaded to Brand assets')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText('Files uploaded to Brand assets')).toBeNull();
  });

  it('still auto-hides a non-sticky notice', () => {
    render(<Harness />);
    vi.useFakeTimers();

    fireEvent.click(screen.getByText('show transient'));
    expect(screen.getByText('Saved')).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(4200);
    });
    expect(screen.queryByText('Saved')).toBeNull();
  });

  it('does not let a newer transient notice cut a sticky one short', () => {
    render(<Harness />);
    vi.useFakeTimers();

    fireEvent.click(screen.getByText('show sticky'));
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    fireEvent.click(screen.getByText('show transient'));
    act(() => {
      vi.advanceTimersByTime(4200);
    });
    expect(screen.queryByText('Saved')).toBeNull();

    fireEvent.click(screen.getByText('show sticky'));
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByText('Files uploaded to Brand assets')).toBeTruthy();
  });
});
