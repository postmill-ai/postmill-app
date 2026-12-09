import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';

vi.mock('next/navigation', () => ({
  usePathname: () => '/settings/channels',
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({
    tier: {
      team_members: 5,
      campaigns: true,
      api: true,
      webhooks: true,
    },
  }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    role: 'owner',
    hasPermission: () => true,
    isResolved: true,
  }),
}));
vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({ isGeneral: true, billingEnabled: true }),
}));
vi.mock('@postmill-ai/frontend/components/layout/use-sidebar-collapse', () => ({
  useSidebarCollapse: () => ({ collapsed: false, toggle: vi.fn() }),
}));
vi.mock('@postmill-ai/frontend/components/layout/logout.component', () => ({
  LogoutComponent: () => <button type="button">Logout from Postmill</button>,
}));
vi.mock('@postmill-ai/frontend/components/new-layout/submenu-strip', () => ({
  SubmenuStrip: () => null,
}));

import SettingsLayout from './layout';

let scrollHeight = 640;
let clientHeight = 320;

const renderLayout = () =>
  render(
    <SettingsLayout>
      <div>Settings content</div>
    </SettingsLayout>
  );

beforeEach(() => {
  scrollHeight = 640;
  clientHeight = 320;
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
