import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';

const state = vi.hoisted(() => ({ canManageMedia: false }));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ tier: {} }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    hasPermission: (resource: string, action: string) =>
      state.canManageMedia && resource === 'media-config' && action === 'manage',
  }),
}));
vi.mock('next/navigation', () => ({
  usePathname: () => '/settings/content/ai-media',
}));

import ContentSettingsLayout from './layout';

const renderLayout = () =>
  render(
    <ContentSettingsLayout>
      <div>content child</div>
    </ContentSettingsLayout>
  );

describe('ContentSettingsLayout', () => {
  beforeEach(() => {
    state.canManageMedia = false;
  });

  it('hides Media Defaults from a viewer without media-config:manage', () => {
    renderLayout();

    expect(screen.getByRole('link', { name: 'AI Media' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Media Defaults' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Content Packs' })).toBeNull();
    expect(screen.getByText('content child')).toBeTruthy();
  });

  it('shows Media Defaults and Content Packs with media-config:manage', () => {
    state.canManageMedia = true;
    renderLayout();

    expect(screen.getByRole('link', { name: 'Media Defaults' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Content Packs' })).toBeTruthy();
  });
});
