import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { TemplateStoreTab } from './template-store.tab';

const mocks = vi.hoisted(() => ({
  status: { data: null as any, error: null as any, isLoading: false, mutate: vi.fn() },
  pairing: { start: vi.fn(), cancel: vi.fn(), waiting: false, error: '', result: null as any, clearResult: vi.fn() },
  fetch: vi.fn(),
  translate: vi.fn((_key: string, fallback: string, params?: Record<string, unknown>) =>
    Object.entries(params || {}).reduce((text, [key, value]) => text.replace(`{{${key}}}`, String(value)), fallback)),
  canManage: true,
}));

vi.mock('./use-template-store-status', () => ({ useTemplateStoreStatus: () => mocks.status }));
vi.mock('./use-template-store-pairing', () => ({ useTemplateStorePairing: () => mocks.pairing }));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: true,
    hasPermission: () => mocks.canManage,
  }),
}));
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useDecisionModal: () => ({ open: vi.fn(async () => true) }),
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({ useFetch: () => mocks.fetch }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => mocks.translate,
}));

const baseStatus = {
  storeOrigin: 'https://templates.postmill.ai',
  organization: { id: 'org-1', name: 'Acme Studio' },
  configuration: {
    trustedRedirect: true,
    expectedStoreCallback: 'https://templates.postmill.ai/auth/callback/postmill',
    installDiscoveryUrl: 'https://app.example.com/.well-known/postmill-identity',
    reachabilityRequired: false,
  },
  pairing: null as null,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.status.data = baseStatus;
  mocks.status.error = null;
  mocks.status.isLoading = false;
  mocks.pairing.error = '';
  mocks.pairing.result = null;
  mocks.pairing.waiting = false;
  mocks.canManage = true;
});

describe('TemplateStoreTab', () => {
  it('starts pairing from the disconnected screen without requesting money scopes', () => {
    render(<TemplateStoreTab />);
    expect(screen.getByText('No buying, wallet, or spending permission is requested.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Connect Postmill Templates' }));
    expect(mocks.pairing.start).toHaveBeenCalledWith('/settings/templates');
  });

  it('shows a connected organization account and selling/connections links', () => {
    mocks.status.data = {
      ...baseStatus,
      pairing: {
        accountId: 'store-org-1', accountName: 'Acme Store', scopes: ['profile:read', 'templates:publish'],
        needsRepair: false, connectedAt: '2026-01-01',
      },
    };
    render(<TemplateStoreTab />);
    expect(screen.getByText(/Selling as Acme Store/)).toBeTruthy();
    expect(mocks.translate).toHaveBeenCalledWith('template_store_connected_status', 'Connected');
    expect(screen.getByText('Connected').classList.contains('text-(--positive)')).toBe(true);
    expect(screen.getByText('Connected').classList.contains('text-positive')).toBe(false);
    expect(screen.getByText('Connected').classList.contains('bg-(--positive)/10')).toBe(true);
    expect(screen.getByText('Connected').classList.contains('bg-positive/10')).toBe(false);
    expect(screen.getByRole('link', { name: 'Selling dashboard' }).getAttribute('href')).toBe('https://templates.postmill.ai/selling');
    expect(screen.getByRole('link', { name: 'Store connections' }).getAttribute('href')).toBe('https://templates.postmill.ai/user/me/connections');
  });

  it('offers sign-out and retry rather than a nonexistent organization switcher', () => {
    mocks.pairing.result = {
      paired: false,
      reason: 'organization_mismatch',
      returnTo: '/settings/templates',
      storeOrigin: 'https://templates.postmill.ai',
    };
    render(<TemplateStoreTab />);
    expect(screen.getByText('The store is signed in for another workspace')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open store sign-out' }).getAttribute('href')).toBe('https://templates.postmill.ai/auth/logout');
    expect(screen.queryByText(/switch organization/i)).toBeNull();
  });

  it('names the exact trusted redirect needed to repair configuration', () => {
    mocks.status.data = {
      ...baseStatus,
      configuration: { ...baseStatus.configuration, trustedRedirect: false },
    };
    render(<TemplateStoreTab />);
    expect(screen.getByText(/FEDERATION_TRUSTED_REDIRECT_URIS/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Connect Postmill Templates' }).hasAttribute('disabled')).toBe(true);
  });

  it('cancels a closed pairing popup without leaving Connect loading', () => {
    mocks.pairing.waiting = true;
    render(<TemplateStoreTab />);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mocks.pairing.cancel).toHaveBeenCalled();
  });

  it('shows a failed disconnect instead of silently closing the modal', async () => {
    mocks.fetch.mockResolvedValue({ ok: false });
    mocks.status.data = {
      ...baseStatus,
      pairing: { accountId: 'store-org-1', accountName: 'Acme Store', scopes: [], needsRepair: false },
    };
    render(<TemplateStoreTab />);
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    expect((await screen.findByRole('alert')).textContent).toContain('The store could not be disconnected');
  });

  it('explains admin-only connection management without restricting media creators from an existing pairing', () => {
    mocks.canManage = false;
    render(<TemplateStoreTab />);
    expect(screen.getByText('Ask an organization admin to manage this connection.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Connect Postmill Templates' })).toBeNull();
  });
});
