import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const { mockSwr, mockFetch, mockToast, mockDeleteDialog, mockUser } = vi.hoisted(() => ({
  mockSwr: vi.fn(),
  mockFetch: vi.fn(),
  mockToast: vi.fn(),
  mockDeleteDialog: vi.fn(),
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
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockToast }),
}));
vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: mockDeleteDialog,
}));

import { OrganizationSelector } from './organization.selector';

const organizations = [
  { id: 'org-1', name: 'Alpha Studio' },
  { id: 'org-2', name: 'Beta Studio' },
];

const originalLocation = window.location;
const stubLocation = () => {
  const location = { href: '', assign: vi.fn(), reload: vi.fn() };
  Object.defineProperty(window, 'location', {
    value: location,
    writable: true,
    configurable: true,
  });
  return location;
};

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
      'Leave organization',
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
    expect(document.activeElement).toBe(items[2]);
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(menu, { key: 'End' });
    expect(document.activeElement).toBe(items[2]);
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
      'Leave organization',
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

describe('OrganizationSelector leave action', () => {
  beforeEach(() => {
    stubLocation();
    mockSwr.mockReturnValue({
      isLoading: false,
      data: [{ id: 'org-1', name: 'Current org' }],
    });
    mockDeleteDialog.mockResolvedValue(true);
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ nextOrgId: 'org-2' }),
    });
  });

  afterEach(() => {
    Object.defineProperty(window, 'location', {
      value: originalLocation,
      writable: true,
      configurable: true,
    });
  });

  it('offers Leave organization even when the member belongs to one org', () => {
    render(<OrganizationSelector />);

    fireEvent.click(
      screen.getByRole('button', { name: /select organization/i })
    );

    expect(
      screen.getByRole('menuitem', { name: /leave organization/i })
    ).toBeTruthy();
  });

  it('reveals Leave organization from the keyboard for a single-org member', () => {
    render(<OrganizationSelector />);

    const trigger = screen.getByRole('button', {
      name: /select organization/i,
    });
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });

    expect(document.activeElement).toBe(
      screen.getByRole('menuitem', { name: /leave organization/i })
    );
  });

  it('posts to the leave endpoint and lands on the next organization', async () => {
    const location = stubLocation();
    render(<OrganizationSelector />);
    fireEvent.click(
      screen.getByRole('button', { name: /select organization/i })
    );

    fireEvent.click(
      screen.getByRole('menuitem', { name: /leave organization/i })
    );

    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith('/settings/team/leave', {
        method: 'POST',
      })
    );
    expect(mockDeleteDialog).toHaveBeenCalled();
    await waitFor(() => expect(location.href).toBe('/dashboard'));
  });

  it('lands on no-workspace when there is no remaining organization', async () => {
    const location = stubLocation();
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ nextOrgId: null }),
    });
    render(<OrganizationSelector />);
    fireEvent.click(
      screen.getByRole('button', { name: /select organization/i })
    );

    fireEvent.click(
      screen.getByRole('menuitem', { name: /leave organization/i })
    );

    await waitFor(() => expect(location.href).toBe('/no-workspace'));
  });

  it('does nothing when the confirmation is dismissed', async () => {
    mockDeleteDialog.mockResolvedValue(false);
    render(<OrganizationSelector />);
    fireEvent.click(
      screen.getByRole('button', { name: /select organization/i })
    );

    fireEvent.click(
      screen.getByRole('menuitem', { name: /leave organization/i })
    );

    await waitFor(() => expect(mockDeleteDialog).toHaveBeenCalled());
    expect(mockFetch).not.toHaveBeenCalledWith('/settings/team/leave', {
      method: 'POST',
    });
  });

  it('shows the server message when the last owner is refused', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      json: async () => ({ message: 'Cannot leave as the last owner' }),
    });
    render(<OrganizationSelector />);
    fireEvent.click(
      screen.getByRole('button', { name: /select organization/i })
    );

    fireEvent.click(
      screen.getByRole('menuitem', { name: /leave organization/i })
    );

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        'Cannot leave as the last owner',
        'warning'
      )
    );
  });

  it('hides the Select organization heading for a single-org member', () => {
    mockSwr.mockReturnValue({
      isLoading: false,
      data: [{ id: 'org-1', name: 'Current org' }],
    });
    render(<OrganizationSelector asOpenSelect />);

    expect(screen.queryByText('Select organization')).toBeNull();
    expect(
      screen.getByRole('button', { name: /leave organization/i })
    ).toBeTruthy();
  });

  it('shows the Select organization heading when there is another org', () => {
    mockSwr.mockReturnValue({
      isLoading: false,
      data: [
        { id: 'org-1', name: 'Current org' },
        { id: 'org-2', name: 'Other org' },
      ],
    });
    render(<OrganizationSelector asOpenSelect />);

    expect(screen.getByText('Select organization')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: /leave organization/i })
    ).toBeTruthy();
  });
});
