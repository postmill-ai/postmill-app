import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  openModal: vi.fn(),
  closeAll: vi.fn(),
  mutate: vi.fn(),
  toast: vi.fn(),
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
  useRoles: () => ({ data: [] }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ hasPermission: () => true, isOwner: true }),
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

describe('TeamsComponent', () => {
  beforeEach(() => {
    mocks.fetch.mockReset();
    mocks.openModal.mockReset();
    mocks.closeAll.mockReset();
    mocks.mutate.mockReset();
    mocks.toast.mockReset();
    mocks.teamData.mockReset();
    mocks.teamData.mockReturnValue([]);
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
