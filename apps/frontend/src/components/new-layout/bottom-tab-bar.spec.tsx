import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let mockIsGeneral = true;
let mockBillingEnabled = false;
let mockPathname = '/dashboard';
let mockIsLifetime = false;
// The Billing label is translated per locale; non-English names differ from 'Billing'.
let mockBillingLabel = 'Billing';
let mockHasOpenModals = false;
let mockIsFullscreen = false;

const mockFetch = vi.fn();
const mockOpenModal = vi.fn();
const mockCloseAll = vi.fn();
const mockOpenChannel = vi.fn();

// The bar gates its unread-count fetch on the `mobile:` breakpoint. Report a
// narrow window by default so the badge tests exercise the request; individual
// tests override this with a wide viewport.
const setNarrowViewport = (matches: boolean) => {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }))
  );
};

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));

vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({
    isGeneral: mockIsGeneral,
    billingEnabled: mockBillingEnabled,
  }),
}));

const mockT = vi.fn(
  (_key: string, fallback?: string, options?: { count?: number }) => {
    if (_key === 'billing') return mockBillingLabel;
    if (!fallback) return _key;
    return options?.count === undefined
      ? fallback
      : fallback.replace('{{count}}', String(options.count));
  }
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
  useModals: () => ({
    openModal: mockOpenModal,
    closeAll: mockCloseAll,
  }),
  ModalWrapper: ({ children }: any) => children,
  useHasOpenModals: () => mockHasOpenModals,
}));

vi.mock('@postmill-ai/frontend/components/launches/add.provider.component', () => ({
  useAddProvider: () => mockOpenChannel,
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

vi.mock('@postmill-ai/frontend/components/media-tools/use-fullscreen', () => ({
  useFullscreen: () => ({
    isFullscreen: mockIsFullscreen,
    toggle: vi.fn(),
  }),
}));

import { BottomTabBar } from './bottom-tab-bar';

Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
  configurable: true,
  get() {
    return this.parentElement;
  },
});

const renderBar = () =>
  render(
    <SWRConfig
      value={{
        provider: () => new Map(),
        dedupingInterval: 0,
        shouldRetryOnError: false,
      }}
    >
      <BottomTabBar />
    </SWRConfig>
  );

const getPrimaryItems = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('nav > div > a, nav > div > button'));

const getPrimaryLinks = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('nav a'));

