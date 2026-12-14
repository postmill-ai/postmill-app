import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AiPromptLibraryInsert } from '../launches/ai.prompt-library.insert';
import { MenuItem, ToolbarDropdown } from './toolbar-dropdown';

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

vi.mock(
  '@postmill-ai/react/translation/get.transation.service.client',
  () => ({
    useT:
      () =>
      (_key: string, fallback: string) =>
        fallback,
  })
);

vi.mock('swr', () => ({
  default: () => ({ data: [], isLoading: false, mutate: vi.fn() }),
}));

afterEach(cleanup);

describe('ToolbarDropdown', () => {
  it('closes on selection and preserves the nested item action', () => {
    const onSelect = vi.fn();

    render(
      <ToolbarDropdown label="AI" icon={<span />}>
        <MenuItem nested label="Content Tools">
          <button type="button" onClick={onSelect}>
            Open Content Tools
          </button>
        </MenuItem>
      </ToolbarDropdown>
    );

    fireEvent.click(screen.getByText('AI'));
    const item = screen.getByRole('button', {
      name: 'Open Content Tools',
    });

    fireEvent.click(item);

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole('button', { name: 'Open Content Tools' })
    ).toBeNull();
  });

  it('closes on Escape but stays open on other keys', () => {
    render(
      <ToolbarDropdown label="AI" icon={<span />}>
        <MenuItem nested label="Content Tools">
          <button type="button">Open Content Tools</button>
        </MenuItem>
      </ToolbarDropdown>
    );

    fireEvent.click(screen.getByText('AI'));
    const menu = screen.getByRole('menu', { name: 'AI' });

    fireEvent.keyDown(menu, { key: 'ArrowDown' });

    expect(screen.getByRole('menu', { name: 'AI' })).toBeTruthy();

    fireEvent.keyDown(menu, { key: 'Escape' });

    expect(screen.queryByRole('menu', { name: 'AI' })).toBeNull();
  });

  it('keeps the Prompt Library inline panel open inside the menu', () => {
    render(
      <ToolbarDropdown label="AI" icon={<span />}>
        <MenuItem nested label="Prompt Library">
          <AiPromptLibraryInsert />
        </MenuItem>
      </ToolbarDropdown>
    );

    fireEvent.click(screen.getByText('AI'));
    fireEvent.click(screen.getByText('Prompts'));

    expect(screen.getByRole('menu', { name: 'AI' })).toBeTruthy();
    expect(screen.getByText('Saved Prompts')).toBeTruthy();

    fireEvent.click(screen.getByText('Add New'));

    expect(screen.getByPlaceholderText('Prompt title...')).toBeTruthy();
    expect(screen.getByRole('menu', { name: 'AI' })).toBeTruthy();
  });
});
