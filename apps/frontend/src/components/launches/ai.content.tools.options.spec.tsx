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
  render(<AiContentTools value="Original post" />);
  fireEvent.click(
    screen.getByRole('button', { name: 'AI content tools' })
  );
  const { children } = mocks.openModal.mock.calls[0][0];
  render(<>{children(vi.fn())}</>);

  if (tab) {
    fireEvent.click(screen.getAllByRole('tab', { name: tab })[0]);
  }
};

const expectVisibleSelection = (
  name: string,
  role: 'button' | 'radio' = 'button'
) => {
  const option = screen.getByRole(role, { name, exact: true });
  expect(option.className).toContain('bg-btnPrimary');
  expect(option.className).toContain('border-btnPrimary');
  expect(option.className).not.toContain('bg-transparent');
};

beforeEach(() => {
  mocks.fetch.mockReset();
  mocks.openModal.mockReset();
  mocks.show.mockReset();
});

afterEach(cleanup);

describe('AiContentTools option selection', () => {
  it('shows the selected Repurpose platform', () => {
    renderOptions();

    fireEvent.click(screen.getByRole('button', { name: 'LinkedIn' }));

    expectVisibleSelection('LinkedIn');
  });

  it('shows the selected Translate locale', () => {
    renderOptions('Translate');

    fireEvent.click(screen.getByRole('button', { name: 'Spanish' }));

    expectVisibleSelection('Spanish');
  });

  it('shows the default and newly selected variant counts', () => {
    renderOptions('A/B Variants');

    expectVisibleSelection('3', 'radio');
    fireEvent.click(screen.getByRole('radio', { name: '5', exact: true }));
    expectVisibleSelection('5', 'radio');
  });
});

describe('AiContentTools option accessibility', () => {
  it('announces multi-select platform choices with aria-pressed', () => {
    renderOptions();

    expect(screen.getByRole('group', { name: 'Platforms' })).toBeTruthy();
    const linkedin = screen.getByRole('button', { name: 'LinkedIn' });
    expect(linkedin.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(linkedin);
    expect(linkedin.getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(linkedin);
    expect(linkedin.getAttribute('aria-pressed')).toBe('false');
  });

  it('announces multi-select locale choices with aria-pressed', () => {
    renderOptions('Translate');

    expect(screen.getByRole('group', { name: 'Locales' })).toBeTruthy();
    const spanish = screen.getByRole('button', { name: 'Spanish' });
    expect(spanish.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(spanish);
    expect(spanish.getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(spanish);
    expect(spanish.getAttribute('aria-pressed')).toBe('false');
  });

  it('exposes the single-select variant count as a named radio group', () => {
    renderOptions('A/B Variants');

    expect(
      screen.getByRole('radiogroup', { name: 'Number of Variants' })
    ).toBeTruthy();
    expect(
      screen.getByRole('radio', { name: '3' }).getAttribute('aria-checked')
    ).toBe('true');
    expect(
      screen.getByRole('radio', { name: '5' }).getAttribute('aria-checked')
    ).toBe('false');

    fireEvent.click(screen.getByRole('radio', { name: '5', exact: true }));

    expect(
      screen.getByRole('radio', { name: '5' }).getAttribute('aria-checked')
    ).toBe('true');
    expect(
      screen.getByRole('radio', { name: '3' }).getAttribute('aria-checked')
    ).toBe('false');
    expect(screen.getByRole('radio', { name: '5' }).tabIndex).toBe(0);
    expect(screen.getByRole('radio', { name: '3' }).tabIndex).toBe(-1);
  });

  it('moves the variant selection and focus with the keyboard', () => {
    renderOptions('A/B Variants');

    const three = screen.getByRole('radio', { name: '3' });
    three.focus();
    fireEvent.keyDown(three, { key: 'ArrowRight' });

    const four = screen.getByRole('radio', { name: '4' });
    expect(four.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(four);

    fireEvent.keyDown(four, { key: 'ArrowLeft' });
    expect(
      screen.getByRole('radio', { name: '3' }).getAttribute('aria-checked')
    ).toBe('true');
    expect(document.activeElement).toBe(
      screen.getByRole('radio', { name: '3' })
    );

    fireEvent.keyDown(screen.getByRole('radio', { name: '3' }), {
      key: 'End',
    });
    const five = screen.getByRole('radio', { name: '5' });
    expect(five.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(five);

    fireEvent.keyDown(five, { key: 'Home' });
    expect(
      screen.getByRole('radio', { name: '1' }).getAttribute('aria-checked')
    ).toBe('true');
    expect(document.activeElement).toBe(
      screen.getByRole('radio', { name: '1' })
    );
  });
});
