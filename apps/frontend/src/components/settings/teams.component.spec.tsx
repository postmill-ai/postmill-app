import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mockFetch = vi.fn();
const mockToast = vi.fn();
const mockMutate = vi.fn();
const mockDeleteDialog = vi.fn();
const mockOpenModal = vi.fn();
const mockCloseAll = vi.fn();
const mockHasPermission = vi.fn();
const mockCopy = vi.hoisted(() => vi.fn());

const members = [
  {
    roleId: 'role-member',
    user: { id: 'u1', email: 'ada@example.com', activated: true, profile: { name: 'Ada' } },
  },
  {
    roleId: 'role-member',
    user: { id: 'u2', email: 'grace@example.com', activated: true, profile: { name: 'Grace' } },
  },
];

const roles = [
  { id: 'role-owner', key: 'owner', name: 'Owner' },
  { id: 'role-admin', key: 'admin', name: 'Admin' },
  { id: 'role-member', key: 'member', name: 'Member' },
];

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ id: 'me' }),
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: mockOpenModal, closeAll: mockCloseAll }),
}));
vi.mock('@postmill-ai/frontend/components/settings/roles/hooks/use-roles', () => ({
  useRoles: () => ({ data: roles }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ hasPermission: mockHasPermission, isOwner: true }),
}));
vi.mock('copy-to-clipboard', () => ({ default: mockCopy }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string, params?: Record<string, unknown>) =>
    String(fallback).replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
      String(params?.[name] ?? '')
    ),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockToast }),
}));
vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: (...args: unknown[]) => mockDeleteDialog(...args),
}));
vi.mock('swr', () => ({
  default: () => ({ data: members, mutate: mockMutate, isLoading: false, error: null }),
}));

import { TeamsComponent } from './teams.component';

const ok = () => ({ ok: true, status: 200, json: async () => ({}) });
const refused = (message: string, status = 403) => ({
  ok: false,
  status,
  json: async () => ({ message }),
});

beforeEach(() => {
  mockFetch.mockReset();
  mockToast.mockReset();
  mockMutate.mockReset();
  mockDeleteDialog.mockReset();
  mockOpenModal.mockReset();
  mockCloseAll.mockReset();
  mockHasPermission.mockReset();
  mockHasPermission.mockReturnValue(true);
  mockCopy.mockReset();
  mockDeleteDialog.mockResolvedValue(true);
});

afterEach(cleanup);

describe('TeamsComponent', () => {
  it('uses a native POST fallback for the new team member password form', () => {
    render(<TeamsComponent />);
    fireEvent.click(screen.getByRole('button', { name: 'Create User' }));

    expect(mockOpenModal).toHaveBeenCalledTimes(1);
    const modal = mockOpenModal.mock.calls[0][0] as { children: React.ReactNode };
    const { container } = render(modal.children);
    expect(container.querySelector('form')?.getAttribute('method')).toBe('post');
  });

  it('hides Manage roles when settings update is allowed without members manage', () => {
    mockHasPermission.mockImplementation(
      (resource: string, action: string) =>
        (resource === 'settings' && action === 'update') ||
        (resource === 'members' && action === 'read')
    );

    render(<TeamsComponent />);

    expect(screen.queryByRole('button', { name: 'Manage roles' })).toBeNull();
  });

  it('hides both invite entry points without members:manage', () => {
    mockHasPermission.mockReturnValue(false);
    render(<TeamsComponent />);

    expect(screen.queryByRole('button', { name: 'Invite Member' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Invite your first member' })).toBeNull();
  });

  it('keeps the invite modal open and shows the backend error on failure', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      json: async () => ({ message: 'Forbidden' }),
    });
    render(<TeamsComponent />);
    fireEvent.click(screen.getByRole('button', { name: 'Invite Member' }));
    const modal = mockOpenModal.mock.calls[0][0] as { children: React.ReactNode };
    render(modal.children);
    fireEvent.change(screen.getByPlaceholderText('Enter email'), {
      target: { value: 'member@example.com' },
    });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Send invitation via email?' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send Invitation Link' }));

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith('Forbidden', 'warning')
    );
    expect(mockToast).not.toHaveBeenCalledWith('Link copied to clipboard', 'success');
    expect(mockCopy).not.toHaveBeenCalled();
    expect(mockCloseAll).not.toHaveBeenCalled();
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it('preserves the successful email invitation flow', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ url: 'https://example.com/invite' }),
    });
    render(<TeamsComponent />);
    fireEvent.click(screen.getByRole('button', { name: 'Invite Member' }));
    const modal = mockOpenModal.mock.calls[0][0] as { children: React.ReactNode };
    render(modal.children);
    fireEvent.change(screen.getByPlaceholderText('Enter email'), {
      target: { value: 'member@example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send Invitation Link' }));

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith('Invitation link sent', 'success')
    );
    expect(mockCloseAll).toHaveBeenCalled();
    expect(mockMutate).toHaveBeenCalled();
  });
});

