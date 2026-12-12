import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  openModal: vi.fn(),
  closeAll: vi.fn(),
  mutate: vi.fn(),
  toast: vi.fn(),
  deleteDialog: vi.fn(),
  hasPermission: vi.fn(),
  isOwner: true,
  currentUserId: 'owner-id',
  members: [] as Array<{
    roleId: string | null;
    user: {
      email: string;
      id: string;
      activated?: boolean;
      profile?: { name?: string | null; pictureId?: string | null } | null;
    };
  }>,
  roles: [] as Array<{ id: string; key: string; name: string }>,
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ id: mocks.currentUserId }),
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: mocks.openModal, closeAll: mocks.closeAll }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mocks.toast }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string, params?: Record<string, unknown>) => {
    if (key === undefined) return fallback;
    return fallback.replace(/\{\{(\w+)\}\}/g, (_match, name) =>
      params && params[name] !== undefined ? String(params[name]) : `{{${name}}}`
    );
  },
}));
vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: mocks.deleteDialog,
}));
vi.mock('@postmill-ai/frontend/components/settings/roles/hooks/use-roles', () => ({
  useRoles: () => ({ data: mocks.roles }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ hasPermission: mocks.hasPermission, isOwner: mocks.isOwner }),
}));
vi.mock('swr', () => ({
  default: () => ({
    data: mocks.members,
    mutate: mocks.mutate,
    isLoading: false,
    error: undefined,
  }),
}));

import { TeamsComponent } from './teams.component';

const response = (body: unknown, ok = true, status = ok ? 200 : 400) =>
  ({
    ok,
    status,
    json: vi.fn(async () => body),
  }) as unknown as Response;

const member = (id: string, email: string, roleId = 'role-member') => ({
  roleId,
  user: {
    id,
    email,
    activated: true,
    profile: { name: email.split('@')[0], pictureId: null },
  },
});

