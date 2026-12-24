import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mockFetch = vi.fn();
const mockShow = vi.fn();
const mockDeleteDialog = vi.fn();
const mockMutate = vi.fn();
let menuItems: any[];
let permissions: Record<string, boolean> = {};
let permissionsResolved = true;

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: permissionsResolved,
    hasPermission: (resource: string, action: string) =>
      permissions[`${resource}:${action}`] === true,
  }),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockShow }),
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: vi.fn(), closeAll: vi.fn() }),
}));

vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: (...args: any[]) => mockDeleteDialog(...args),
}));

vi.mock('@postmill-ai/frontend/components/ui/kebab-menu', () => ({
  KebabMenu: ({ items }: { items: any[] }) => {
    menuItems = items;
    return (
      <div>
        {items
          .filter((item) => item.label)
          .map((item) => (
            <button key={item.label} type="button" onClick={item.onClick}>
              {item.label}
            </button>
          ))}
      </div>
    );
  },
}));

vi.mock('@postmill-ai/frontend/components/campaigns/index/create-edit-campaign.modal', () => ({
  CreateEditCampaignModal: (): null => null,
}));

vi.mock('@postmill-ai/frontend/components/campaigns/index/copy-campaign.modal', () => ({
  CopyCampaignModal: (): null => null,
}));

import { DashboardHeader } from './dashboard-header';

const campaign: any = {
  id: 'c1',
  name: 'Launch',
  color: null,
  description: null,
  startDate: null,
  endDate: null,
  archived: false,
  tags: [],
  utmEnabled: false,
  createdAt: '2026-01-01T00:00:00Z',
  shareEnabled: false,
  shareToken: null,
};

const renderHeader = (overrides = {}) =>
  render(
    <DashboardHeader
      campaign={{ ...campaign, ...overrides }}
      onMutate={vi.fn()}
      onNewPost={vi.fn()}
    />
  );

const action = (label: string) => menuItems.find((item) => item.label === label).onClick;

beforeEach(() => {
  vi.clearAllMocks();
  menuItems = [];
  permissions = {
    'posts:create': true,
    'posts:update': true,
    'posts:delete': true,
  };
  permissionsResolved = true;
});

