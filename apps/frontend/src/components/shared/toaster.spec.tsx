import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Toaster,
  useToaster,
} from '@postmill-ai/react/toaster/toaster';

// Prove the dismiss control takes its accessible name from the catalog rather
// than the English literal that shipped in the first revision (KAN-1810).
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) =>
    key === 'dismiss' ? 'Schließen' : fallback ?? key,
}));

const Harness = () => {
  const toast = useToaster();
  return (
    <>
      <button type="button" onClick={() => toast.show('Short notice')}>
        Show
      </button>
      <button
        type="button"
        onClick={() =>
          toast.showPersistent('Stays until dismissed', 'warning', '/files', 'Open Files')
        }
      >
        Show persistent
      </button>
      <Toaster />
    </>
  );
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('toaster persistent notices', () => {
  it('dismisses a normal toast automatically', () => {
    vi.useFakeTimers();
    render(<Harness />);

    fireEvent.click(screen.getByRole('button', { name: 'Show' }));
    expect(screen.getByText('Short notice')).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(5000);
    });

    expect(screen.queryByText('Short notice')).toBeNull();
  });

  it('keeps a persistent toast until dismissed', () => {
    vi.useFakeTimers();
    render(<Harness />);

    fireEvent.click(screen.getByRole('button', { name: 'Show persistent' }));

    expect(screen.getByText('Stays until dismissed')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open Files' })).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(60000);
    });
    expect(screen.getByText('Stays until dismissed')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Schließen' }));
    expect(screen.queryByText('Stays until dismissed')).toBeNull();
  });

  // KAN-1810 — a normal toast is its own slot, so it must not replace or
  // time out the persistent saved-to-Files notice.
  it('keeps a persistent notice when a later normal toast appears and expires', () => {
    vi.useFakeTimers();
    render(<Harness />);

    fireEvent.click(screen.getByRole('button', { name: 'Show persistent' }));
    fireEvent.click(screen.getByRole('button', { name: 'Show' }));

    expect(screen.getByText('Short notice')).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(5000);
    });

    expect(screen.queryByText('Short notice')).toBeNull();
    expect(screen.getByText('Stays until dismissed')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Schließen' }));
    expect(screen.queryByText('Stays until dismissed')).toBeNull();
  });

  it('announces a persistent notice through an assertive live region', () => {
    render(<Harness />);

    fireEvent.click(screen.getByRole('button', { name: 'Show persistent' }));

    const alert = screen.getByRole('alert');
    expect(alert.getAttribute('aria-live')).toBe('assertive');
    expect(alert.getAttribute('aria-atomic')).toBe('true');
    expect(alert.textContent).toContain('Stays until dismissed');
    // Catalog-sourced accessible name, not a hardcoded English label.
    expect(screen.getByRole('button', { name: 'Schließen' })).toBeTruthy();
  });
});