describe('TeamsComponent', () => {
  beforeEach(() => {
    mocks.fetch.mockReset();
    mocks.openModal.mockReset();
    mocks.closeAll.mockReset();
    mocks.mutate.mockReset();
    mocks.toast.mockReset();
    mocks.deleteDialog.mockReset();
    mocks.deleteDialog.mockResolvedValue(true);
    mocks.hasPermission.mockReset();
    mocks.hasPermission.mockReturnValue(true);
    mocks.isOwner = true;
    mocks.currentUserId = 'owner-id';
    mocks.members = [];
    mocks.roles = [];
  });

  afterEach(cleanup);

  it('uses a native POST fallback for the new team member password form', () => {
    render(<TeamsComponent />);
    fireEvent.click(screen.getByRole('button', { name: 'Create User' }));

    expect(mocks.openModal).toHaveBeenCalledTimes(1);
    const modal = mocks.openModal.mock.calls[0][0] as { children: React.ReactNode };
    const { container } = render(modal.children);
    expect(container.querySelector('form')?.getAttribute('method')).toBe('post');
  });

  it('surfaces a failed member removal instead of silently refreshing', async () => {
    mocks.members = [member('user-1', 'alice@example.com')];
    mocks.fetch.mockResolvedValue(
      response({ message: 'You do not have permission to delete this user' }, false, 403)
    );

    render(<TeamsComponent />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));

    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith(
        'You do not have permission to delete this user',
        'warning'
      )
    );
    expect(mocks.fetch).toHaveBeenCalledWith('/settings/team/user-1', { method: 'DELETE' });
    expect(mocks.mutate).toHaveBeenCalled();
  });

  it('surfaces a network failure when removing a member', async () => {
    mocks.members = [member('user-1', 'alice@example.com')];
    mocks.fetch.mockRejectedValue(new Error('Failed to fetch'));

    render(<TeamsComponent />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));

    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith('Failed to remove team member', 'warning')
    );
    expect(mocks.mutate).toHaveBeenCalled();
  });

  it('surfaces a failed role change with the permission error', async () => {
    mocks.members = [member('user-1', 'alice@example.com')];
    mocks.roles = [
      { id: 'role-member', key: 'member', name: 'Member' },
      { id: 'role-admin', key: 'admin', name: 'Admin' },
    ];
    mocks.fetch.mockResolvedValue(
      response({ message: 'You do not have permission to change this user role' }, false, 403)
    );

    render(<TeamsComponent />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Role — alice' }), {
      target: { value: 'role-admin' },
    });

    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith(
        'You do not have permission to change this user role',
        'warning'
      )
    );
    expect(mocks.fetch).toHaveBeenCalledWith('/settings/roles/team/user-1/role', {
      method: 'PUT',
      body: JSON.stringify({ roleId: 'role-admin' }),
    });
    expect(mocks.mutate).toHaveBeenCalled();
  });

  it('keeps failed members selected after a partial bulk removal', async () => {
    mocks.members = [
      member('user-1', 'alice@example.com'),
      member('user-2', 'bob@example.com'),
    ];
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url === '/settings/team/user-2') {
        return response({ message: 'Forbidden resource' }, false, 403);
      }
      return response({ ok: true });
    });

    render(<TeamsComponent />);
    const rowCheckboxes = screen.getAllByLabelText('Select row');
    fireEvent.click(rowCheckboxes[0]);
    fireEvent.click(rowCheckboxes[1]);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Selected' }));

    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith(
        '1 of 2 selected members could not be removed',
        'warning'
      )
    );

    expect(screen.getByText('1 selected')).toBeTruthy();
    const remainingCheckboxes = screen.getAllByLabelText('Select row') as HTMLInputElement[];
    expect(remainingCheckboxes[0].checked).toBe(false);
    expect(remainingCheckboxes[1].checked).toBe(true);
    expect(mocks.mutate).toHaveBeenCalled();
  });

  it('removes selected members one at a time', async () => {
    mocks.members = [
      member('user-1', 'alice@example.com'),
      member('user-2', 'bob@example.com'),
    ];
    let resolveFirst!: (value: Response) => void;
    const firstResponse = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    mocks.fetch.mockImplementation(async (url: string) => {
      if (url === '/settings/team/user-1') return firstResponse;
      return response({ ok: true });
    });

    render(<TeamsComponent />);
    const rowCheckboxes = screen.getAllByLabelText('Select row');
    fireEvent.click(rowCheckboxes[0]);
    fireEvent.click(rowCheckboxes[1]);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Selected' }));

    await waitFor(() =>
      expect(mocks.fetch).toHaveBeenCalledWith('/settings/team/user-1', { method: 'DELETE' })
    );
    expect(mocks.fetch).not.toHaveBeenCalledWith('/settings/team/user-2', { method: 'DELETE' });
    expect(mocks.mutate).not.toHaveBeenCalled();

    resolveFirst(response({ ok: true }));

    await waitFor(() =>
      expect(mocks.fetch).toHaveBeenCalledWith('/settings/team/user-2', { method: 'DELETE' })
    );
    await waitFor(() => expect(mocks.mutate).toHaveBeenCalled());
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('does not offer row selection without members:manage', () => {
    mocks.members = [member('user-1', 'alice@example.com')];
    mocks.hasPermission.mockReturnValue(false);

    render(<TeamsComponent />);

    expect(screen.queryByLabelText('Select row')).toBeNull();
    expect(screen.queryByLabelText('Select all rows')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove Selected' })).toBeNull();
  });

  it('only offers selection for rows the actor can manage', async () => {
    mocks.isOwner = false;
    mocks.currentUserId = 'owner-id';
    mocks.roles = [
      { id: 'role-owner', key: 'owner', name: 'Owner' },
      { id: 'role-member', key: 'member', name: 'Member' },
    ];
    mocks.members = [
      // The actor's own row, a second owner the actor cannot manage, and a
      // regular member.
      member('owner-id', 'me@example.com', 'role-member'),
      member('owner-2', 'other-owner@example.com', 'role-owner'),
      member('user-1', 'alice@example.com', 'role-member'),
    ];
    mocks.fetch.mockResolvedValue(response({ ok: true }));

    render(<TeamsComponent />);

    expect(screen.getAllByLabelText('Select row')).toHaveLength(1);

    // Select all skips the self and owner rows, so only the member is selected.
    fireEvent.click(screen.getByLabelText('Select all rows'));
    expect(screen.getByText('1 selected')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Remove Selected' }));

    await waitFor(() =>
      expect(mocks.fetch).toHaveBeenCalledWith('/settings/team/user-1', { method: 'DELETE' })
    );
    expect(mocks.fetch).not.toHaveBeenCalledWith('/settings/team/owner-id', { method: 'DELETE' });
    expect(mocks.fetch).not.toHaveBeenCalledWith('/settings/team/owner-2', { method: 'DELETE' });
  });
});
