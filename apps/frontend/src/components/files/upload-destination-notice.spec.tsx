import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, vars?: Record<string, unknown>) =>
    vars
      ? Object.entries(vars)
          .filter(([key]) => key !== 'interpolation')
          .reduce((text, [key, value]) => text.replace(`{{${key}}}`, String(value)), fallback)
      : fallback,
}));

import { UploadDestinationNotice } from './upload-destination-notice';

afterEach(cleanup);

describe('UploadDestinationNotice', () => {
  it('keeps an empty live region but draws no card when there is nothing to report', () => {
    const { container } = render(
      <UploadDestinationNotice destinations={[]} onOpen={vi.fn()} onDismiss={vi.fn()} />
    );

    // The region stays mounted so a later message is announced; the card is
    // absent so an empty notice takes no space.
    expect(screen.getByRole('status')).toBeTruthy();
    expect(container.querySelector('ul')).toBeNull();
    expect(screen.queryByText(/^Files uploaded to/)).toBeNull();
  });

  it('is a polite live region so the receipt is announced when it appears', () => {
    render(
      <UploadDestinationNotice
        destinations={[{ folderId: 'd1', name: 'Brand assets' }]}
        onOpen={vi.fn()}
        onDismiss={vi.fn()}
      />
    );

    const notice = screen.getByRole('status');
    expect(notice.getAttribute('aria-live')).toBe('polite');
    expect(notice.textContent).toContain('Files uploaded to “Brand assets”');
  });

  it('opens the destination it names', () => {
    const onOpen = vi.fn();
    render(
      <UploadDestinationNotice
        destinations={[{ folderId: 'd1', name: 'Brand assets' }]}
        onOpen={onOpen}
        onDismiss={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Open folder' }));

    expect(onOpen).toHaveBeenCalledWith('d1');
  });

  it('keeps folder names as text, not escaped markup', () => {
    render(
      <UploadDestinationNotice
        destinations={[{ folderId: 'd1', name: `Tom & Jerry's "best"` }]}
        onOpen={vi.fn()}
        onDismiss={vi.fn()}
      />
    );

    expect(screen.getByText('Files uploaded to “Tom & Jerry\'s "best"”')).toBeTruthy();
  });

  it('offers no destination link when the folder no longer resolves', () => {
    render(
      <UploadDestinationNotice
        destinations={[{ folderId: 'gone', name: null }]}
        onOpen={vi.fn()}
        onDismiss={vi.fn()}
      />
    );

    expect(
      screen.getByText('Files uploaded to a folder that is no longer available')
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Open folder' })).toBeNull();
  });

  it('dismisses on request', () => {
    const onDismiss = vi.fn();
    render(
      <UploadDestinationNotice
        destinations={[{ folderId: 'd1', name: 'Brand assets' }]}
        onOpen={vi.fn()}
        onDismiss={onDismiss}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss upload notice' }));

    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