describe('TeamsComponent — refused member mutations', () => {
  it('keeps the member and surfaces the refusal when a removal is refused', async () => {
    mockFetch.mockResolvedValue(refused('Cannot remove the last owner'));
    render(<TeamsComponent />);

    fireEvent.click(screen.getAllByText('Remove')[0]);

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith('Cannot remove the last owner', 'warning')
    );
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it('reconciles the stale row when a removal is refused with 404', async () => {
    mockFetch.mockResolvedValue(refused('User is not part of this organization', 404));
    mockMutate.mockResolvedValue([]);
    render(<TeamsComponent />);

    fireEvent.click(screen.getAllByText('Remove')[0]);

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        'User is not part of this organization',
        'warning'
      )
    );
    expect(mockMutate).toHaveBeenCalledTimes(1);
  });

  it('does not replace the shared rate-limit notice on a throttled removal', async () => {
    mockFetch.mockResolvedValue(refused('ThrottlerException: Too Many Requests', 429));
    render(<TeamsComponent />);

    fireEvent.click(screen.getAllByText('Remove')[0]);

    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockToast).not.toHaveBeenCalled();
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it('refreshes the list and stays quiet when a removal succeeds', async () => {
    mockFetch.mockResolvedValue(ok());
    render(<TeamsComponent />);

    fireEvent.click(screen.getAllByText('Remove')[0]);

    await waitFor(() => expect(mockMutate).toHaveBeenCalledTimes(1));
    expect(mockToast).not.toHaveBeenCalled();
  });

  it('surfaces the refusal and re-reads the unchanged role when a role change is refused', async () => {
    mockFetch.mockResolvedValue(refused('You cannot grant that role'));
    render(<TeamsComponent />);

    fireEvent.change(screen.getByLabelText('Role — Ada'), {
      target: { value: 'role-admin' },
    });

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith('You cannot grant that role', 'warning')
    );
    expect(mockMutate).toHaveBeenCalledTimes(1);
  });

  it('does not replace the shared rate-limit notice on a throttled role change', async () => {
    mockFetch.mockResolvedValue(refused('ThrottlerException: Too Many Requests', 429));
    render(<TeamsComponent />);

    fireEvent.change(screen.getByLabelText('Role — Ada'), {
      target: { value: 'role-admin' },
    });

    await waitFor(() => expect(mockMutate).toHaveBeenCalledTimes(1));
    expect(mockToast).not.toHaveBeenCalled();
  });

  it('keeps only the refused members selected after a partial bulk removal', async () => {
    mockFetch.mockImplementation(async (url: string) =>
      url.endsWith('/u1') ? ok() : refused('Grace is still the owner')
    );
    render(<TeamsComponent />);

    const checkboxes = screen.getAllByLabelText('Select row') as HTMLInputElement[];
    fireEvent.click(checkboxes[0]);
    fireEvent.click(checkboxes[1]);
    fireEvent.click(screen.getByText('Remove Selected'));

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith('Grace is still the owner', 'warning')
    );
    expect(mockMutate).toHaveBeenCalledTimes(1);
    const after = screen.getAllByLabelText('Select row') as HTMLInputElement[];
    expect(after[0].checked).toBe(false);
    expect(after[1].checked).toBe(true);
    expect(screen.getByText('1 selected')).toBeTruthy();
  });

  it('drops a 404 bulk id that is absent from the refreshed rows', async () => {
    mockFetch.mockImplementation(async (url: string) =>
      url.endsWith('/u1')
        ? refused('User is not part of this organization', 404)
        : refused('Grace is still the owner')
    );
    // u1 was removed elsewhere; only u2 remains on the server.
    mockMutate.mockResolvedValue([members[1]]);
    render(<TeamsComponent />);

    const checkboxes = screen.getAllByLabelText('Select row') as HTMLInputElement[];
    fireEvent.click(checkboxes[0]);
    fireEvent.click(checkboxes[1]);
    fireEvent.click(screen.getByText('Remove Selected'));

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        'User is not part of this organization',
        'warning'
      )
    );
    const after = screen.getAllByLabelText('Select row') as HTMLInputElement[];
    expect(after[0].checked).toBe(false);
    expect(after[1].checked).toBe(true);
    expect(screen.getByText('1 selected')).toBeTruthy();
  });

  it('still reports a refused bulk removal when revalidation fails', async () => {
    mockFetch.mockResolvedValue(refused('Grace is still the owner'));
    mockMutate.mockRejectedValue(new Error('network'));
    render(<TeamsComponent />);

    const checkboxes = screen.getAllByLabelText('Select row') as HTMLInputElement[];
    fireEvent.click(checkboxes[0]);
    fireEvent.click(checkboxes[1]);
    fireEvent.click(screen.getByText('Remove Selected'));

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith('Grace is still the owner', 'warning')
    );
    expect(mockMutate).toHaveBeenCalledTimes(1);
  });

  it('does not replace the shared rate-limit notice on a throttled bulk removal', async () => {
    mockFetch.mockResolvedValue(refused('ThrottlerException: Too Many Requests', 429));
    mockMutate.mockResolvedValue(members);
    render(<TeamsComponent />);

    const checkboxes = screen.getAllByLabelText('Select row') as HTMLInputElement[];
    fireEvent.click(checkboxes[0]);
    fireEvent.click(checkboxes[1]);
    fireEvent.click(screen.getByText('Remove Selected'));

    await waitFor(() => expect(mockMutate).toHaveBeenCalledTimes(1));
    expect(mockToast).not.toHaveBeenCalled();
  });

  it('clears the selection without a toast when every bulk removal succeeds', async () => {
    mockFetch.mockResolvedValue(ok());
    render(<TeamsComponent />);

    const checkboxes = screen.getAllByLabelText('Select row') as HTMLInputElement[];
    fireEvent.click(checkboxes[0]);
    fireEvent.click(checkboxes[1]);
    fireEvent.click(screen.getByText('Remove Selected'));

    await waitFor(() => expect(mockMutate).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('Remove Selected')).toBeNull();
    expect(mockToast).not.toHaveBeenCalled();
  });
});
