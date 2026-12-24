import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import type { Brand } from '@postmill-ai/frontend/components/settings/brand/use-brands';

const fetchMock = vi.fn();
const mutateMock = vi.fn();
const toasterShow = vi.fn();
let translationKeys: string[] = [];
let brands: Brand[] = [];
let brandError: (Error & { messageKey?: string; status?: number }) | undefined;
let brandKitLimit = 1;
let brandLoading = false;
let beforeContinue: (() => Promise<boolean>) | null = null;
let selectLogo: ((item: { fileId: string }) => void) | undefined;

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => fetchMock }));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({ useToaster: () => ({ show: toasterShow }) }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string, params?: Record<string, any>) => {
    translationKeys.push(key);
    return Object.entries(params || {}).reduce((text, [key, value]) => text.replace(`{{${key}}}`, String(value)), fallback);
  },
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ isResolved: true, hasPermission: () => true }),
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ tier: { brand_kits: brandKitLimit } }),
}));
vi.mock('@postmill-ai/frontend/components/settings/brand/use-brands', () => ({
  useBrands: () => ({ data: brands, error: brandError, isLoading: brandLoading, mutate: mutateMock }),
}));
vi.mock('@postmill-ai/frontend/components/media-tools/use-media-picker', () => ({
  useMediaPicker: (options: { onSelect: (item: { fileId: string }) => void }) => {
    selectLogo = options.onSelect;
    return { open: vi.fn(), element: null as null };
  },
}));
vi.mock('swr', () => ({ default: () => ({ data: { results: [] as never[] } }) }));
vi.mock('@postmill-ai/react/form/button', () => ({
  Button: ({ children, ...props }: any) => <button type="button" {...props}>{children}</button>,
}));
vi.mock('@postmill-ai/react/form/input', () => ({
  Input: ({ label, name, disableForm: _disableForm, ...props }: any) => <label>{label}<input id={name} aria-label={label} {...props} /></label>,
}));

import { StepBrand, type SetupBrandHandle } from './step-brand';

const existing: Brand = {
  id: 'brand-1',
  name: 'Existing brand',
  enabled: true,
  isDefault: true,
  createdAt: '2026-01-01',
  palette: ['#111111'],
  colorRoles: [{ index: 0, hex: '#111111', role: 'primary' }],
  logoFileIds: ['legacy-logo', 'main-logo'],
  logoRoles: [{ fileId: 'main-logo', role: 'main' }],
};

const response = (body: unknown, ok = true) => ({ ok, json: vi.fn().mockResolvedValue(body) });
const renderStep = () => {
  const ref = React.createRef<SetupBrandHandle>();
  beforeContinue = () => ref.current!.continue();
  return render(<StepBrand ref={ref} />);
};

