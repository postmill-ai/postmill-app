import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  openModal: vi.fn(),
  closeAll: vi.fn(),
  mutate: vi.fn(),
  toast: vi.fn(),
  hasPermission: vi.fn(),
  copy: vi.fn(),
  teamData: vi.fn(),
  deleteDialog: vi.fn(),
}));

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
  useFetch: () => mocks.fetch,
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ id: 'owner-id' }),
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: mocks.openModal, closeAll: mocks.closeAll }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mocks.toast }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (
    _key: string,
    fallback: string,
    params?: Record<string, string | number>
  ) =>
    fallback.replace(/\{\{(\w+)\}\}/g, (match, key) =>
      params?.[key] !== undefined ? String(params[key]) : match
    ),
}));
vi.mock('@postmill-ai/frontend/components/settings/roles/hooks/use-roles', () => ({
  useRoles: () => ({ data: roles }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ hasPermission: mocks.hasPermission, isOwner: true }),
}));
vi.mock('copy-to-clipboard', () => ({ default: mocks.copy }));
vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: (...args: unknown[]) => mocks.deleteDialog(...args),
}));
vi.mock('swr', () => ({
  default: () => ({ data: mocks.teamData(), mutate: mocks.mutate, isLoading: false, error: undefined }),
}));

import { TeamsComponent } from './teams.component';

const makeMembers = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    roleId: null,
    user: {
      id: `user-${index}`,
      email: `member-${index}@example.com`,
      profile: { name: `Member ${index}` },
    },
  }));

beforeEach(() => {
  mocks.fetch.mockReset();
  mocks.openModal.mockReset();
  mocks.closeAll.mockReset();
  mocks.mutate.mockReset();
  mocks.toast.mockReset();
  mocks.hasPermission.mockReset();
  mocks.hasPermission.mockReturnValue(true);
  mocks.copy.mockReset();
  mocks.teamData.mockReset();
  mocks.teamData.mockReturnValue([]);
  mocks.deleteDialog.mockReset();
  mocks.deleteDialog.mockResolvedValue(true);
});

afterEach(cleanup);

describe('TeamsComponent', () => {

  it('uses a native POST fallback for the new team member password form', () => {
    render(<TeamsComponent />);
    fireEvent.click(screen.getByRole('button', { name: 'Create User' }));

    expect(mocks.openModal).toHaveBeenCalledTimes(1);
    const modal = mocks.openModal.mock.calls[0][0] as { children: React.ReactNode };
    const { container } = render(modal.children);
    expect(container.querySelector('form')?.getAttribute('method')).toBe('post');
  });

  it('hides Manage roles when settings update is allowed without members manage', () => {
    mocks.hasPermission.mockImplementation(
      (resource: string, action: string) =>
        (resource === 'settings' && action === 'update') ||
        (resource === 'members' && action === 'read')
    );

    render(<TeamsComponent />);

    expect(screen.queryByRole('button', { name: 'Manage roles' })).toBeNull();
  });

  it('hides both invite entry points without members:manage', () => {
    mocks.hasPermission.mockReturnValue(false);
    render(<TeamsComponent />);

    expect(screen.queryByRole('button', { name: 'Invite Member' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Invite your first member' })).toBeNull();
  });

  it('keeps the invite modal open and shows the backend error on failure', async () => {
    mocks.fetch.mockResolvedValue({
      ok: false,
      json: async () => ({ message: 'Forbidden' }),
    });
    render(<TeamsComponent />);
    fireEvent.click(screen.getByRole('button', { name: 'Invite Member' }));
    const modal = mocks.openModal.mock.calls[0][0] as { children: React.ReactNode };
    render(modal.children);
    fireEvent.change(screen.getByPlaceholderText('Enter email'), {
      target: { value: 'member@example.com' },
    });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Send invitation via email?' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send Invitation Link' }));

    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith('Forbidden', 'warning')
    );
    expect(mocks.toast).not.toHaveBeenCalledWith('Link copied to clipboard', 'success');
    expect(mocks.copy).not.toHaveBeenCalled();
    expect(mocks.closeAll).not.toHaveBeenCalled();
    expect(mocks.mutate).not.toHaveBeenCalled();
  });

  it('preserves the successful email invitation flow', async () => {
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ url: 'https://example.com/invite' }),
    });
    render(<TeamsComponent />);
    fireEvent.click(screen.getByRole('button', { name: 'Invite Member' }));
    const modal = mocks.openModal.mock.calls[0][0] as { children: React.ReactNode };
    render(modal.children);
    fireEvent.change(screen.getByPlaceholderText('Enter email'), {
      target: { value: 'member@example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send Invitation Link' }));

    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith('Invitation link sent', 'success')
    );
    expect(mocks.closeAll).toHaveBeenCalled();
    expect(mocks.mutate).toHaveBeenCalled();
  });

  it('uses the filtered member count for pagination', () => {
    mocks.teamData.mockReturnValue(makeMembers(30));
    render(<TeamsComponent />);

    fireEvent.change(screen.getByPlaceholderText('Search by name or email...'), {
      target: { value: 'member-0@example.com' },
    });

    expect(screen.getByText('member-0@example.com')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Next' })).toBeNull();
  });

  it('clamps a later page when the member count shrinks', () => {
    mocks.teamData.mockReturnValue(makeMembers(30));
    const { rerender } = render(<TeamsComponent />);
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText('26–30 of 30')).toBeTruthy();

    mocks.teamData.mockReturnValue(makeMembers(1));
    rerender(<TeamsComponent />);

    expect(screen.getByText('member-0@example.com')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Next' })).toBeNull();
  });
});

