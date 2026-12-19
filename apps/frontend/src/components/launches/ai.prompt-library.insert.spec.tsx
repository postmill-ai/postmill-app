import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  show: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mocks.show }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

import { AiPromptLibraryInsert } from './ai.prompt-library.insert';

const prompts = [
  {
    id: 'prompt-1',
    title: 'Launch checklist',
    content: 'Write a launch announcement',
  },
  {
    id: 'prompt-2',
    title: 'Weekly recap',
    content: 'Summarize this week in social media',
  },
];

const renderLibrary = () => {
  const onInsertText = vi.fn();
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <AiPromptLibraryInsert onInsertText={onInsertText} />
    </SWRConfig>
  );
  fireEvent.click(screen.getByText('Prompts'));
  return onInsertText;
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.fetch.mockResolvedValue({
    ok: true,
    json: async () => prompts,
  });
});

afterEach(cleanup);

describe('AiPromptLibraryInsert', () => {
  it('inserts saved prompts with Enter and Space', async () => {
    const onInsertText = renderLibrary();
    const firstPrompt = await screen.findByRole('button', {
      name: /Launch checklist/,
    });

    expect(firstPrompt.tabIndex).toBe(0);
    fireEvent.keyDown(firstPrompt, { key: 'Enter' });
    expect(onInsertText).toHaveBeenCalledWith('Write a launch announcement');
    expect(screen.queryByText('Launch checklist')).toBeNull();

    fireEvent.click(screen.getByText('Prompts'));
    const secondPrompt = await screen.findByRole('button', {
      name: /Weekly recap/,
    });
    expect(secondPrompt.tabIndex).toBe(0);
    fireEvent.keyDown(secondPrompt, { key: ' ' });
    expect(onInsertText).toHaveBeenCalledWith(
      'Summarize this week in social media'
    );
    expect(onInsertText).toHaveBeenCalledTimes(2);
  });

  it('keeps pointer insertion unchanged', async () => {
    const onInsertText = renderLibrary();
    fireEvent.click(await screen.findByText('Launch checklist'));

    expect(onInsertText).toHaveBeenCalledWith('Write a launch announcement');
    expect(screen.queryByText('Launch checklist')).toBeNull();
  });

  it('reveals the delete button for keyboard focus', async () => {
    renderLibrary();
    const deleteButtons = await screen.findAllByRole('button', {
      name: 'Delete prompt',
    });
    const deleteButton = deleteButtons[0];

    deleteButton.focus();
    expect(document.activeElement).toBe(deleteButton);
    expect(deleteButton.className).toContain('focus-visible:opacity-100');
    expect(deleteButton.className).toContain('group-focus-within:opacity-100');
  });
});
