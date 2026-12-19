import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  openModal: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: mocks.openModal }),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_key: string, fallback: string) =>
      fallback,
}));

import { AiContentTools } from './ai.content.tools';
import { AiSearch } from './ai.search';
import {
  MenuItem,
  ToolbarDropdown,
} from '@postmill-ai/frontend/components/composer/toolbar-dropdown';

// jsdom does not apply the app's stylesheets, so a class-string assertion alone
// cannot see the `.tb-menu-item` rule that forced the real trigger transparent.
// Read the actual global stylesheet and match its selectors against the rendered
// menu DOM instead: that observes the same cascade the browser applies.
const globalStyles = readFileSync(
  resolve(__dirname, '../../app/global.scss'),
  'utf8'
).replace(/\/\*[\s\S]*?\*\//g, '');

const menuRowRules = (
  declaration: RegExp
): string[] =>
  [...globalStyles.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, , body]) => declaration.test(body))
    .flatMap(([, selectorText]) => selectorText.split(','))
    .map((selector) => selector.trim())
    .filter((selector) => selector.includes('.tb-menu-item'));

const transparentRowSelectors = menuRowRules(
  /background\s*:\s*transparent\s*!important/
);
const stretchedRowSelectors = menuRowRules(/height\s*:\s*36px\s*!important/);

const matchesAny = (element: Element, selectors: string[]) =>
  selectors.some((selector) => element.matches(selector));

const openAiMenu = () => {
  render(
    <ToolbarDropdown label="AI" icon={<span />}>
      <MenuItem nested label="Content Tools">
        <AiContentTools value="" />
      </MenuItem>
      <MenuItem nested label="AI Search">
        <AiSearch />
      </MenuItem>
    </ToolbarDropdown>
  );
  fireEvent.click(screen.getByRole('button', { name: 'AI' }));
};

const expectThemedMenuItem = (name: string) => {
  openAiMenu();
  const trigger = screen.getByRole('menuitem', { name });
  const row = trigger.closest('.tb-menu-item');

  // The trigger must be the node the nested-menu rule targets (the row's first
  // child wrapped in the positioning div), otherwise this coverage is moot.
  expect(row).not.toBeNull();
  expect(row!.firstElementChild!.firstElementChild).toBe(trigger);

  // The real rule keeps stretching the button into a row...
  expect(matchesAny(trigger, stretchedRowSelectors)).toBe(true);
  // ...but no longer clears the surface it opted to keep.
  expect(matchesAny(trigger, transparentRowSelectors)).toBe(false);

  expect(trigger.classList.contains('tb-menu-surface')).toBe(true);
  expect(trigger.className).toContain('bg-newColColor');
  expect(trigger.className).not.toContain('bg-transparent');
};

afterEach(cleanup);

describe('AI toolbar trigger backgrounds', () => {
  it('keeps the Content Tools trigger on a themed surface', () => {
    expectThemedMenuItem('AI content tools');
  });

  it('keeps the AI Search trigger on a themed surface', () => {
    expectThemedMenuItem('AI Search');
  });

  it('still clears the surface of nested menu rows that do not opt out', () => {
    render(
      <MenuItem nested label="Plain row">
        <div className="relative">
          <button type="button">Plain row</button>
        </div>
      </MenuItem>
    );

    const trigger = screen.getByRole('button', { name: 'Plain row' });

    expect(matchesAny(trigger, transparentRowSelectors)).toBe(true);
  });
});
