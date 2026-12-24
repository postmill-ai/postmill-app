import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ManageRolesModal } from './manage-roles.modal';

const { fetchMock, toasterShow, deleteDialogMock, mutateRolesMock } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  toasterShow: vi.fn(),
  deleteDialogMock: vi.fn(),
  mutateRolesMock: vi.fn(),
}));

const role = {
  id: 'role-1',
  key: 'custom',
  name: "Rick's Café",
  description: '',
  isSystem: false,
  permissions: [{ permission: { id: 'perm-1', resource: 'posts', action: 'read' } }],
};

vi.mock('./hooks/use-roles', () => ({
  useRoles: () => ({ data: [role], isLoading: false, error: undefined as undefined, mutate: mutateRolesMock }),
  usePermissionsCatalog: () => ({ data: [] as never[] }),
}));

vi.mock('@postmill-ai/frontend/components/settings/roles/role-editor', () => ({
  RoleEditor: ({ initialName }: { initialName?: string }) => (
    <div data-testid="role-editor">{initialName}</div>
  ),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => fetchMock }));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: toasterShow }),
}));
vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({ deleteDialog: deleteDialogMock }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, any>) => {
    const escapeValue = params?.interpolation?.escapeValue !== false;
    return Object.entries(params || {})
      .filter(([name]) => name !== 'interpolation')
      .reduce(
        (text, [name, value]) =>
          text.replaceAll(
            `{{${name}}}`,
            escapeValue
              ? String(value).replaceAll('&', '&amp;').replaceAll("'", '&#39;').replaceAll('/', '&#x2F;')
              : String(value)
          ),
        fallback
      );
  },
}));

describe('ManageRolesModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('does not HTML-escape the role name when cloning', () => {
    render(<ManageRolesModal />);

    fireEvent.click(screen.getByRole('button', { name: 'Clone' }));

    expect(screen.getByTestId('role-editor').textContent).toBe("Rick's Café (Copy)");
  });

  it('tells the admin deletion requires no assigned members and shows the 409 message', async () => {
    deleteDialogMock.mockResolvedValue(true);
    fetchMock.mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({
        statusCode: 409,
        message: 'Cannot delete a role that is assigned to 2 members. Reassign them to another role first.',
        error: 'Conflict',
      }),
    });

    render(<ManageRolesModal />);

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    await waitFor(() => {
      expect(deleteDialogMock).toHaveBeenCalledWith(
        'Are you sure you want to delete this role? You can only delete a role that has no members assigned to it.'
      );
      expect(fetchMock).toHaveBeenCalledWith('/settings/roles/role-1', { method: 'DELETE' });
      expect(toasterShow).toHaveBeenCalledWith(
        'Cannot delete a role that is assigned to 2 members. Reassign them to another role first.',
        'warning'
      );
    });
    expect(mutateRolesMock).not.toHaveBeenCalled();
  });

  it('shows the fallback error when the refusal body is not JSON', async () => {
    deleteDialogMock.mockResolvedValue(true);
    fetchMock.mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => {
        throw new Error('not json');
      },
    });

    render(<ManageRolesModal />);

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    await waitFor(() => {
      expect(toasterShow).toHaveBeenCalledWith('Failed to delete role', 'warning');
    });
    expect(mutateRolesMock).not.toHaveBeenCalled();
  });

  it('deletes the role and refreshes the list when the request succeeds', async () => {
    deleteDialogMock.mockResolvedValue(true);
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ success: true }) });

    render(<ManageRolesModal />);

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    await waitFor(() => {
      expect(toasterShow).toHaveBeenCalledWith('Role deleted', 'success');
      expect(mutateRolesMock).toHaveBeenCalled();
    });
  });
});
