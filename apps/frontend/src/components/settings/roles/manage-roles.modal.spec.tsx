import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ManageRolesModal } from './manage-roles.modal';

const role = {
  id: 'role-1',
  key: 'custom',
  name: "Rick's Café",
  description: '',
  isSystem: false,
  permissions: [{ permission: { id: 'perm-1', resource: 'posts', action: 'read' } }],
};

vi.mock('./hooks/use-roles', () => ({
  useRoles: () => ({ data: [role], isLoading: false, error: undefined, mutate: vi.fn() }),
  usePermissionsCatalog: () => ({ data: [] }),
}));

vi.mock('@postmill-ai/frontend/components/settings/roles/role-editor', () => ({
  RoleEditor: ({ initialName }: { initialName?: string }) => (
    <div data-testid="role-editor">{initialName}</div>
  ),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => vi.fn() }));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));
vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({ deleteDialog: vi.fn() }));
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
  it('does not HTML-escape the role name when cloning', () => {
    render(<ManageRolesModal />);

    fireEvent.click(screen.getByRole('button', { name: 'Clone' }));

    expect(screen.getByTestId('role-editor').textContent).toBe("Rick's Café (Copy)");
  });
});
