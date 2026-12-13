import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  toast: vi.fn(),
  deleteDialog: vi.fn(),
  orgs: [] as Array<{ id: string; name: string }>,
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));

vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ id: 'user-1', tier: { current: 'PRO' } }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback ?? key,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mocks.toast }),
}));

vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: mocks.deleteDialog,
}));

vi.mock('swr', () => ({
  default: () => ({ isLoading: false, data: mocks.orgs }),
}));

import { OrganizationSelector } from './organization.selector';

const openSwitcher = () =>
  fireEvent.click(
    screen.getByRole('button', { name: /select organization/i })
  );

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

describe('OrganizationSelector leave action', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stubLocation();
    mocks.orgs = [{ id: 'org-1', name: 'Current org' }];
    mocks.deleteDialog.mockResolvedValue(true);
    mocks.fetch.mockResolvedValue({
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

    openSwitcher();

    expect(
      screen.getByRole('menuitem', { name: /leave organization/i })
    ).toBeTruthy();
  });

  it('exposes the desktop switcher as a keyboard-focusable menu button', () => {
    render(<OrganizationSelector />);

    const trigger = screen.getByRole('button', {
      name: /select organization/i,
    });
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.keyDown(trigger, { key: 'ArrowDown' });

    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(
      screen.getByRole('menuitem', { name: /leave organization/i })
    ).toBeTruthy();
  });

  it('posts to the leave endpoint and lands on the next organization', async () => {
    const location = stubLocation();
    render(<OrganizationSelector />);
    openSwitcher();

    fireEvent.click(
      screen.getByRole('menuitem', { name: /leave organization/i })
    );

    await waitFor(() =>
      expect(mocks.fetch).toHaveBeenCalledWith('/settings/team/leave', {
        method: 'POST',
      })
    );
    expect(mocks.deleteDialog).toHaveBeenCalled();
    await waitFor(() => expect(location.href).toBe('/dashboard'));
  });

  it('lands on no-workspace when there is no remaining organization', async () => {
    const location = stubLocation();
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ nextOrgId: null }),
    });
    render(<OrganizationSelector />);
    openSwitcher();

    fireEvent.click(
      screen.getByRole('menuitem', { name: /leave organization/i })
    );

    await waitFor(() => expect(location.href).toBe('/no-workspace'));
  });

  it('does nothing when the confirmation is dismissed', async () => {
    mocks.deleteDialog.mockResolvedValue(false);
    render(<OrganizationSelector />);
    openSwitcher();

    fireEvent.click(
      screen.getByRole('menuitem', { name: /leave organization/i })
    );

    await waitFor(() => expect(mocks.deleteDialog).toHaveBeenCalled());
    expect(mocks.fetch).not.toHaveBeenCalledWith('/settings/team/leave', {
      method: 'POST',
    });
  });

  it('shows the server message when the last owner is refused', async () => {
    mocks.fetch.mockResolvedValue({
      ok: false,
      json: async () => ({ message: 'Cannot leave as the last owner' }),
    });
    render(<OrganizationSelector />);
    openSwitcher();

    fireEvent.click(
      screen.getByRole('menuitem', { name: /leave organization/i })
    );

    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith(
        'Cannot leave as the last owner',
        'warning'
      )
    );
  });

  it('hides the Select organization heading for a single-org member', () => {
    mocks.orgs = [{ id: 'org-1', name: 'Current org' }];
    render(<OrganizationSelector asOpenSelect />);

    expect(screen.queryByText('Select organization')).toBeNull();
    expect(
      screen.getByRole('button', { name: /leave organization/i })
    ).toBeTruthy();
  });

  it('shows the Select organization heading when there is another org', () => {
    mocks.orgs = [
      { id: 'org-1', name: 'Current org' },
      { id: 'org-2', name: 'Other org' },
    ];
    render(<OrganizationSelector asOpenSelect />);

    expect(screen.getByText('Select organization')).toBeTruthy();
  });
});
