import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PollBuilder } from './poll.builder';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () =>
    (key: string, fallback: string, params?: Record<string, unknown>) =>
      Object.entries(params || {}).reduce(
        (text, [name, value]) => text.replaceAll(`{{${name}}}`, String(value)),
        fallback || key
      ),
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

  it('emits and displays an invalid below-minimum poll instead of retaining stale options', () => {
    const onChange = vi.fn();
    render(
      <PollBuilder
        value={{ options: ['Yes', 'No'], duration: 24 }}
        onChange={onChange}
      />
    );

    fireEvent.change(screen.getByRole('textbox', { name: 'Poll option 2' }), {
      target: { value: '' },
    });

    expect(onChange).toHaveBeenLastCalledWith({
      options: ['Yes'],
      duration: 24,
    });
    expect(screen.getByRole('alert').textContent).toBe(
      'Add at least 2 poll options.'
    );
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
