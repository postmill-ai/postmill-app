import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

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
      <button
        type="button"
        onClick={() =>
          toaster.show('Files uploaded to Archive', 'success', '/files/Archive', 'Open folder', true)
        }
      >
        show second sticky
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

  it('lets a multi-line destination notice grow instead of clipping it', () => {
    render(<Harness />);

    fireEvent.click(screen.getByText('show sticky'));
    const toast = screen
      .getByText('Files uploaded to Brand assets')
      .closest('div[class*="fixed"]');
    const classes = toast?.className.split(/\s+/) ?? [];

    expect(classes).toContain('min-h-[56px]');
    expect(classes).toContain('max-w-[560px]');
    expect(classes).not.toContain('h-[56px]');
    expect(classes).toContain('overflow-hidden');
  });

  it('queues a second durable notice so neither destination is discarded', () => {
    render(<Harness />);

    fireEvent.click(screen.getByText('show sticky'));
    fireEvent.click(screen.getByText('show second sticky'));
    expect(screen.getByText('Files uploaded to Brand assets')).toBeTruthy();
    expect(screen.queryByText('Files uploaded to Archive')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.getByText('Files uploaded to Archive')).toBeTruthy();
    expect(screen.queryByText('Files uploaded to Brand assets')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText('Files uploaded to Archive')).toBeNull();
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
    expect(screen.queryByText('Saved')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    // The original notice survives both the transient and its timer.
    expect(screen.getByText('Files uploaded to Brand assets')).toBeTruthy();
    expect(screen.getByText('Open folder')).toBeTruthy();
    expect(screen.queryByText('Saved')).toBeNull();

    // Dismissing it reveals the queued transient, which still auto-hides.
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.getByText('Saved')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(4200);
    });
    expect(screen.queryByText('Saved')).toBeNull();
  });
});
