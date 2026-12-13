import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  openModal: vi.fn(),
  show: vi.fn(),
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
    (_key: string, fallback: string) =>
      fallback,
}));

import { AiContentTools } from './ai.content.tools';

const renderOptions = (tab?: string) => {
  render(<AiContentTools />);
  fireEvent.click(
    screen.getByRole('button', { name: 'AI content tools' })
  );
  const { children } = mocks.openModal.mock.calls[0][0];
  render(<>{children(vi.fn())}</>);

  if (tab) {
    fireEvent.click(screen.getAllByRole('tab', { name: tab })[0]);
  }
};

const expectVisibleSelection = (name: string) => {
  const option = screen.getByRole('button', { name, exact: true });
  expect(option.className).toContain('bg-btnPrimary');
  expect(option.className).toContain('border-btnPrimary');
  expect(option.className).toContain('text-white');
  expect(option.className).not.toContain('bg-transparent');
  expect(option.className).not.toContain('bg-newColColor');
};

const expectUnselected = (name: string) => {
  const option = screen.getByRole('button', { name, exact: true });
  expect(option.className).toContain('bg-newColColor');
  expect(option.className).toContain('border-newBgLineColor');
  expect(option.className).not.toContain('bg-btnPrimary');
  expect(option.className).not.toContain('border-btnPrimary');
};

beforeEach(() => {
  mocks.fetch.mockReset();
  mocks.openModal.mockReset();
  mocks.show.mockReset();
});

afterEach(cleanup);

describe('AiContentTools option selection', () => {
  it('shows the selected Repurpose platform and clears it on deselect', () => {
    renderOptions();

    expectUnselected('LinkedIn');
    fireEvent.click(screen.getByRole('button', { name: 'LinkedIn' }));

    expectVisibleSelection('LinkedIn');
    expectUnselected('X');

    fireEvent.click(screen.getByRole('button', { name: 'LinkedIn' }));

    expectUnselected('LinkedIn');
  });

  it('shows the selected Translate locale and clears it on deselect', () => {
    renderOptions('Translate');

    expectUnselected('Spanish');
    fireEvent.click(screen.getByRole('button', { name: 'Spanish' }));

    expectVisibleSelection('Spanish');
    expectUnselected('French');

    fireEvent.click(screen.getByRole('button', { name: 'Spanish' }));

    expectUnselected('Spanish');
  });

  it('shows the default and newly selected variant counts', () => {
    renderOptions('A/B Variants');

    expectVisibleSelection('3');
    expectUnselected('5');
    fireEvent.click(screen.getByRole('button', { name: '5', exact: true }));
    expectVisibleSelection('5');
    expectUnselected('3');
  });
});
