import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

let allowed = true;
const { openModal } = vi.hoisted(() => ({ openModal: vi.fn() }));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => vi.fn() }));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({ useToaster: () => ({ show: vi.fn() }) }));
vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({ deleteDialog: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ isResolved: true, hasPermission: () => allowed }),
}));
vi.mock('@postmill-ai/frontend/components/settings/brand/use-brands', () => ({
  useBrands: () => ({ data: [] as never[], isLoading: false, mutate: vi.fn() }),
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal }),
}));

import { BrandList } from './brand-list';

beforeEach(() => {
  allowed = true;
  openModal.mockClear();
});

describe('BrandList empty state', () => {
  it('opens the create modal from the empty state', () => {
    render(<BrandList />);
    expect(screen.getByText('No brands yet')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Create your first brand' }));
    expect(openModal).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'new-brand', title: 'New brand' }),
    );
  });

  it('hides the create action from a viewer', () => {
    allowed = false;
    render(<BrandList />);
    expect(screen.queryByRole('button', { name: 'Create your first brand' })).toBeNull();
  });
});
