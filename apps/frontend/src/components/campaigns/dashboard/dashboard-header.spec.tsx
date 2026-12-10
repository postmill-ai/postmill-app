import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { DashboardHeader } from './dashboard-header';

let permissions: Record<string, boolean> = {};
let permissionsResolved = true;

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: permissionsResolved,
    hasPermission: (resource: string, action: string) =>
      permissions[`${resource}:${action}`] === true,
  }),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: vi.fn(), closeAll: vi.fn() }),
}));

vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: vi.fn(),
}));

vi.mock('@postmill-ai/frontend/components/ui/kebab-menu', () => ({
  KebabMenu: ({ items }: { items: any[] }) => (
    <div>
      {items.filter((item) => item.label).map((item) => (
        <button key={item.label} type="button" onClick={item.onClick}>
          {item.label}
        </button>
      ))}
    </div>
  ),
}));

vi.mock('@postmill-ai/frontend/components/campaigns/index/create-edit-campaign.modal', () => ({
  CreateEditCampaignModal: () => null,
}));

vi.mock('@postmill-ai/frontend/components/campaigns/index/copy-campaign.modal', () => ({
  CopyCampaignModal: () => null,
}));

const campaign: any = {
  id: 'c1',
  name: 'Launch',
  color: null,
  description: null,
  startDate: null,
  endDate: null,
  archived: false,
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

describe('campaign DashboardHeader permissions', () => {
  beforeEach(() => {
    permissions = {
      'posts:create': true,
      'posts:update': true,
      'posts:delete': true,
    };
    permissionsResolved = true;
  });

  it('keeps only read actions for a viewer', () => {
    permissions = {};
    renderHeader();

    expect(screen.queryByRole('button', { name: 'Share report' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'New post' })).toBeNull();
    for (const label of ['Edit', 'Copy', 'Archive', 'Delete']) {
      expect(screen.queryByRole('button', { name: label })).toBeNull();
    }
    for (const label of ['Replies', 'Download CSV', 'Download PDF']) {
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

  it('retains controls while permissions are unresolved', () => {
    permissions = {};
    permissionsResolved = false;
    renderHeader();

    expect(screen.getByRole('button', { name: 'Share report' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'New post' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Delete' })).toBeTruthy();
  });
});
