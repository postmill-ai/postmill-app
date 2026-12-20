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
        onClick={() => toaster.show('Failed to save your post', 'warning')}
      >
        show warning
      </button>
      <button
        type="button"
        onClick={() =>
          toaster.show('Rate limit reached. Try again later.', 'warning')
        }
      >
        show second warning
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

  it('shows a warning transient over a sticky notice and restores the sticky notice afterwards', () => {
    render(<Harness />);
    vi.useFakeTimers();

    fireEvent.click(screen.getByText('show sticky'));
    fireEvent.click(screen.getByText('show warning'));

    // The warning takes the single toast slot immediately instead of waiting
    // for the sticky notice to be dismissed.
    expect(screen.getByText('Failed to save your post')).toBeTruthy();
    expect(screen.queryByText('Saved to Files: a.png')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(4200);
    });

    // Once the warning auto-hides, the sticky notice and its action return.
    expect(screen.queryByText('Failed to save your post')).toBeNull();
    expect(screen.getByText('Saved to Files: a.png')).toBeTruthy();
    expect(screen.getByText('Open in Files')).toBeTruthy();

    // The restored sticky notice stays until dismissed.
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByText('Saved to Files: a.png')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));
    expect(screen.queryByText('Saved to Files: a.png')).toBeNull();
  });

  it('gives a newer warning over a sticky notice its full timeout before restoring the sticky notice', () => {
    render(<Harness />);
    vi.useFakeTimers();

    fireEvent.click(screen.getByText('show sticky'));
    fireEvent.click(screen.getByText('show warning'));
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    fireEvent.click(screen.getByText('show second warning'));

    expect(screen.getByText('Rate limit reached. Try again later.')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(1200);
    });
    // The first warning's timer must not restore the sticky notice early.
    expect(screen.getByText('Rate limit reached. Try again later.')).toBeTruthy();
    expect(screen.queryByText('Saved to Files: a.png')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(screen.getByText('Saved to Files: a.png')).toBeTruthy();
  });

  it('keeps sticky notices queued in order when a warning interrupts them', () => {
    render(<Harness />);
    vi.useFakeTimers();

    fireEvent.click(screen.getByText('show sticky'));
    fireEvent.click(screen.getByText('show warning'));
    fireEvent.click(screen.getByText('show second sticky'));
    expect(screen.getByText('Failed to save your post')).toBeTruthy();
    expect(screen.queryByText('Saved to Files: b.png')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(4200);
    });
    expect(screen.getByText('Saved to Files: a.png')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));
    expect(screen.getByText('Saved to Files: b.png')).toBeTruthy();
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
