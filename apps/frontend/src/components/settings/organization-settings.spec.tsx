import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { OrganizationSettings } from './organization-settings';

const fetchMock = vi.fn();
const openModal = vi.fn();
const toastShow = vi.fn();
let permissions: {
  isResolved: boolean;
  role: string;
  isSystem: boolean;
  hasPermission: (resource: string, action: string) => boolean;
};

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => permissions,
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal }),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: toastShow }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/settings/data-export.tab', () => ({
  DataExportTab: () => <div>export view</div>,
}));

const profile = {
  id: 'org-1',
  name: 'Acme',
  addressLine1: '1 Market St',
  addressLine2: null as null,
  city: 'Springfield',
  region: null as null,
  postalCode: null as null,
  country: 'United States',
  phone: null as null,
  primaryContactName: null as null,
  primaryContactEmail: null as null,
};
const response = (body: unknown, ok = true) => ({ ok, json: vi.fn(async () => body) });

const renderPage = () =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <OrganizationSettings />
    </SWRConfig>
  );

const input = (name: string) =>
  document.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;

beforeEach(() => {
  permissions = { isResolved: true, role: 'owner', isSystem: true, hasPermission: () => true };
  fetchMock.mockReset();
  openModal.mockReset();
  toastShow.mockReset();
  fetchMock.mockImplementation(async (url: string, options?: { method?: string; body?: string }) => {
    if (url === '/settings/organization' && options?.method === 'PUT') {
      return response({ ...profile, ...JSON.parse(options.body!) });
    }
    if (url === '/settings/organization') return response(profile);
    throw new Error(`Unexpected fetch ${url}`);
  });
});

afterEach(cleanup);

describe('OrganizationSettings', () => {
  it('loads the profile and saves every field, blank ones included', async () => {
    renderPage();
    await waitFor(() => expect(input('name').value).toBe('Acme'));
    expect(input('city').value).toBe('Springfield');
    expect(input('phone').value).toBe('');

    fireEvent.change(input('phone'), { target: { value: '+1 555 0100' } });
    fireEvent.change(input('city'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(toastShow).toHaveBeenCalledWith('Organization details saved'));
    const [, options] = fetchMock.mock.calls.find(([, o]) => o?.method === 'PUT')!;
    // No id or other unknown field: the API rejects anything outside the DTO.
    expect(JSON.parse(options.body)).toEqual({
      name: 'Acme',
      addressLine1: '1 Market St',
      addressLine2: '',
      city: '',
      region: '',
      postalCode: '',
      country: 'United States',
      phone: '+1 555 0100',
      primaryContactName: '',
      primaryContactEmail: '',
    });
  });

  it('is read-only for a member who cannot update the organization', async () => {
    permissions = {
      isResolved: true,
      role: 'viewer',
      isSystem: true,
      hasPermission: (resource, action) => resource === 'organization' && action === 'read',
    };
    renderPage();
    await waitFor(() => expect(input('name').value).toBe('Acme'));

    // The disabled fieldset disables its inputs without setting their own property.
    expect(input('name').matches(':disabled')).toBe(true);
    expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Export organization' })).toBeNull();
  });

  it('offers Export organization to the owner and opens the export view', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Export organization' }));

    expect(openModal).toHaveBeenCalledTimes(1);
    expect(openModal.mock.calls[0][0]).toMatchObject({ ariaLabel: 'Organization export' });
  });

  it('hides Export organization from an admin', async () => {
    permissions = { isResolved: true, role: 'admin', isSystem: true, hasPermission: () => true };
    renderPage();
    await waitFor(() => expect(input('name').value).toBe('Acme'));

    expect(screen.queryByRole('button', { name: 'Export organization' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeTruthy();
  });
});
