import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

let mockIsGeneral = true;
let mockBillingEnabled = false;
let mockPathname = '/dashboard';
let mockIsLifetime = false;
// The Billing label is translated per locale; non-English names differ from 'Billing'.
let mockBillingLabel = 'Billing';

vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    isGeneral: mockIsGeneral,
    billingEnabled: mockBillingEnabled,
  }),
}));

const mockT = vi.fn((_key: string, fallback?: string) =>
  _key === 'billing' ? mockBillingLabel : fallback ?? _key
);

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => mockT,
}));

vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({
    id: 'test-user',
    orgId: 'test-org',
    role: 'USER',
    tier: 'PRO',
    isLifetime: mockIsLifetime,
  }),
  ContextWrapper: ({ children }: any) => children,
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({ openModal: vi.fn() }),
  ModalWrapper: ({ children }: any) => children,
  useHasOpenModals: () => false,
}));

vi.mock('@postmill-ai/frontend/components/layout/agent.media.modal', () => ({
  AgentMediaModal: () => null,
}));

vi.mock('next/navigation', () => ({
  usePathname: () => mockPathname || '/dashboard',
}));

let mockPermissions = {
  isLoaded: true,
  isResolved: true,
  role: 'owner' as string | null,
  isSuperAdmin: false,
  isOwner: true,
  isAdmin: true,
  hasPermission: (_resource: string, _action: string) => true,
  refresh: vi.fn(),
};

vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => mockPermissions,
}));

let mockIsFullscreen = false;

vi.mock('@postmill-ai/frontend/components/media-tools/use-fullscreen', () => ({
  useFullscreen: () => ({ isFullscreen: mockIsFullscreen, toggle: vi.fn() }),
}));

import { BottomTabBar } from './bottom-tab-bar';

describe('BottomTabBar', () => {
  beforeEach(() => {
    mockIsGeneral = true;
    mockBillingEnabled = false;
    mockPathname = '/analytics';
    mockIsFullscreen = false;
    mockPermissions = {
      isLoaded: true,
      isResolved: true,
      role: 'owner',
      isSuperAdmin: false,
      isOwner: true,
      isAdmin: true,
      hasPermission: () => true,
      refresh: vi.fn(),
    };
  });

  const getPrimaryLinks = (container: HTMLElement) =>
    Array.from(container.querySelectorAll('nav a'));

  it('pins Home as the first primary tab', () => {
    const { container } = render(<BottomTabBar />);
    const links = getPrimaryLinks(container);

    expect(links[0].getAttribute('href')).toBe('/dashboard');
    expect(links[0].textContent).toContain('Home');
  });

  it('keeps Analytics, Campaigns and Media as primary tabs after Home', () => {
    const { container } = render(<BottomTabBar />);
    const hrefs = getPrimaryLinks(container).map((l) => l.getAttribute('href'));

    expect(hrefs).toEqual([
      '/dashboard',
      '/analytics',
      '/campaigns',
      '/media',
    ]);
  });

  it('highlights Home as active on /dashboard', () => {
    mockPathname = '/dashboard';
    const { container } = render(<BottomTabBar />);
    const homeLink = getPrimaryLinks(container)[0];

    expect(homeLink.className).toContain('text-btnPrimary');
  });

  it('labels the inbox as Inbox in the More sheet without changing its route', () => {
    render(<BottomTabBar />);

    fireEvent.click(screen.getByRole('button', { name: 'More' }));

    expect(screen.getByRole('link', { name: 'Inbox' }).getAttribute('href')).toBe('/replies');
    expect(screen.queryByRole('link', { name: 'Replies' })).toBeNull();
  });

  it('gets out of the way while a studio is expanded', () => {
    // The Designer and the studios fill the browser window for editing; this
    // fixed bar would sit on top of their footer controls (e.g. the video
    // timeline). Previously driven by its own fullscreenchange listener, which
    // omitted the webkit variant and so never fired on WebKit.
    mockIsFullscreen = true;
    const { container } = render(<BottomTabBar />);

    expect(container.querySelector('nav')).toBeNull();
    expect(container.innerHTML).toBe('');
  });

  describe('Billing lifetime link', () => {
    afterEach(() => {
      mockIsLifetime = false;
      mockBillingLabel = 'Billing';
    });

    it('links a localized Billing row to the lifetime page for lifetime users', () => {
      mockBillingEnabled = true;
      mockIsLifetime = true;
      mockBillingLabel = 'Abrechnung';
      render(<BottomTabBar />);

      fireEvent.click(screen.getByRole('button', { name: 'More' }));

      const lifetime = screen.getByText('Lifetime').closest('a');
      expect(lifetime?.getAttribute('href')).toBe('/billing/lifetime');
      expect(screen.queryByText('Abrechnung')).toBeNull();
    });
  });
});
