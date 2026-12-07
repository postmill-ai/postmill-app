import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const mockFetch = vi.fn();
const mockRefetch = vi.fn();
let brands: any[] = [];
let permissions: Record<string, boolean> = {};

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => mockFetch }));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({ useToaster: () => ({ show: vi.fn() }) }));
vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({ deleteDialog: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: true,
    hasPermission: (resource: string, action: string) => permissions[`${resource}:${action}`] === true,
  }),
}));
vi.mock('@postmill-ai/frontend/components/settings/brand/use-brands', () => ({
  useBrands: () => ({ data: brands, isLoading: false, mutate: mockRefetch }),
}));

import { BrandList } from './brand-list';

beforeEach(() => {
  vi.clearAllMocks();
  brands = [];
  permissions = { 'brands:create': true, 'brands:update': true, 'brands:delete': true };
  mockFetch.mockResolvedValue({ ok: true });
});

describe('BrandList RBAC', () => {
  it('hides creation from a viewer', () => {
    permissions = {};
    render(<BrandList />);
    expect(screen.queryByRole('button', { name: 'Create Brand' })).toBeNull();
  });

  it('uses brands:create rather than brands:update for the create action', async () => {
    permissions = { 'brands:create': true };
    render(<BrandList />);

    fireEvent.click(screen.getByRole('button', { name: 'Create Brand' }));
    fireEvent.change(screen.getByPlaceholderText('Brand name...'), { target: { value: 'Acme' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/brands', expect.objectContaining({ method: 'POST' })));
  });

  it('hides update and delete controls independently from create', () => {
    permissions = { 'brands:create': true };
    brands = [{ id: 'b1', name: 'Acme', isDefault: false, enabled: true }];
    render(<BrandList />);

    expect(screen.queryByRole('button', { name: 'Set as Default' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Create Brand' })).toBeTruthy();
  });
});