describe('TeamsComponent — refused member mutations', () => {
  const ok = () => ({ ok: true, status: 200, json: async () => ({}) });
  const refused = (message: string, status = 403) => ({
    ok: false,
    status,
    json: async () => ({ message }),
  });

  beforeEach(() => {
    mocks.teamData.mockReturnValue(members);
  });

  it('keeps the member and surfaces the refusal when a removal is refused', async () => {
    mocks.fetch.mockResolvedValue(refused('Cannot remove the last owner'));
    render(<TeamsComponent />);

    fireEvent.click(screen.getAllByText('Remove')[0]);

    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith('Cannot remove the last owner', 'warning')
    );
    expect(mocks.mutate).not.toHaveBeenCalled();
  });

  it('reconciles the stale row when a removal is refused with 404', async () => {
    mocks.fetch.mockResolvedValue(refused('User is not part of this organization', 404));
    mocks.mutate.mockResolvedValue([]);
    render(<TeamsComponent />);

    fireEvent.click(screen.getAllByText('Remove')[0]);

    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith(
        'User is not part of this organization',
        'warning'
      )
    );
    expect(mocks.mutate).toHaveBeenCalledTimes(1);
  });

  it('does not replace the shared rate-limit notice on a throttled removal', async () => {
    mocks.fetch.mockResolvedValue(refused('ThrottlerException: Too Many Requests', 429));
    render(<TeamsComponent />);

    fireEvent.click(screen.getAllByText('Remove')[0]);

    await waitFor(() => expect(mocks.fetch).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.toast).not.toHaveBeenCalled();
    expect(mocks.mutate).not.toHaveBeenCalled();
  });

  it('refreshes the list and stays quiet when a removal succeeds', async () => {
    mocks.fetch.mockResolvedValue(ok());
    render(<TeamsComponent />);

    fireEvent.click(screen.getAllByText('Remove')[0]);

    await waitFor(() => expect(mocks.mutate).toHaveBeenCalledTimes(1));
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('surfaces the refusal and re-reads the unchanged role when a role change is refused', async () => {
    mocks.fetch.mockResolvedValue(refused('You cannot grant that role'));
    render(<TeamsComponent />);

    fireEvent.change(screen.getByLabelText('Role — Ada'), {
      target: { value: 'role-admin' },
    });

    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith('You cannot grant that role', 'warning')
    );
    expect(mocks.mutate).toHaveBeenCalledTimes(1);
  });

  it('does not replace the shared rate-limit notice on a throttled role change', async () => {
    mocks.fetch.mockResolvedValue(refused('ThrottlerException: Too Many Requests', 429));
    render(<TeamsComponent />);

    fireEvent.change(screen.getByLabelText('Role — Ada'), {
      target: { value: 'role-admin' },
    });

    await waitFor(() => expect(mocks.mutate).toHaveBeenCalledTimes(1));
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('keeps only the refused members selected after a partial bulk removal', async () => {
    mocks.fetch.mockImplementation(async (url: string) =>
      url.endsWith('/u1') ? ok() : refused('Grace is still the owner')
    );
    render(<TeamsComponent />);

    const checkboxes = screen.getAllByLabelText('Select row') as HTMLInputElement[];
    fireEvent.click(checkboxes[0]);
    fireEvent.click(checkboxes[1]);
    fireEvent.click(screen.getByText('Remove Selected'));

    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith('Grace is still the owner', 'warning')
    );
    expect(mocks.mutate).toHaveBeenCalledTimes(1);
    const after = screen.getAllByLabelText('Select row') as HTMLInputElement[];
    expect(after[0].checked).toBe(false);
    expect(after[1].checked).toBe(true);
    expect(screen.getByText('1 selected')).toBeTruthy();
  });

  it('drops a 404 bulk id that is absent from the refreshed rows', async () => {
    mocks.fetch.mockImplementation(async (url: string) =>
      url.endsWith('/u1')
        ? refused('User is not part of this organization', 404)
        : refused('Grace is still the owner')
    );
    // u1 was removed elsewhere; only u2 remains on the server.
    mocks.mutate.mockResolvedValue([members[1]]);
    render(<TeamsComponent />);

    const checkboxes = screen.getAllByLabelText('Select row') as HTMLInputElement[];
    fireEvent.click(checkboxes[0]);
    fireEvent.click(checkboxes[1]);
    fireEvent.click(screen.getByText('Remove Selected'));

    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith(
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
    mocks.fetch.mockResolvedValue(refused('Grace is still the owner'));
    mocks.mutate.mockRejectedValue(new Error('network'));
    render(<TeamsComponent />);

    const checkboxes = screen.getAllByLabelText('Select row') as HTMLInputElement[];
    fireEvent.click(checkboxes[0]);
    fireEvent.click(checkboxes[1]);
    fireEvent.click(screen.getByText('Remove Selected'));

    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith('Grace is still the owner', 'warning')
    );
    expect(mocks.mutate).toHaveBeenCalledTimes(1);
  });

  it('does not replace the shared rate-limit notice on a throttled bulk removal', async () => {
    mocks.fetch.mockResolvedValue(refused('ThrottlerException: Too Many Requests', 429));
    mocks.mutate.mockResolvedValue(members);
    render(<TeamsComponent />);

    const checkboxes = screen.getAllByLabelText('Select row') as HTMLInputElement[];
    fireEvent.click(checkboxes[0]);
    fireEvent.click(checkboxes[1]);
    fireEvent.click(screen.getByText('Remove Selected'));

    await waitFor(() => expect(mocks.mutate).toHaveBeenCalledTimes(1));
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('clears the selection without a toast when every bulk removal succeeds', async () => {
    mocks.fetch.mockResolvedValue(ok());
    render(<TeamsComponent />);

    const checkboxes = screen.getAllByLabelText('Select row') as HTMLInputElement[];
    fireEvent.click(checkboxes[0]);
    fireEvent.click(checkboxes[1]);
    fireEvent.click(screen.getByText('Remove Selected'));

    await waitFor(() => expect(mocks.mutate).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('Remove Selected')).toBeNull();
    expect(mocks.toast).not.toHaveBeenCalled();
  });
});
