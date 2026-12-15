import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AiImage } from '../launches/ai.image';
import { AiPromptLibraryInsert } from '../launches/ai.prompt-library.insert';
import { AiVideo } from '../launches/ai.video';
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
    const item = screen.getByRole('menuitem', {
      name: 'Open Content Tools',
    });

    fireEvent.click(item);

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole('menuitem', { name: 'Open Content Tools' })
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

  it('moves focus into the menu and supports roving keyboard navigation', () => {
    render(
      <ToolbarDropdown label="AI" icon={<span />}>
        <MenuItem label="First">
          <button type="button">First action</button>
        </MenuItem>
        <MenuItem label="Second">
          <button type="button">Second action</button>
        </MenuItem>
      </ToolbarDropdown>
    );

    const trigger = screen.getByRole('button', { name: 'AI' });
    fireEvent.click(trigger);
    const first = screen.getByRole('menuitem', { name: 'First action' });
    const second = screen.getByRole('menuitem', { name: 'Second action' });
    expect(document.activeElement).toBe(first);
    expect(first.tabIndex).toBe(0);
    expect(second.tabIndex).toBe(-1);

    fireEvent.keyDown(first, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(second);
    expect(first.tabIndex).toBe(-1);
    expect(second.tabIndex).toBe(0);
    fireEvent.keyDown(second, { key: 'Home' });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: 'End' });
    expect(document.activeElement).toBe(second);

    fireEvent.keyDown(second, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('does not steal focus back to a persistent menu on outside scroll', () => {
    render(
      <>
        <textarea aria-label="Composer" />
        <ToolbarDropdown label="Text style" icon={<span />} closeOnSelect={false}>
          <MenuItem label="Normal text">
            <button type="button">Normal text</button>
          </MenuItem>
        </ToolbarDropdown>
      </>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Text style' }));
    const editor = screen.getByRole('textbox', { name: 'Composer' });
    editor.focus();
    fireEvent.scroll(document);

    expect(screen.getByRole('menu', { name: 'Text style' })).toBeTruthy();
    expect(document.activeElement).toBe(editor);
  });

  it('preserves the roving menu position on outside scroll', () => {
    render(
      <ToolbarDropdown label="AI" icon={<span />}>
        <MenuItem label="First">
          <button type="button">First action</button>
        </MenuItem>
        <MenuItem label="Second">
          <button type="button">Second action</button>
        </MenuItem>
      </ToolbarDropdown>
    );

    fireEvent.click(screen.getByRole('button', { name: 'AI' }));
    const first = screen.getByRole('menuitem', { name: 'First action' });
    const second = screen.getByRole('menuitem', { name: 'Second action' });
    fireEvent.keyDown(first, { key: 'ArrowDown' });
    fireEvent.scroll(document);

    expect(document.activeElement).toBe(second);
    expect(first.tabIndex).toBe(-1);
    expect(second.tabIndex).toBe(0);
  });

  it('exposes AI Image and AI Video as named menu items', () => {
    const onChange = vi.fn();

    render(
      <ToolbarDropdown label="AI" icon={<span />}>
        <MenuItem nested label="AI Image">
          <AiImage value="" onChange={onChange} />
        </MenuItem>
        <MenuItem nested label="AI Video">
          <AiVideo value="" onChange={onChange} />
        </MenuItem>
      </ToolbarDropdown>
    );

    fireEvent.click(screen.getByRole('button', { name: 'AI' }));

    expect(screen.getByRole('menuitem', { name: /ai image/i })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: /ai video/i })).toBeTruthy();
  });

  it('keeps disabled AI Image and AI Video out of the roving set', () => {
    const onChange = vi.fn();

    render(
      <ToolbarDropdown label="AI" icon={<span />}>
        <MenuItem nested label="AI Image">
          <AiImage value="" onChange={onChange} disabled />
        </MenuItem>
        <MenuItem nested label="AI Video">
          <AiVideo value="" onChange={onChange} disabled />
        </MenuItem>
      </ToolbarDropdown>
    );

    fireEvent.click(screen.getByRole('button', { name: 'AI' }));

    expect(
      (screen.getByRole('button', { name: /ai image/i }) as HTMLButtonElement)
        .disabled
    ).toBe(true);
    expect(screen.queryByRole('menuitem', { name: /ai image/i })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: /ai video/i })).toBeNull();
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
