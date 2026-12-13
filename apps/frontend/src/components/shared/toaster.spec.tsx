import React from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Toaster, useToaster } from '@postmill-ai/react/toaster/toaster';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback || key,
}));

const Trigger = ({
  sticky,
  text,
}: {
  sticky?: boolean;
  text: string;
}) => {
  const toaster = useToaster();
  return (
    <button
      type="button"
      onClick={() =>
        toaster.show(text, 'warning', '/files', 'Open Files', sticky)
      }
    >
      show
    </button>
  );
};

const showToast = (text: string, sticky?: boolean) => {
  render(
    <>
      <Toaster />
      <Trigger text={text} sticky={sticky} />
    </>
  );
  fireEvent.click(screen.getByText('show'));
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('Toaster', () => {
  it('auto-hides a normal toast after 4.2 seconds', () => {
    showToast('done');

    expect(screen.getByText('done')).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(4200);
    });

    expect(screen.queryByText('done')).toBeNull();
  });

  it('keeps a sticky toast until it is dismissed', () => {
    showToast('saved to Files', true);

    act(() => {
      vi.advanceTimersByTime(60_000);
    });

    expect(screen.getByText('saved to Files')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));

    expect(screen.queryByText('saved to Files')).toBeNull();
  });

  it('renders the Files action on a sticky toast', () => {
    showToast('saved to Files', true);

    expect(
      screen.getByRole('link', { name: 'Open Files' }).getAttribute('href')
    ).toBe('/files');
  });
});
