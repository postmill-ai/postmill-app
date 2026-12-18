import React from 'react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';

let collapsed = false;
let scrollHeight = 640;
let clientHeight = 320;
let mockHasPermission: (resource: string, action: string) => boolean = () => true;
let mockPathname = '/settings/channels';
let mockUserTier: Record<string, unknown> = {
  team_members: 5,
  campaigns: true,
  api: true,
  webhooks: true,
};

vi.mock('next/link', () => ({
  default: ({ children, href, ...rest }: any) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock('next/navigation', () => ({
  usePathname: () => mockPathname,
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => ({ get: () => null }),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, vars?: Record<string, unknown>) =>
    vars
      ? Object.entries(vars).reduce((s, [k, v]) => s.replace(`{{${k}}}`, String(v)), fallback)
      : fallback,
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({ tier: mockUserTier }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    role: 'owner',
    isSystem: true,
    hasPermission: (resource: string, action: string) =>
      mockHasPermission(resource, action),
    isResolved: true,
  }),
}));
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({ isGeneral: true, billingEnabled: true }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-sidebar-collapse', () => ({
  useSidebarCollapse: () => ({ collapsed, toggle: vi.fn() }),
}));
vi.mock('@postmill-ai/frontend/components/layout/logout.component', () => ({
  LogoutComponent: () => <button type="button">Logout from Postmill</button>,
}));

import SettingsLayout from './layout';

const renderLayout = () =>
  render(
    <SettingsLayout>
      <div>Settings content</div>
    </SettingsLayout>
  );

beforeEach(() => {
  collapsed = false;
  scrollHeight = 640;
  clientHeight = 320;
  mockPathname = '/settings/channels';
  mockUserTier = {
    team_members: 5,
    campaigns: true,
    api: true,
    webhooks: true,
  };
  mockHasPermission = () => true;
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function () {
    return this.getAttribute('data-testid') === 'settings-nav-scroll'
      ? scrollHeight
      : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function () {
    return this.getAttribute('data-testid') === 'settings-nav-scroll'
      ? clientHeight
      : 0;
  });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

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

describe('SettingsLayout navigation overflow', () => {
  it('shows the fade only while more content exists below', async () => {
    renderLayout();
    const scroll = screen.getByTestId('settings-nav-scroll');

    expect(await screen.findByTestId('settings-nav-overflow-fade')).toBeTruthy();

    scroll.scrollTop = scrollHeight - clientHeight;
    fireEvent.scroll(scroll);

    expect(screen.queryByTestId('settings-nav-overflow-fade')).toBeNull();
  });

  it('does not show the fade when every item fits', () => {
    scrollHeight = 320;
    renderLayout();

    expect(screen.queryByTestId('settings-nav-overflow-fade')).toBeNull();
  });

  it('uses tightened row padding so the rail fits at shorter viewports', () => {
    renderLayout();
    const firstLink = within(screen.getByTestId('settings-nav-scroll'))
      .getAllByRole('link')[0];

    expect(firstLink.className).toContain('py-[6px]');
    expect(firstLink.className).not.toContain('py-[8px]');
  });

  it('keeps collapsed rows compact', () => {
    collapsed = true;
    renderLayout();
    const firstLink = within(screen.getByTestId('settings-nav-scroll'))
      .getAllByRole('link')[0];

    expect(firstLink.className).toContain('py-[8px]');
    expect(firstLink.className).not.toContain('py-[10px]');
  });

  it('keeps navigation order and Logout outside the scroll viewport', () => {
    renderLayout();
    const scroll = screen.getByTestId('settings-nav-scroll');
    const links = within(scroll).getAllByRole('link');

    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '/settings/ai',
      '/settings/channels',
      '/settings/comms',
      '/settings/content',
      '/settings/storage',
      '/settings/shortlinks',
      '/settings/vpn',
      '/settings/broadcast',
      '/campaigns',
      '/settings/data',
      '/settings/subscription',
      '/settings/team',
      '/settings/templates',
      '/settings/autopost',
      '/settings/webhooks',
      '/settings/approved-apps',
      '/settings/developers',
    ]);
    expect(within(scroll).queryByRole('button', { name: 'Logout from Postmill' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Logout from Postmill' })).toBeTruthy();

    links.at(-1)?.focus();
    expect(document.activeElement).toBe(links.at(-1));
  });
});

describe('SettingsLayout per-tab permissions', () => {
  it('opens Channels for an Editor with channels:manage but no settings:read', () => {
    mockHasPermission = (resource, action) =>
      resource === 'channels' && action === 'manage';

    renderLayout();

    expect(screen.getByText('Settings content')).toBeTruthy();
    expect(screen.queryByText('No access to settings')).toBeNull();
    expect(
      screen
        .getAllByRole('link')
        .some((link) => link.getAttribute('href') === '/settings/channels')
    ).toBe(true);
  });

  it('shows no access to Channels for a Viewer with only settings:read', () => {
    mockHasPermission = (resource, action) =>
      resource === 'settings' && action === 'read';

    renderLayout();

    expect(screen.getByText('No access to settings')).toBeTruthy();
    expect(screen.queryByText('Settings content')).toBeNull();
  });

  it('shows no access to AI for a role that can manage AI config but not read settings', () => {
    mockPathname = '/settings/ai/llm-providers';
    mockHasPermission = (resource, action) =>
      resource === 'ai-config' && action === 'manage';

    renderLayout();

    expect(screen.getByText('No access to settings')).toBeTruthy();
    expect(screen.queryByText('Settings content')).toBeNull();
  });
});

describe('SettingsLayout role-only deep-link denial', () => {
  const viewerRoutes = [
    '/settings/ai/llm-providers',
    '/settings/shortlinks',
    '/settings/content/ai-media',
    '/settings/webhooks',
    '/settings/autopost',
    '/settings/templates',
    '/settings/developers',
  ];

  it.each(viewerRoutes)('opens %s for a Viewer with every read grant', (route) => {
    mockPathname = route;
    mockHasPermission = (_resource, action) => action === 'read';

    renderLayout();

    expect(screen.getByText('Settings content')).toBeTruthy();
    expect(screen.queryByText('No access to settings')).toBeNull();
  });

  it('lets the page-level tier gate handle /settings/webhooks without the tier', () => {
    mockPathname = '/settings/webhooks';
    mockUserTier = { team_members: 5, campaigns: true, api: true };
    mockHasPermission = () => true;

    renderLayout();

    expect(screen.getByText('Settings content')).toBeTruthy();
    expect(screen.queryByText('No access to settings')).toBeNull();
  });
});
