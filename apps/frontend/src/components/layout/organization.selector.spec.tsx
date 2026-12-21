import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';

const { mockSwr, mockFetch, mockUser } = vi.hoisted(() => ({
  mockSwr: vi.fn(),
  mockFetch: vi.fn(),
  mockUser: { current: {} as Record<string, unknown> },
}));

vi.mock('swr', () => ({ default: mockSwr }));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => mockUser.current,
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? _key,
}));

import { OrganizationSelector } from './organization.selector';

const organizations = [
  { id: 'org-1', name: 'Alpha Studio' },
  { id: 'org-2', name: 'Beta Studio' },
];

afterEach(cleanup);

beforeEach(() => {
  vi.clearAllMocks();
  mockUser.current = { tier: { current: 'PRO' } };
  mockSwr.mockReturnValue({ isLoading: false, data: organizations });
});

describe('OrganizationSelector', () => {
  it('exposes an accessible trigger and lists every organization in a menu', () => {
    render(<OrganizationSelector />);

    const trigger = screen.getByRole('button', { name: 'Select organization' });
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.click(trigger);

    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const menu = screen.getByRole('menu');
    const items = within(menu).getAllByRole('menuitem');
    expect(items.map((item) => item.textContent)).toEqual([
      'Alpha Studio',
      'Beta Studio',
    ]);
    expect(items[0].classList.contains('cursor-pointer')).toBe(true);
  });

  it('renders the trigger when the user payload has no tier', () => {
    mockUser.current = {};
    render(<OrganizationSelector />);

    expect(
      screen.getByRole('button', { name: 'Select organization' })
    ).toBeTruthy();
  });

  it('references the menu only while it is mounted', () => {
    render(<OrganizationSelector />);

    const trigger = screen.getByRole('button', { name: 'Select organization' });
    expect(trigger.getAttribute('aria-controls')).toBeNull();

    fireEvent.click(trigger);
    const controls = trigger.getAttribute('aria-controls');
    expect(controls).toBeTruthy();
    expect(document.getElementById(controls!)).not.toBeNull();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(trigger.getAttribute('aria-controls')).toBeNull();
  });

  it('drops aria-controls when an outside click or selection closes the menu', () => {
    mockFetch.mockReturnValue(new Promise(() => {}));
    render(<OrganizationSelector />);

    const trigger = screen.getByRole('button', { name: 'Select organization' });
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-controls')).toBeTruthy();

    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger.getAttribute('aria-controls')).toBeNull();

    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-controls')).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Alpha Studio' }));
    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger.getAttribute('aria-controls')).toBeNull();
  });

  it('opens with the keyboard and supports roving navigation, Escape and focus restoration', () => {
    render(<OrganizationSelector />);

    const trigger = screen.getByRole('button', { name: 'Select organization' });
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });

    const menu = screen.getByRole('menu');
    const items = within(menu).getAllByRole('menuitem');
    expect(document.activeElement).toBe(items[0]);

    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(menu, { key: 'End' });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(menu, { key: 'Home' });
    expect(document.activeElement).toBe(items[0]);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('switches organization when a choice is activated', () => {
    // Never resolve: the component reloads the page after the request, which
    // jsdom does not implement. Asserting the request is what matters here.
    mockFetch.mockReturnValue(new Promise(() => {}));
    render(<OrganizationSelector />);

    fireEvent.click(screen.getByRole('button', { name: 'Select organization' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Beta Studio' }));

    expect(mockFetch).toHaveBeenCalledWith('/user/change-org', {
      method: 'POST',
      body: JSON.stringify({ id: 'org-2' }),
    });
  });

  it('still opens on pointer hover and closes when the pointer leaves', () => {
    const { container } = render(<OrganizationSelector />);
    const wrapper = container.firstElementChild as HTMLElement;
    const trigger = screen.getByRole('button', { name: 'Select organization' });

    fireEvent.mouseEnter(wrapper);
    const menu = screen.getByRole('menu');
    expect(trigger.getAttribute('aria-controls')).toBe(menu.id);

    fireEvent.mouseLeave(wrapper);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger.getAttribute('aria-controls')).toBeNull();
  });

  it('renders the always-visible mobile/billing list as keyboard-focusable buttons', () => {
    const { container } = render(<OrganizationSelector asOpenSelect />);

    const wrapper = container.firstElementChild as HTMLElement;
    expect(wrapper.classList.contains('text-[12px]')).toBe(true);

    const group = screen.getByRole('group', { name: 'Select organization' });
    expect(screen.queryByRole('menu')).toBeNull();

    const choices = within(group).getAllByRole('button');
    expect(choices.map((choice) => choice.textContent)).toEqual([
      'Alpha Studio',
      'Beta Studio',
    ]);
    // Native buttons are sequential-focus stops; no negative tabIndex.
    expect(choices[0].getAttribute('tabindex')).toBeNull();

    choices[1].focus();
    expect(document.activeElement).toBe(choices[1]);

    mockFetch.mockReturnValue(new Promise(() => {}));
    fireEvent.click(choices[0]);
    expect(mockFetch).toHaveBeenCalledWith('/user/change-org', {
      method: 'POST',
      body: JSON.stringify({ id: 'org-1' }),
    });
  });
});

describe('OrganizationSelector for a single-org member', () => {
  beforeEach(() => {
    mockSwr.mockReturnValue({
      isLoading: false,
      data: [{ id: 'org-1', name: 'Current org' }],
    });
  });

  it('renders nothing in the header, so there is no menu to open', () => {
    const { container } = render(<OrganizationSelector />);

    expect(container.innerHTML).toBe('');
    expect(screen.queryByRole('button', { name: 'Select organization' })).toBeNull();
  });

  it('renders nothing in the always-visible mobile/billing list', () => {
    const { container } = render(<OrganizationSelector asOpenSelect />);

    expect(container.innerHTML).toBe('');
    expect(screen.queryByText('Select organization')).toBeNull();
  });
});
