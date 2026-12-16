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
}));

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
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/settings/roles/hooks/use-roles', () => ({
  useRoles: () => ({ data: [] }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ hasPermission: mocks.hasPermission, isOwner: true }),
}));
vi.mock('copy-to-clipboard', () => ({ default: mocks.copy }));
vi.mock('swr', () => ({
  default: () => ({ data: [], mutate: mocks.mutate, isLoading: false, error: undefined }),
}));

import { TeamsComponent } from './teams.component';

describe('TeamsComponent', () => {
  beforeEach(() => {
    mocks.fetch.mockReset();
    mocks.openModal.mockReset();
    mocks.closeAll.mockReset();
    mocks.mutate.mockReset();
    mocks.toast.mockReset();
    mocks.hasPermission.mockReset();
    mocks.hasPermission.mockReturnValue(true);
    mocks.copy.mockReset();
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
});
