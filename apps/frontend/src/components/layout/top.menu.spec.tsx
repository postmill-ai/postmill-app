import { render, screen, renderHook } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

let mockIsGeneral = true;
let mockBillingEnabled = false;
let mockPathname = '/dashboard';
let mockIsLifetime = false;
// The Billing label is translated per locale; non-English names differ from 'Billing'.
let mockBillingLabel = 'Billing';

vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({ isGeneral: mockIsGeneral, billingEnabled: mockBillingEnabled }),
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
}));

vi.mock('@postmill-ai/frontend/components/layout/agent.media.modal', () => ({
  AgentMediaModal: (): null => null,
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

import { TopMenu, useMenuItem } from './top.menu';
import { Title } from './title';

describe('TopMenu', () => {
  describe('Posts rename (was Schedule/Launches)', () => {
    beforeEach(() => {
      mockBillingEnabled = false;
    });

    it('in general mode, the menu item name should be "Posts"', () => {
      mockIsGeneral = true;
      render(<TopMenu />);

      expect(screen.getByTitle('Posts')).toBeDefined();
    });

    it('in general mode, the menu item path should be "/posts"', () => {
      mockIsGeneral = true;
      render(<TopMenu />);

      const postsLink = screen.getByTitle('Posts');
      expect(postsLink.getAttribute('href')).toBe('/posts');
    });

    it('in non-general mode, the label should be "Launches"', () => {
      mockIsGeneral = false;
      render(<TopMenu />);

      expect(screen.getByTitle('Launches')).toBeDefined();
    });
  });

  describe('R5 settings gating', () => {
    beforeEach(() => {
      mockIsGeneral = true;
      mockBillingEnabled = false;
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

    it('shows Settings for members with settings:read', () => {
      render(<TopMenu />);
      expect(screen.getByTitle('Settings')).toBeDefined();
    });

    it('shows Settings for an Editor that can manage channels', () => {
      mockPermissions.hasPermission = (resource, action) =>
        resource === 'channels' && action === 'manage';
      mockPermissions.isOwner = false;
      mockPermissions.isAdmin = false;
      mockPermissions.role = 'editor';
      render(<TopMenu />);
      expect(screen.getByTitle('Settings')).toBeDefined();
    });

    it('keeps Settings for members without org permissions (self-scoped Approved Apps)', () => {
      mockPermissions.hasPermission = () => false;
      mockPermissions.isOwner = false;
      mockPermissions.isAdmin = false;
      mockPermissions.role = 'viewer';
      render(<TopMenu />);
      expect(screen.getByTitle('Settings')).toBeDefined();
    });

    it('shows Settings optimistically while permissions load (no flash)', () => {
      mockPermissions.isResolved = false;
      mockPermissions.isLoaded = false;
      mockPermissions.hasPermission = () => false;
      render(<TopMenu />);
      expect(screen.getByTitle('Settings')).toBeDefined();
    });
  });

  describe('Inbox permission gating', () => {
    beforeEach(() => {
      mockIsGeneral = true;
      mockPermissions = {
        isLoaded: true,
        isResolved: true,
        role: 'member',
        isSuperAdmin: false,
        isOwner: false,
        isAdmin: false,
        hasPermission: () => true,
        refresh: vi.fn(),
      };
    });

    it('hides Inbox when comments:read is denied', () => {
      mockPermissions.hasPermission = (resource) => resource !== 'comments';
      render(<TopMenu />);
      expect(screen.queryByTitle('Inbox')).toBeNull();
    });

    it('keeps Inbox visible while permissions load', () => {
      mockPermissions.isResolved = false;
      mockPermissions.isLoaded = false;
      mockPermissions.hasPermission = () => false;
      render(<TopMenu />);
      expect(screen.getByTitle('Inbox')).toBeDefined();
    });
  });

  describe('Inbox navigation', () => {
    beforeEach(() => {
      mockIsGeneral = true;
      mockBillingEnabled = false;
    });

    it('uses the inbox translation key and keeps the /replies route', () => {
      const { result } = renderHook(() => useMenuItem());
      const inbox = result.current.all.find((item) => item.path === '/replies');

      expect(inbox?.name).toBe('Inbox');
      expect(mockT).toHaveBeenCalledWith('inbox', 'Inbox');
    });

    it('renders Inbox instead of Replies in the desktop menu', () => {
      render(<TopMenu />);

      expect(screen.getByTitle('Inbox').getAttribute('href')).toBe('/replies');
      expect(screen.queryByTitle('Replies')).toBeNull();
    });

    it('derives the top-bar title from the Inbox menu item', () => {
      mockPathname = '/replies';
      render(<Title />);

      expect(screen.getByRole('heading', { name: 'Inbox' })).toBeDefined();
    });
  });

  describe('Home navigation (2.4)', () => {
    beforeEach(() => {
      mockIsGeneral = true;
      mockBillingEnabled = false;
      mockPathname = '/dashboard';
    });

    it('pins Home first in firstMenu', () => {
      const { result } = renderHook(() => useMenuItem());
      expect(result.current.firstMenu[0].path).toBe('/dashboard');
      expect(result.current.firstMenu[0].name).toBe('Home');
    });

    it('keeps the remaining firstMenu items sorted alphabetically', () => {
      const { result } = renderHook(() => useMenuItem());
      const remaining = result.current.firstMenu.slice(1).map((i) => i.name);
      expect(remaining).toEqual([...remaining].sort((a, b) => a.localeCompare(b)));
    });

    it('highlights Home as active on /dashboard', () => {
      mockPathname = '/dashboard';
      render(<TopMenu />);
      const homeLink = screen.getByTitle('Home');
      expect(homeLink.className).toContain('bg-boxFocused');
    });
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
      render(<TopMenu />);

      // The label swap still uses the translated lifetime name; the href must not
      // depend on the localized Billing label.
      expect(screen.getByTitle('Lifetime').getAttribute('href')).toBe(
        '/billing/lifetime'
      );
      expect(screen.queryByTitle('Abrechnung')).toBeNull();
    });

    it('keeps the English Lifetime label and link for lifetime users', () => {
      mockBillingEnabled = true;
      mockIsLifetime = true;
      mockBillingLabel = 'Billing';
      render(<TopMenu />);

      expect(screen.getByTitle('Lifetime').getAttribute('href')).toBe(
        '/billing/lifetime'
      );
      expect(screen.queryByTitle('Billing')).toBeNull();
    });

    it('keeps the localized Billing label and link for non-lifetime users', () => {
      mockBillingEnabled = true;
      mockIsLifetime = false;
      mockBillingLabel = 'Abrechnung';
      render(<TopMenu />);

      expect(screen.getByTitle('Abrechnung').getAttribute('href')).toBe(
        '/billing'
      );
      expect(screen.queryByTitle('Lifetime')).toBeNull();
    });
  });
});


describe('Campaigns navigation icon', () => {
  it('is distinct from the Files folder icon', () => {
    const { result } = renderHook(() => useMenuItem());
    const campaigns = result.current.firstMenu.find((item) => item.path === '/campaigns');
    const files = result.current.firstMenu.find((item) => item.path === '/files');

    const campaignsIcon = render(<>{campaigns?.icon}</>);
    const filesIcon = render(<>{files?.icon}</>);

    expect(campaignsIcon.container.innerHTML).not.toBe(filesIcon.container.innerHTML);
    expect(campaignsIcon.container.querySelector('path')?.getAttribute('d')).toContain(
      'm3 11 18-5v12'
    );
  });
});