describe('campaign DashboardHeader permissions', () => {
  it('keeps only read actions for a viewer', () => {
    permissions = {};
    renderHeader();

    expect(screen.queryByRole('button', { name: 'Share report' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'New post' })).toBeNull();
    for (const label of ['Edit', 'Copy', 'Archive', 'Delete']) {
      expect(screen.queryByRole('button', { name: label })).toBeNull();
    }
    for (const label of ['Inbox', 'Download CSV', 'Download PDF']) {
      expect(screen.getByRole('button', { name: label })).toBeTruthy();
    }
  });

  it('allows create-only actions without exposing update or delete actions', () => {
    permissions = { 'posts:create': true };
    renderHeader();

    expect(screen.getByRole('button', { name: 'New post' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Copy' })).toBeTruthy();
    for (const label of ['Share report', 'Edit', 'Archive', 'Delete']) {
      expect(screen.queryByRole('button', { name: label })).toBeNull();
    }
  });

  it('keeps public-link copying available without update permission', () => {
    permissions = {};
    renderHeader({ shareEnabled: true, shareToken: 'public-token' });

    expect(screen.getByRole('button', { name: 'Share report' })).toBeTruthy();
  });

  it('uses the translated teammate fallback instead of creator email', () => {
    renderHeader({ createdBy: { id: 'u1', name: null, email: 'private@example.com' } });

    expect(screen.getByRole('link', { name: 'Team member' })).toBeTruthy();
    expect(screen.queryByText(/private@example.com/)).toBeNull();
  });

  it('retains controls while permissions are unresolved', () => {
    permissions = {};
    permissionsResolved = false;
    renderHeader();

    expect(screen.getByRole('button', { name: 'Share report' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'New post' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Delete' })).toBeTruthy();
  });

  it('labels the campaign inbox action Inbox and keeps it pointed at /replies', () => {
    renderHeader();

    const inbox = menuItems.find((item) => item.label === 'Inbox');
    expect(inbox.href).toBe('/replies?campaignId=c1');
    expect(menuItems.some((item) => item.label === 'Replies')).toBe(false);
  });
});

describe('DashboardHeader mutation failures', () => {
  beforeEach(() => {
    mockDeleteDialog.mockResolvedValue(true);
    render(
      <DashboardHeader
        campaign={campaign}
        onMutate={mockMutate}
        onNewPost={vi.fn()}
      />
    );
  });

  it('warns instead of reporting success when archive returns an HTTP error', async () => {
    mockFetch.mockResolvedValue({ ok: false });

    await action('Archive')();

    expect(mockShow).toHaveBeenCalledWith('Action failed', 'warning');
    expect(mockShow).not.toHaveBeenCalledWith('Campaign archived', 'success');
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it('warns instead of reporting success when delete rejects', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));

    await action('Delete')();

    expect(mockShow).toHaveBeenCalledWith('Action failed', 'warning');
    expect(mockShow).not.toHaveBeenCalledWith('Campaign deleted', 'success');
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it('retains success behavior for archive and delete', async () => {
    mockFetch.mockResolvedValue({ ok: true });

    await action('Archive')();
    expect(mockShow).toHaveBeenCalledWith('Campaign archived', 'success');
    expect(mockMutate).toHaveBeenCalledOnce();

    await action('Delete')();
    expect(mockShow).toHaveBeenCalledWith('Campaign deleted', 'success');
    expect(mockMutate).toHaveBeenCalledTimes(2);
  });
});

describe('DashboardHeader share control', () => {
  it('ignores a second click while the enable request is in flight', async () => {
    let resolveFetch: (value: unknown) => void = () => undefined;
    mockFetch.mockReturnValue(new Promise((resolve) => { resolveFetch = resolve; }));

    renderHeader();
    const button = screen.getByRole('button', { name: 'Share report' });

    fireEvent.click(button);
    fireEvent.click(button);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(button.getAttribute('aria-busy')).toBe('true'));

    resolveFetch({ ok: true, json: async () => ({ shareToken: 'minted-token' }) });

    await waitFor(() => expect(button.getAttribute('aria-busy')).toBeNull());
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockShow).toHaveBeenCalledWith('Public share link created', 'success');
  });
});

let clickSpy: ReturnType<typeof vi.spyOn>;

describe('DashboardHeader report downloads', () => {
  beforeEach(() => {
    (URL as unknown as { createObjectURL: unknown }).createObjectURL = vi.fn(() => 'blob:report');
    (URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = vi.fn();
    clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  });

  afterEach(() => {
    clickSpy.mockRestore();
    cleanup();
  });

  it('downloads CSV through the authenticated fetch wrapper', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      blob: async () => new Blob(['date,views']),
    });

    renderHeader();
    await action('Download CSV')();

    expect(mockFetch).toHaveBeenCalledWith('/campaigns/c1/report?format=csv');
    expect(URL.createObjectURL).toHaveBeenCalled();
    expect(clickSpy).toHaveBeenCalled();
    expect(mockShow).toHaveBeenCalledWith('Report downloaded', 'success');
  });

  it('downloads PDF through the authenticated fetch wrapper', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      blob: async () => new Blob(['%PDF-1.7']),
    });

    renderHeader();
    await action('Download PDF')();

    expect(mockFetch).toHaveBeenCalledWith('/campaigns/c1/report?format=pdf');
    expect(URL.createObjectURL).toHaveBeenCalled();
    expect(clickSpy).toHaveBeenCalled();
    expect(mockShow).toHaveBeenCalledWith('Report downloaded', 'success');
  });

  it('shows a failure message and downloads nothing when the report request fails', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 404,
      blob: async () => new Blob(['not found']),
    });

    renderHeader();
    await action('Download CSV')();

    expect(mockShow).toHaveBeenCalledWith('Download failed', 'warning');
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(clickSpy).not.toHaveBeenCalled();
    expect(mockShow).not.toHaveBeenCalledWith('Report downloaded', 'success');
  });
});

describe('DashboardHeader navigation', () => {
  it('labels the campaign inbox action Inbox and keeps it pointed at /replies', () => {
    renderHeader();
    const inbox = menuItems.find((item) => item.label === 'Inbox');

    expect(inbox?.href).toBe('/replies?campaignId=c1');
    expect(menuItems.some((item) => item.label === 'Replies')).toBe(false);
  });
});
