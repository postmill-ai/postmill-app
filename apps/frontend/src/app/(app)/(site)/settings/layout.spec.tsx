import React from 'react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';

let collapsed = false;

vi.mock('next/link', () => ({
  default: ({ children, href, ...rest }: any) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock('next/navigation', () => ({
  usePathname: () => '/settings/channels',
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => ({ get: () => null }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, vars?: Record<string, unknown>) =>
    vars
      ? Object.entries(vars).reduce((s, [k, v]) => s.replace(`{{${k}}}`, String(v)), fallback)
      : fallback,
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ tier: { campaigns: true } }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ hasPermission: () => true, isResolved: true }),
}));
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({ isGeneral: true, billingEnabled: true }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-sidebar-collapse', () => ({
  useSidebarCollapse: () => ({ collapsed, toggle: vi.fn() }),
}));
vi.mock('@postmill-ai/frontend/components/layout/logout.component', () => ({
  LogoutComponent: () => null,
}));

import SettingsLayout from './layout';

const renderLayout = () =>
  render(
    <SettingsLayout>
      <div>Settings content</div>
    </SettingsLayout>,
  );

beforeEach(() => {
  collapsed = false;
});
afterEach(cleanup);

describe('SettingsLayout external navigation', () => {
  it('shows the Campaigns destination cue in the expanded desktop rail', () => {
    renderLayout();

    const link = screen.getByRole('link', { name: 'Campaigns (leaves Settings)' });
    expect(link.getAttribute('href')).toBe('/campaigns');
    expect(link.getAttribute('target')).toBeNull();
    expect(within(link).getByText('Opens Campaigns')).toBeTruthy();
    expect(link.querySelector('[data-slot="settings-nav-external-icon"]')).toBeTruthy();
  });

  it('retains the arrow and accessible name in the collapsed rail', () => {
    collapsed = true;
    renderLayout();

    const link = screen.getByRole('link', { name: 'Campaigns (leaves Settings)' });
    expect(within(link).queryByText('Opens Campaigns')).toBeNull();
    expect(link.querySelector('[data-slot="settings-nav-external-icon"]')).toBeTruthy();
  });

  it('shows the same cue on the Campaigns item in the mobile overflow menu', () => {
    renderLayout();
    fireEvent.click(screen.getByRole('button', { name: 'More settings' }));

    const menu = screen.getByRole('menu');
    const item = within(menu).getByRole('menuitem', {
      name: 'Campaigns (leaves Settings)',
    });
    expect(item.getAttribute('href')).toBe('/campaigns');
    expect(item.getAttribute('target')).toBeNull();
    expect(within(item).getByText('Opens Campaigns')).toBeTruthy();
    expect(item.querySelector('[data-slot="settings-nav-external-icon"]')).toBeTruthy();
  });
});