describe('BottomTabBar', () => {
  beforeEach(() => {
    mockIsGeneral = true;
    mockBillingEnabled = false;
    mockPathname = '/analytics';
    mockHasOpenModals = false;
    mockIsFullscreen = false;
    mockFetch.mockReset();
    mockFetch.mockReturnValue(new Promise(() => {}));
    mockOpenModal.mockClear();
    mockCloseAll.mockClear();
    mockOpenChannel.mockClear();
    setNarrowViewport(true);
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

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows Home, Posts, Create, Inbox and More with equal label styles', () => {
    const { container } = renderBar();
    const items = getPrimaryItems(container);

    expect(items.map((item) => item.textContent)).toEqual([
      'Home',
      'Posts',
      'Create',
      'Inbox',
      'More',
    ]);
    expect(getPrimaryLinks(container).map((link) => link.getAttribute('href'))).toEqual([
      '/dashboard',
      '/posts',
      '/replies',
    ]);
    for (const item of items) {
      const label = item.querySelector(':scope > span:last-child');
      expect(label?.className).toContain('text-[10px]');
      expect(label?.className).toContain('font-[600]');
      expect(label?.className).toContain('leading-none');
    }
    expect(items[2].textContent).toBe('Create');
    expect(items[2].querySelector('.bg-linear-to-br')).not.toBeNull();
  });

  it('moves Analytics, Campaigns, Media and remaining items into More', () => {
    renderBar();
    expect(
      screen.getByRole('button', { name: 'More' }).getAttribute('aria-controls'),
    ).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'More' }));

    const more = screen.getByRole('button', { name: 'More' });
    expect(more.getAttribute('aria-controls')).toBe('bottom-more-sheet');
    expect(document.getElementById('bottom-more-sheet')).not.toBeNull();

    const dialog = screen.getByRole('dialog', { name: 'More' });
    for (const label of ['Analytics', 'Campaigns', 'Media', 'Agent', 'Settings']) {
      expect(within(dialog).getByText(label)).toBeDefined();
    }
    expect(within(dialog).queryByText('Home')).toBeNull();
    expect(within(dialog).queryByText('Posts')).toBeNull();
    expect(within(dialog).queryByText('Inbox')).toBeNull();
  });

  it('references each sheet only while its trigger has it open', () => {
    renderBar();
    const create = screen.getByRole('button', { name: 'Create' });
    const more = screen.getByRole('button', { name: 'More' });

    expect(create.getAttribute('aria-controls')).toBeNull();
    expect(more.getAttribute('aria-controls')).toBeNull();

    fireEvent.click(create);
    expect(create.getAttribute('aria-controls')).toBe('bottom-create-sheet');
    expect(document.getElementById('bottom-create-sheet')).not.toBeNull();
    expect(more.getAttribute('aria-controls')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Close menu' }));
    expect(create.getAttribute('aria-controls')).toBeNull();

    fireEvent.click(more);
    expect(more.getAttribute('aria-controls')).toBe('bottom-more-sheet');
    expect(document.getElementById('bottom-more-sheet')).not.toBeNull();
    expect(create.getAttribute('aria-controls')).toBeNull();
  });

  it('opens every shared create action and closes the sheet on selection', () => {
    renderBar();
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    expect(
      screen.getByRole('menuitem', { name: 'New post' }).getAttribute('href')
    ).toBe('/posts/post');
    expect(
      screen.getByRole('menuitem', { name: 'New design' }).getAttribute('href')
    ).toBe('/media/designer');

    fireEvent.click(screen.getByRole('menuitem', { name: 'New campaign' }));
    expect(screen.queryByRole('dialog', { name: 'Create' })).toBeNull();
    expect(mockOpenModal).toHaveBeenCalledTimes(1);
    expect(mockOpenModal.mock.calls[0][0].title).toBe('New campaign');

    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Bulk import posts' }));
    expect(mockOpenModal).toHaveBeenCalledTimes(2);
    expect(mockOpenModal.mock.calls[1][0].title).toBe('Bulk import posts');

    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Connect a channel' }));
    expect(mockOpenChannel).toHaveBeenCalledTimes(1);
  });

  it('shows channel creation to a custom role with channels:create', () => {
    mockPermissions.isAdmin = false;
    mockPermissions.role = 'custom';
    mockPermissions.hasPermission = (resource, action) =>
      resource === 'channels' && action === 'create';
    renderBar();
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    expect(screen.getByRole('menuitem', { name: 'Connect a channel' })).toBeDefined();
    expect(screen.queryByRole('menuitem', { name: 'New post' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'New design' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'New campaign' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Bulk import posts' })).toBeNull();
  });

  it('hides channel creation without channels:create even for an admin role', () => {
    mockPermissions.hasPermission = (resource, action) =>
      resource !== 'channels' && action === 'create';
    renderBar();
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    expect(screen.queryByRole('menuitem', { name: 'Connect a channel' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'New post' })).toBeDefined();
  });

  it('hides Create but preserves More when no create action is allowed', () => {
    mockPermissions.hasPermission = () => false;
    renderBar();

    expect(screen.queryByRole('button', { name: 'Create' })).toBeNull();
    expect(screen.getByRole('button', { name: 'More' })).toBeDefined();
  });

  it.each([
    { count: 4, badge: '4', label: 'Inbox, 4 unread' },
    { count: 120, badge: '99+', label: 'Inbox, 120 unread' },
  ])('shows the $count unread count on Inbox', async ({ count, badge, label }) => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ unreadCount: count }),
    });
    renderBar();

    const inbox = await screen.findByRole('link', { name: label });
    expect(inbox.textContent).toContain(badge);
    expect(mockFetch).toHaveBeenCalledWith('/posts/inbox/unread-count');
  });

  it('shows no badge for a zero unread-count response', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ unreadCount: 0 }),
    });
    renderBar();

    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByRole('link', { name: /Inbox,/ })).toBeNull();
  });

  it('shows no badge when the unread-count response fails', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 500 });
    renderBar();

    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByRole('link', { name: /Inbox,/ })).toBeNull();
  });

  it('skips the unread fetch on a wide viewport where the bar is hidden', async () => {
    setNarrowViewport(false);
    renderBar();

    await act(async () => {});
    expect(mockFetch).not.toHaveBeenCalledWith('/posts/inbox/unread-count');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('fills a denied Inbox slot with Analytics and skips the unread fetch', () => {
    mockPermissions.hasPermission = (resource) => resource !== 'comments';
    const { container } = renderBar();
    const items = getPrimaryItems(container);

    expect(items.map((item) => item.textContent)).toEqual([
      'Home',
      'Posts',
      'Create',
      'Analytics',
      'More',
    ]);
    expect(screen.queryByText('Inbox')).toBeNull();
    expect(getPrimaryLinks(container)).toHaveLength(3);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('keeps Inbox visible while permissions are unresolved', () => {
    mockPermissions.isResolved = false;
    mockPermissions.hasPermission = () => false;
    const { container } = renderBar();

    expect(getPrimaryLinks(container)[2].textContent).toBe('Inbox');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('closes sheets on Escape, backdrop selection and route changes', () => {
    const { rerender } = render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <BottomTabBar />
      </SWRConfig>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close menu' }));
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    mockPathname = '/posts';
    rerender(
      <SWRConfig value={{ provider: () => new Map() }}>
        <BottomTabBar />
      </SWRConfig>
    );
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each(['Create', 'More'])('traps focus and makes the background inert while %s is open', (label) => {
    const { container } = render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <div className="blurMe">
          <button type="button">Background action</button>
        </div>
        <BottomTabBar />
      </SWRConfig>
    );
    const opener = screen.getByRole('button', { name: label });
    const background = screen.getByRole('button', { name: 'Background action' })
      .parentElement as HTMLElement & { inert: boolean };
    const initialInert = background.inert;
    opener.focus();
    fireEvent.click(opener);

    const dialog = screen.getByRole('dialog', { name: label });
    const nav = container.querySelector('nav') as HTMLElement & { inert: boolean };
    expect(background.inert).toBe(true);
    expect(nav.hasAttribute('inert')).toBe(true);

    const focusable = Array.from(
      dialog.querySelectorAll<HTMLElement>('a[href], button:not([disabled])')
    );
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    expect(document.activeElement).toBe(first);

    last.focus();
    fireEvent.keyDown(dialog, { key: 'Tab' });
    expect(document.activeElement).toBe(first);

    first.focus();
    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(background.inert).toBe(initialInert);
    expect(nav.hasAttribute('inert')).toBe(false);
    expect(document.activeElement).toBe(opener);
  });

  it('closes an open sheet and releases the background when the window widens past the mobile breakpoint', () => {
    let matches = true;
    const listeners = new Set<EventListener>();
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        get matches() {
          return matches;
        },
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn((type: string, listener: EventListener) => {
          if (type === 'change') listeners.add(listener);
        }),
        removeEventListener: vi.fn((type: string, listener: EventListener) => {
          if (type === 'change') listeners.delete(listener);
        }),
        dispatchEvent: vi.fn(),
      }))
    );
    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <div className="blurMe">
          <button type="button">Background action</button>
        </div>
        <BottomTabBar />
      </SWRConfig>
    );
    const background = screen.getByRole('button', { name: 'Background action' })
      .parentElement as HTMLElement & { inert: boolean };
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    expect(background.inert).toBe(true);
    expect(background.classList.contains('pointer-events-none')).toBe(true);
    expect(document.body.classList.contains('overflow-hidden')).toBe(true);

    act(() => {
      matches = false;
      listeners.forEach((listener) =>
        listener({ matches } as MediaQueryListEvent)
      );
    });

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(background.inert).toBeFalsy();
    expect(background.classList.contains('pointer-events-none')).toBe(false);
    expect(document.body.classList.contains('overflow-hidden')).toBe(false);
  });

  it('highlights Home as active on /dashboard', () => {
    mockPathname = '/dashboard';
    const { container } = renderBar();
    const homeLink = getPrimaryLinks(container)[0];

    expect(homeLink.className).toContain('text-btnPrimary');
    expect(homeLink.getAttribute('aria-current')).toBe('page');
  });

  it('labels the inbox as Inbox in the More sheet without changing its route', () => {
    render(<BottomTabBar />);

    fireEvent.click(screen.getByRole('button', { name: 'More' }));

    expect(screen.getByRole('link', { name: 'Inbox' }).getAttribute('href')).toBe('/replies');
    expect(screen.queryByRole('link', { name: 'Replies' })).toBeNull();
  });

  it('gets out of the way while a modal or studio is open', () => {
    mockHasOpenModals = true;
    const { container, unmount } = renderBar();
    expect(container.innerHTML).toBe('');
    unmount();

    mockHasOpenModals = false;
    mockIsFullscreen = true;
    const fullscreen = renderBar();
    expect(fullscreen.container.innerHTML).toBe('');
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

    it('keeps the English Lifetime label and link for lifetime users', () => {
      mockBillingEnabled = true;
      mockIsLifetime = true;
      mockBillingLabel = 'Billing';
      render(<BottomTabBar />);

      fireEvent.click(screen.getByRole('button', { name: 'More' }));

      const lifetime = screen.getByText('Lifetime').closest('a');
      expect(lifetime?.getAttribute('href')).toBe('/billing/lifetime');
      expect(screen.queryByText('Billing')).toBeNull();
    });

    it('keeps the localized Billing label and link for non-lifetime users', () => {
      mockBillingEnabled = true;
      mockIsLifetime = false;
      mockBillingLabel = 'Abrechnung';
      render(<BottomTabBar />);

      fireEvent.click(screen.getByRole('button', { name: 'More' }));

      const billing = screen.getByText('Abrechnung').closest('a');
      expect(billing?.getAttribute('href')).toBe('/billing');
      expect(screen.queryByText('Lifetime')).toBeNull();
    });
  });
});
