import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PollBuilder } from './poll.builder';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

const renderPoll = () =>
  render(
    <PollBuilder
      value={{ options: ['Yes', 'No'], duration: 24 }}
      onChange={vi.fn()}
    />
  );

describe('PollBuilder', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('works when crypto.randomUUID is unavailable on an insecure origin', () => {
    vi.stubGlobal('crypto', {});
    renderPoll();

    expect(screen.getAllByRole('textbox')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: '+ Add Option' }));
    expect(screen.getAllByRole('textbox')).toHaveLength(3);
  });

  it('works when the crypto global is absent entirely', () => {
    vi.stubGlobal('crypto', undefined);
    renderPoll();

    expect(screen.getAllByRole('textbox')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: '+ Add Option' }));
    expect(screen.getAllByRole('textbox')).toHaveLength(3);
  });

  it('prefers crypto.randomUUID when the browser provides it', () => {
    const randomUUID = vi.fn(() => `uuid-${randomUUID.mock.calls.length}`);
    vi.stubGlobal('crypto', { randomUUID });
    renderPoll();

    const initialCalls = randomUUID.mock.calls.length;
    expect(initialCalls).toBeGreaterThanOrEqual(2);

    fireEvent.click(screen.getByRole('button', { name: '+ Add Option' }));
    expect(randomUUID.mock.calls.length).toBe(initialCalls + 1);
  });
});
