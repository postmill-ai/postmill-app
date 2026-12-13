import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

// i18next suspends while its catalogs load, and this spec has no Suspense
// boundary of its own; the English fallback is all the toast needs.
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

import { Toaster, useToaster } from '@postmill-ai/react/toaster/toaster';

const ShowToast: React.FC<{ text: string; sticky?: boolean }> = ({ text, sticky }) => {
  const toast = useToaster();
  return (
    <button
      type="button"
      onClick={() => toast.show(text, 'warning', undefined, undefined, sticky)}
    >
      show toast
    </button>
  );
};

const showToast = (text: string, sticky?: boolean) => {
  render(
    <>
      <Toaster />
      <ShowToast text={text} sticky={sticky} />
    </>
  );
  fireEvent.click(screen.getByRole('button', { name: 'show toast' }));
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('Toaster', () => {
  it('hides a normal toast after its short timeout', () => {
    showToast('Upload complete');
    expect(screen.getByText('Upload complete')).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(4200);
    });

    expect(screen.queryByText('Upload complete')).toBeNull();
  });

  it('keeps a sticky toast until the user dismisses it', () => {
    showToast('These files could not be saved', true);
    expect(screen.getByText('These files could not be saved')).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(60_000);
    });

    // Still on screen a minute later: this is the durable failure surface,
    // not the 4.2s confirmation toast.
    expect(screen.getByText('These files could not be saved')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));

    expect(screen.queryByText('These files could not be saved')).toBeNull();
  });
});
