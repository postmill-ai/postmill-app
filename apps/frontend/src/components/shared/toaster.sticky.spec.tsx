import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ dismiss: 'Dismiss' }));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) =>
    key === 'dismiss' ? h.dismiss : fallback ?? key,
}));

import { Toaster, useToaster } from '@postmill-ai/react/toaster/toaster';

const Harness = () => {
  const toaster = useToaster();
  return (
    <>
      <button
        type="button"
        onClick={() =>
          toaster.show(
            'Saved to Files: a.png',
            'success',
            '/files',
            'Open in Files',
            true
          )
        }
      >
        show sticky
      </button>
      <button type="button" onClick={() => toaster.show('Saved', 'success')}>
        show transient
      </button>
      <button
        type="button"
        onClick={() =>
          toaster.show(
            'Saved to Files: b.png',
            'success',
            '/files',
            'Open in Files',
            true
          )
        }
      >
        show second sticky
      </button>
      <Toaster />
    </>
  );
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  h.dismiss = 'Dismiss';
});

describe('Toaster sticky notices', () => {
  it('keeps a sticky notice and its Files action up until dismissed', () => {
    render(<Harness />);
    vi.useFakeTimers();

    fireEvent.click(screen.getByText('show sticky'));
    expect(screen.getByText('Saved to Files: a.png')).toBeTruthy();
    expect(screen.getByText('Open in Files')).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByText('Saved to Files: a.png')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));
    expect(screen.queryByText('Saved to Files: a.png')).toBeNull();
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

  it('keeps the sticky notice ahead of a transient toast until dismissed', () => {
    render(<Harness />);
    vi.useFakeTimers();

    fireEvent.click(screen.getByText('show sticky'));
    fireEvent.click(screen.getByText('show transient'));

    // The sticky notice owns the single visible slot; the transient waits.
    expect(screen.getByText('Saved to Files: a.png')).toBeTruthy();
    expect(screen.queryByText('Saved')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByText('Saved to Files: a.png')).toBeTruthy();
    expect(screen.getByText('Open in Files')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));
    expect(screen.getByText('Saved')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(4200);
    });
    expect(screen.queryByText('Saved')).toBeNull();
  });

  it('lets a transient toast finish before showing a sticky notice that arrives while it is visible', () => {
    render(<Harness />);
    vi.useFakeTimers();

    fireEvent.click(screen.getByText('show transient'));
    fireEvent.click(screen.getByText('show sticky'));

    // A warning shown just before a late-save notice must not be cut off.
    expect(screen.getByText('Saved')).toBeTruthy();
    expect(screen.queryByText('Saved to Files: a.png')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(4200);
    });
    expect(screen.queryByText('Saved')).toBeNull();
    expect(screen.getByText('Saved to Files: a.png')).toBeTruthy();
  });

  it('queues a second sticky notice instead of replacing the first', () => {
    render(<Harness />);

    fireEvent.click(screen.getByText('show sticky'));
    fireEvent.click(screen.getByText('show second sticky'));
    expect(screen.getByText('Saved to Files: a.png')).toBeTruthy();
    expect(screen.queryByText('Saved to Files: b.png')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));
    expect(screen.queryByText('Saved to Files: a.png')).toBeNull();
    expect(screen.getByText('Saved to Files: b.png')).toBeTruthy();
  });

  it('localizes the dismiss control for screen readers', () => {
    h.dismiss = 'Verwerfen';
    render(<Harness />);

    fireEvent.click(screen.getByText('show sticky'));
    expect(screen.getByRole('button', { name: 'Verwerfen' })).toBeTruthy();
  });

  it('does not let an older auto-hide timer dismiss a newer sticky notice', () => {
    render(<Harness />);
    vi.useFakeTimers();

    fireEvent.click(screen.getByText('show transient'));
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    fireEvent.click(screen.getByText('show sticky'));

    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(screen.getByText('Saved to Files: a.png')).toBeTruthy();
  });
});
