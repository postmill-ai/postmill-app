import React from 'react';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import de from '@postmill-ai/react/translation/locales/de/translation.json';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  openModal: vi.fn(),
  show: vi.fn(),
  writeText: vi.fn(),
}));

const translation = vi.hoisted(() => ({
  catalog: undefined as Record<string, string> | undefined,
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: mocks.openModal }),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mocks.show }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (key: string, fallback: string) =>
      translation.catalog?.[key] || fallback,
}));

import { AiContentTools } from './ai.content.tools';

const close = vi.fn();

const renderDialog = (
  onInsert: ((content: string, mode: 'append' | 'replace') => boolean) | null =
    vi.fn(() => true),
  triggerName = 'AI content tools'
) => {
  render(
    <AiContentTools
      value="Original post"
      {...(onInsert ? { onInsert } : {})}
    />
  );
  fireEvent.click(
    screen.getByRole('button', { name: triggerName })
  );

  expect(mocks.openModal).toHaveBeenCalledTimes(1);
  const { children } = mocks.openModal.mock.calls[0][0];
  render(<>{children(close)}</>);

  return onInsert;
};

const generateVariant = async () => {
  fireEvent.click(screen.getAllByRole('tab', { name: 'A/B Variants' })[0]);
  mocks.fetch.mockResolvedValue({
    ok: true,
    json: async () => ({
      variants: [{ tone: 'Playful', content: 'Generated result' }],
    }),
  });
  fireEvent.click(screen.getByRole('button', { name: 'Generate Variants' }));
  expect(await screen.findByText('Generated result')).toBeTruthy();
};

beforeEach(() => {
  mocks.fetch.mockReset();
  mocks.openModal.mockReset();
  mocks.show.mockReset();
  mocks.writeText.mockReset();
  mocks.writeText.mockResolvedValue(undefined);
  close.mockReset();
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: mocks.writeText },
  });
});

afterEach(() => {
  translation.catalog = undefined;
  cleanup();
});

describe('AiContentTools', () => {
  it('prefills Content from the originating post', () => {
    renderDialog();

    expect(screen.getByDisplayValue('Original post')).toBeTruthy();
  });

  // KAN-1000: the three tab label keys were absent from every catalog, so the
  // tabs stayed English in every locale. Resolve through the real German
  // catalog.
  it('renders the tab labels in the active locale', () => {
    translation.catalog = de as Record<string, string>;
    renderDialog(undefined, de.ai_content_tools);

    expect(screen.getByRole('tab', { name: 'Neu verwenden' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Übersetzen' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'A/B-Varianten' })).toBeTruthy();
  });

  it.each([
    { mode: 'append' as const, label: 'Add to post' },
    { mode: 'replace' as const, label: 'Replace post text' },
  ])('passes the exact generated result for $mode', async ({ mode, label }) => {
    const onInsert = renderDialog();
    await generateVariant();

    fireEvent.click(screen.getByRole('button', { name: label }));

    expect(onInsert).toHaveBeenCalledWith('Generated result', mode);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('copies without inserting or closing the dialog', async () => {
    const onInsert = renderDialog();
    await generateVariant();

    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));

    await waitFor(() => {
      expect(mocks.writeText).toHaveBeenCalledWith('Generated result');
    });
    expect(onInsert).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });

  it('keeps generated results copy-only without an insert callback', async () => {
    renderDialog(null);
    await generateVariant();

    expect(screen.getByRole('button', { name: 'Copy' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add to post' })).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'Replace post text' })
    ).toBeNull();
  });
});