describe('StepBrand', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    translationKeys = [];
    brands = [];
    brandError = undefined;
    brandKitLimit = 1;
    brandLoading = false;
    beforeContinue = null;
    selectLogo = undefined;
    fetchMock.mockImplementation((url: string, options?: { method?: string }) => {
      if (options?.method === 'POST') return Promise.resolve(response({ id: 'new-brand' }));
      if (options?.method === 'PUT') return Promise.resolve(response({ id: 'brand-1' }));
      return Promise.resolve(response({ results: [] }));
    });
  });

  it('creates a role-aware brand on Continue', async () => {
    renderStep();
    fireEvent.change(screen.getByLabelText('Brand name'), { target: { value: 'Northstar' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add color' }));
    act(() => selectLogo!({ fileId: 'selected-logo' }));

    await act(async () => expect(await beforeContinue!()).toBe(true));
    const createCall = fetchMock.mock.calls.find(([, options]) => options?.method === 'POST');
    expect(createCall[0]).toBe('/brands');
    expect(JSON.parse(createCall[1].body)).toEqual({
      name: 'Northstar',
      palette: ['#2b5cd3'],
      logoFileIds: [{ fileId: 'selected-logo', role: 'main' }],
    });
    expect(mutateMock).toHaveBeenCalled();
  });

  it('updates the existing default brand without dropping visual roles', async () => {
    brands = [existing];
    renderStep();
    fireEvent.change(screen.getByLabelText('Brand name'), { target: { value: 'Renamed brand' } });

    await act(async () => expect(await beforeContinue!()).toBe(true));
    const updateCall = fetchMock.mock.calls.find(([, options]) => options?.method === 'PUT');
    expect(updateCall[0]).toBe('/brands/brand-1');
    expect(JSON.parse(updateCall[1].body)).toEqual({
      name: 'Renamed brand',
      palette: [{ hex: '#111111', role: 'primary' }],
      logoFileIds: ['legacy-logo', { fileId: 'main-logo', role: 'main' }],
    });
  });

  it('makes no request for an untouched step', async () => {
    renderStep();
    await act(async () => expect(await beforeContinue!()).toBe(true));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['a non-JSON body', () => Promise.reject(new Error('not json'))],
    ['an empty body', () => Promise.resolve({})],
    ['a message that is not a string', () => Promise.resolve({ message: 42 })],
  ])('uses the save fallback when an update returns %s', async (_label, body) => {
    brands = [existing];
    renderStep();
    fireEvent.change(screen.getByLabelText('Brand name'), { target: { value: 'Renamed brand' } });
    fetchMock.mockResolvedValueOnce({ ok: false, json: vi.fn(body) });

    await act(async () => expect(await beforeContinue!()).toBe(false));
    expect(toasterShow).toHaveBeenCalledWith('Failed to save', 'warning');
    expect(translationKeys).toContain('save_failed');
    expect(translationKeys).not.toContain('brand_create_failed');
  });

  it('keeps the brand-specific create fallback when a new brand request fails without a message', async () => {
    renderStep();
    fireEvent.change(screen.getByLabelText('Brand name'), { target: { value: 'New brand' } });
    fetchMock.mockResolvedValueOnce({ ok: false, json: vi.fn().mockRejectedValue(new Error('not json')) });

    await act(async () => expect(await beforeContinue!()).toBe(false));
    expect(toasterShow).toHaveBeenCalledWith('Failed to create brand', 'warning');
    expect(translationKeys).toContain('brand_create_failed');
    expect(translationKeys).not.toContain('create_failed');
  });

  it('blocks Continue when validation or saving fails', async () => {
    renderStep();
    fireEvent.change(screen.getByLabelText('Brand name'), { target: { value: 'A brand' } });
    fireEvent.change(screen.getByLabelText('Brand name'), { target: { value: '' } });
    await act(async () => expect(await beforeContinue!()).toBe(false));
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Brand name'), { target: { value: 'A brand' } });
    fetchMock.mockResolvedValueOnce(response({ message: 'Could not save' }, false));
    await act(async () => expect(await beforeContinue!()).toBe(false));
    expect(toasterShow).toHaveBeenCalledWith('Could not save', 'warning');
  });

  it('holds the form and Continue while an existing brand is loading', async () => {
    brandLoading = true;
    renderStep();
    expect(screen.getByRole('status').textContent).toBe('Loading your brand...');
    expect(screen.queryByLabelText('Brand name')).toBeNull();
    await act(async () => expect(await beforeContinue!()).toBe(false));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows a retryable failure instead of a blank create form when the brand list fails', async () => {
    brandError = Object.assign(new Error('Failed to load brands'), {
      messageKey: 'failed_to_load_brands',
      status: 500,
    });
    renderStep();
    expect(screen.getByRole('alert').textContent).toContain('Failed to load brands');
    expect(screen.queryByLabelText('Brand name')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(mutateMock).toHaveBeenCalledTimes(1);
    await act(async () => expect(await beforeContinue!()).toBe(false));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps an existing brand editable but blocks Continue after a refresh fails', async () => {
    brands = [existing];
    brandError = Object.assign(new Error('Failed to load brands'), {
      messageKey: 'failed_to_load_brands',
      status: 500,
    });
    renderStep();
    expect(screen.getByLabelText('Brand name')).toBeDefined();
    expect(screen.getByText('Some brand details could not be refreshed.')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(mutateMock).toHaveBeenCalledTimes(1);
    await act(async () => expect(await beforeContinue!()).toBe(false));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('offers a skippable explanation when Brand Kits are unavailable', async () => {
    brandKitLimit = 0;
    renderStep();
    expect(screen.getByText('Brand Kits are not available here')).toBeDefined();
    expect(screen.queryByLabelText('Brand name')).toBeNull();
    await act(async () => expect(await beforeContinue!()).toBe(true));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
