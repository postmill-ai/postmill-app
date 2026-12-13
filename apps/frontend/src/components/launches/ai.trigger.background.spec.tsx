import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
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

const expectThemedTrigger = (name: string) => {
  const trigger = screen.getByRole('button', { name, exact: true });
  expect(trigger.className).toContain('bg-newColColor');
  expect(trigger.className).not.toContain('bg-transparent');
};

afterEach(cleanup);

describe('AI toolbar trigger backgrounds', () => {
  it('keeps the Content Tools trigger on a themed surface', () => {
    render(<AiContentTools value="" />);

    expectThemedTrigger('AI content tools');
  });

  it('keeps the AI Search trigger on a themed surface', () => {
    render(<AiSearch />);

    expectThemedTrigger('AI Search');
  });
});
