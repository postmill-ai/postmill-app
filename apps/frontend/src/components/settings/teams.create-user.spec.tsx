import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
  useRoles: () => ({ data: [] as never[] }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ hasPermission: mocks.hasPermission, isOwner: true }),
}));
vi.mock('copy-to-clipboard', () => ({ default: mocks.copy }));
vi.mock('swr', () => ({
  default: () => ({ data: mocks.teamData(), mutate: mocks.mutate, isLoading: false, error: undefined as undefined }),
}));

import { TeamsComponent } from './teams.component';

const openCreateUserForm = () => {
  render(<TeamsComponent />);
  fireEvent.click(screen.getByRole('button', { name: 'Create User' }));
  const modal = mocks.openModal.mock.calls[0][0] as { children: React.ReactNode };
  const view = render(modal.children);
  return {
    view,
    submit: () =>
      fireEvent.click(within(view.container).getByRole('button', { name: 'Create User' })),
  };
};

describe('TeamsComponent — create user form', () => {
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
  });

  afterEach(cleanup);

  it('does not replace the shared rate-limit notice when create user is throttled', async () => {
    mocks.fetch.mockResolvedValue({
      ok: false,
      status: 429,
      json: async () => ({ message: 'ThrottlerException: Too Many Requests' }),
    });
    const { view, submit } = openCreateUserForm();
    fireEvent.change(view.getByPlaceholderText('Enter email'), {
      target: { value: 'new@example.com' },
    });
    fireEvent.change(view.getByPlaceholderText('Enter password'), {
      target: { value: 'password123' },
    });

    submit();

    await waitFor(() => expect(mocks.fetch).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.toast).not.toHaveBeenCalled();
    expect(mocks.closeAll).not.toHaveBeenCalled();
    expect(mocks.mutate).not.toHaveBeenCalled();
  });

  it('surfaces the server reason and keeps the form open when create user is refused', async () => {
    mocks.fetch.mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({ message: 'Only owners can create users' }),
    });
    const { view, submit } = openCreateUserForm();
    fireEvent.change(view.getByPlaceholderText('Enter email'), {
      target: { value: 'new@example.com' },
    });
    fireEvent.change(view.getByPlaceholderText('Enter password'), {
      target: { value: 'password123' },
    });

    submit();

    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith('Only owners can create users', 'warning')
    );
    expect(mocks.closeAll).not.toHaveBeenCalled();
    expect(mocks.mutate).not.toHaveBeenCalled();
  });
});
