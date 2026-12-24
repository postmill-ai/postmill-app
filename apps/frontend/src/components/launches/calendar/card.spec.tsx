import type { Integration } from '@prisma/client';
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import dayjs from 'dayjs';

const calendarState = {
  pauseStatus: null as any,
  timezone: undefined as string | undefined,
  userTimezone: undefined as string | undefined,
};
vi.mock('./context', () => ({
  useCalendar: () => calendarState,
}));

const dragState = vi.hoisted(() => ({ options: undefined as any }));
const permissionState = vi.hoisted(() => ({
  resolved: true,
  canUpdatePosts: true,
}));

vi.mock('react-dnd', () => ({
  useDrag: (factory: () => any) => {
    dragState.options = factory();
    return [{ opacity: 1 }, vi.fn()];
  },
  useDrop: () => [{ canDrop: false }, vi.fn()],
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string, params?: Record<string, unknown>) =>
    (fallback || key).replace(/\{\{(\w+)\}\}/g, (_match, name) =>
      String(params?.[name] ?? '')
    ),
}));

vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => ({ disableXAnalytics: false }),
}));

vi.mock('@postmill-ai/frontend/components/layout/user.context', () => ({
  useUser: () => ({
    id: 'user-1',
    impersonate: false,
    isSuperAdmin: false,
  }),
}));

vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    isResolved: permissionState.resolved,
    hasPermission: (resource: string, action: string) =>
      resource === 'posts' && action === 'update'
        ? permissionState.canUpdatePosts
        : false,
  }),
}));

vi.mock('@postmill-ai/helpers/utils/strip.html.validation', () => ({
  stripHtmlValidation: (...args: any[]) => args[1] || '',
}));

vi.mock('@postmill-ai/frontend/components/launches/creation.method.badge', () => ({
  CreationMethodBadge: () => <div data-testid="creation-method-badge" />,
}));

// Heavy transitive deps of ./helpers — mocked so the card renders in isolation.
vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: vi.fn(() => ({ openModal: vi.fn(), closeAll: vi.fn() })),
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: vi.fn(() => vi.fn()),
}));
vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: vi.fn(() => ({ show: vi.fn() })),
}));
vi.mock('@postmill-ai/frontend/components/launches/helpers/use.existing.data', () => ({
  ExistingDataContextProvider: ({ children }: any) => children,
}));
vi.mock('@postmill-ai/frontend/components/composer/composer', () => ({
  Composer: () => <div data-testid="add-edit-modal" />,
}));
vi.mock('@postmill-ai/frontend/components/analytics/post-analytics.drawer', () => ({
  PostAnalyticsDrawer: () => <div data-testid="post-analytics-drawer" />,
  PostDetailBody: () => <div data-testid="post-detail-body" />,
}));
vi.mock('@postmill-ai/frontend/components/launches/missing-release.modal', () => ({
  MissingReleaseModal: () => <div data-testid="missing-release-modal" />,
}));
vi.mock('@postmill-ai/frontend/components/launches/post-detail/post.detail.modal', () => ({
  PostDetailModal: () => <div data-testid="post-detail-modal" />,
}));
vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: vi.fn(() => Promise.resolve(true)),
}));

import { CalendarItem } from './card';
import { createCalendarCard } from './model';

type CalendarItemProps = React.ComponentProps<typeof CalendarItem>;
type CalendarItemPost = CalendarItemProps['post'];

function basePost(
  overrides?: Partial<CalendarItemPost> & Record<string, any>
): CalendarItemPost {
  return {
    id: 'post-1',
    group: 'group-1',
    content: 'Hello card content',
    publishDate: new Date('2024-01-15T12:00:00.000Z'),
    state: 'PUBLISHED',
    integration: {
      id: 'int-1',
      providerIdentifier: 'x',
      picture: '/x.jpg',
      name: 'X',
    } as Integration,
    tags: [],
    releaseId: 'rel-1',
    releaseURL: 'https://x.com/status/123',
    error: null,
    creationMethod: 'UNKNOWN',
    lastViews: null,
    lastLikes: null,
    lastComments: null,
    commentCount: 0,
    unreadComments: 0,
    intervalInDays: null,
    ...overrides,
  } as CalendarItemPost;
}

function baseProps(overrides?: Partial<CalendarItemProps>): CalendarItemProps {
  return {
    date: dayjs('2024-01-15'),
    isBeforeNow: false,
    editPost: vi.fn(),
    duplicatePost: vi.fn(),
    changeColor: vi.fn(),
    copyDebugJson: undefined,
    deletePost: vi.fn(),
    statistics: vi.fn(),
    missingRelease: undefined,
    openPostDetail: vi.fn(),
    integrations: [],
    state: 'PUBLISHED',
    display: 'day',
    showTime: false,
    post: basePost(),
    ...overrides,
  };
}

describe('CalendarItem card layout (C2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    permissionState.resolved = true;
    permissionState.canUpdatePosts = true;
    calendarState.pauseStatus = null;
    calendarState.timezone = undefined;
    calendarState.userTimezone = undefined;
  });

  describe('post with content and stats', () => {
    const statsPost = () =>
      basePost({ lastViews: 1500, lastLikes: 250, lastComments: 42 });

    it('renders identity row, content text, and stats footer as separate elements', () => {
      const { container } = render(
        <CalendarItem {...baseProps()} post={statsPost()} />
      );

      expect(screen.getByText('Published')).toBeTruthy();

      // Identity row: channel name; no profile → no handle segment, and never
      // a literal '@username' placeholder.
      expect(screen.getByText('X')).toBeTruthy();
      expect(screen.queryByText('@username')).toBeNull();

      // Content text
      const content = screen.getByText('Hello card content');
      expect(content).toBeTruthy();

      // Stats footer
      const views = screen.getByText('1.5K');
      const likes = screen.getByText('250');
      const comments = screen.getByText('42');
      expect(views).toBeTruthy();
      expect(likes).toBeTruthy();
      expect(comments).toBeTruthy();

      // Content and stats are distinct DOM elements — neither contains the other.
      const statsFooter = views.closest('span')!.parentElement!;
      expect(statsFooter.contains(content)).toBe(false);
      expect(content.contains(views)).toBe(false);
    });

    it('content element is in normal flow — no absolute positioning class', () => {
      render(<CalendarItem {...baseProps()} post={statsPost()} />);

      const content = screen.getByText('Hello card content');
      expect(content.className.split(/\s+/)).not.toContain('absolute');
    });

    it('stats footer renders when metrics exist', () => {
      const { container } = render(
        <CalendarItem {...baseProps()} post={statsPost()} />
      );

      expect(container.querySelector('span[title="Views"]')).toBeTruthy();
      expect(container.querySelector('span[title="Likes"]')).toBeTruthy();
      expect(container.querySelector('span[title="Replies"]')).toBeTruthy();
    });

    it('does not put aria-label on the generic metric span (a11y)', () => {
      const { container } = render(
        <CalendarItem {...baseProps()} post={statsPost()} />
      );

      // A bare <span> is generic, whose role prohibits aria-label
      // (axe: aria-prohibited-attr). The metric name must be real text instead.
      for (const title of ['Views', 'Likes', 'Replies']) {
        const metric = container.querySelector(`span[title="${title}"]`)!;
        expect(metric).toBeTruthy();
        expect(metric.getAttribute('aria-label')).toBeNull();
        expect(metric.textContent).toContain(title);
      }
    });
  });

  it('shows the client time and the exact user time under an override', () => {
    window.localStorage.setItem('isUS', 'US');
    calendarState.timezone = 'Australia/Sydney';
    calendarState.userTimezone = 'Asia/Manila';
    render(
      <CalendarItem
        {...baseProps({ showTime: true })}
        post={basePost({ publishDate: new Date('2026-12-06T22:00:00.000Z') })}
      />
    );

    expect(screen.getByText('09:00 AM')).toBeTruthy();
    expect(screen.getByText('06:00 AM your time')).toBeTruthy();
  });

  describe('mini post identity', () => {
    it('renders the channel handle from integration.profile', () => {
      render(
        <CalendarItem
          {...baseProps()}
          post={basePost({
            integration: {
              id: 'int-1',
              providerIdentifier: 'x',
              picture: '/x.jpg',
              name: 'X',
              profile: 'maya.solstice',
            } as Integration,
          })}
        />
      );

      expect(screen.getByText('@maya.solstice')).toBeTruthy();
    });

    it('keeps an already-prefixed handle as-is', () => {
      render(
        <CalendarItem
          {...baseProps()}
          post={basePost({
            integration: {
              id: 'int-1',
              providerIdentifier: 'x',
              picture: '/x.jpg',
              name: 'X',
              profile: '@maya',
            } as Integration,
          })}
        />
      );

      expect(screen.getByText('@maya')).toBeTruthy();
    });

    it('shows page-style profiles (display names with spaces) without a prefix', () => {
      render(
        <CalendarItem
          {...baseProps()}
          post={basePost({
            integration: {
              id: 'int-1',
              providerIdentifier: 'facebook',
              picture: '/fb.jpg',
              name: 'Solstice Community',
              profile: 'Solstice Base Camp',
            } as Integration,
          })}
        />
      );

      expect(screen.getByText('Solstice Base Camp')).toBeTruthy();
      expect(screen.queryByText('@Solstice Base Camp')).toBeNull();
    });

    it('hides the handle row segment when the integration has no profile', () => {
      const { container } = render(
        <CalendarItem {...baseProps()} post={basePost()} />
      );

      // basePost's integration carries no profile — only the channel name
      // renders; no handle segment (and no placeholder) appears.
      expect(screen.getByText('X')).toBeTruthy();
      expect(screen.queryByText(/^@/)).toBeNull();
      expect(
        container.querySelector('.text-textColor\\/60')
      ).toBeNull();
    });
  });

  describe('media thumb', () => {
    it('renders the media strip with a +N badge for extra items', () => {
      const { container } = render(
        <CalendarItem
          {...baseProps()}
          post={basePost({ thumb: { path: '/m.jpg', count: 3 } })}
        />
      );

      expect(container.querySelector('img[alt="Media preview"]')).toBeTruthy();
      expect(screen.getByText('+2')).toBeTruthy();
    });

    it('renders no media strip without a thumb', () => {
      const { container } = render(
        <CalendarItem {...baseProps()} post={basePost({ thumb: null })} />
      );

      expect(container.querySelector('img[alt="Media preview"]')).toBeNull();
    });
  });

  describe('post actions', () => {
    it('does not offer the unsupported public preview route', () => {
      const props = baseProps({
        state: 'DRAFT',
        post: basePost({ state: 'DRAFT' }),
      });
      render(<CalendarItem {...props} />);

      fireEvent.click(screen.getByRole('button', { name: 'Post actions' }));

      expect(screen.queryByRole('menuitem', { name: 'Preview post' })).toBeNull();
      const edit = screen.getByRole('menuitem', { name: 'Edit post' });
      expect(screen.getByRole('menuitem', { name: 'Duplicate post' })).toBeTruthy();
      expect(screen.getByRole('menuitem', { name: 'Statistics' })).toBeTruthy();
      expect(screen.getByRole('menuitem', { name: 'Delete post' })).toBeTruthy();

      fireEvent.click(edit);
      expect(props.editPost).toHaveBeenCalledOnce();
    });

    it('offers only the safe published actions, never the public preview', () => {
      const props = baseProps({
        state: 'PUBLISHED',
        post: basePost({ state: 'PUBLISHED' }),
      });
      render(<CalendarItem {...props} />);

      fireEvent.click(screen.getByRole('button', { name: 'Post actions' }));

      expect(screen.queryByRole('menuitem', { name: 'Preview post' })).toBeNull();
      expect(screen.queryByRole('menuitem', { name: 'Edit post' })).toBeNull();
      expect(
        screen.getByRole('menuitem', { name: 'Duplicate as new post' })
      ).toBeTruthy();
      expect(screen.getByRole('menuitem', { name: 'View on X' })).toBeTruthy();
      expect(screen.getByRole('menuitem', { name: 'Statistics' })).toBeTruthy();
      expect(
        screen.getByRole('menuitem', { name: 'Remove from Postmill only' })
      ).toBeTruthy();
    });

    it('offers a keyboard-operable View Post action that opens the post detail', () => {
      const openPostDetail = vi.fn();
      render(<CalendarItem {...baseProps({ openPostDetail })} />);

      fireEvent.click(screen.getByRole('button', { name: 'Post actions' }));

      // The menu item is a native button, so Enter and Space activate it.
      const details = screen.getByRole('menuitem', { name: 'View Post' });
      expect(details.tagName).toBe('BUTTON');
      expect((details as HTMLButtonElement).type).toBe('button');
      // Opening the menu moves keyboard focus straight to the detail action.
      expect(document.activeElement).toBe(details);

      fireEvent.click(details);
      expect(openPostDetail).toHaveBeenCalledOnce();
    });

    it('keeps nested card actions from opening the post detail', async () => {
      const retryPost = vi.fn().mockResolvedValue(undefined);
      const openPostDetail = vi.fn();
      render(
        <CalendarItem
          {...baseProps({ state: 'ERROR', retryPost, openPostDetail })}
          post={basePost({ state: 'ERROR', error: 'Facebook was disconnected' })}
        />
      );

      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

      await waitFor(() => expect(retryPost).toHaveBeenCalledOnce());
      expect(openPostDetail).not.toHaveBeenCalled();
    });

    it('keeps the published-card duplicate action from opening the post detail', () => {
      const duplicatePost = vi.fn();
      const openPostDetail = vi.fn();
      render(
        <CalendarItem {...baseProps({ duplicatePost, openPostDetail })} />
      );

      fireEvent.click(screen.getByRole('button', { name: 'Duplicate' }));

      expect(duplicatePost).toHaveBeenCalledOnce();
      expect(openPostDetail).not.toHaveBeenCalled();
    });
  });

  describe('draft post', () => {
    it.each(['day', 'week', 'month'] as const)(
      'shows a persistent label and dashed outline in %s view',
      (display) => {
        const { container } = render(
          <CalendarItem
            {...baseProps({ state: 'DRAFT', display })}
            post={basePost({ state: 'DRAFT' })}
          />
        );

        expect(screen.getByText('Draft')).toBeTruthy();
        expect(container.querySelector('.group')!.className).toContain(
          'border-dashed'
        );
      }
    );

    it('renders a channel-less draft without an undefined platform icon', () => {
      const { container } = render(
        <CalendarItem
          {...baseProps({ state: 'DRAFT' })}
          post={basePost({ state: 'DRAFT', integration: null })}
        />
      );

      expect(screen.getAllByText('No channel').length).toBeGreaterThan(0);
      expect(container.querySelector('img[src*="undefined"]')).toBeNull();
    });

    it('does not add draft decoration to a scheduled post', () => {
      const { container } = render(
        <CalendarItem
          {...baseProps({ state: 'QUEUE' })}
          post={basePost({ state: 'QUEUE' })}
        />
      );

      expect(screen.queryByText('Draft')).toBeNull();
      expect(container.querySelector('.group')!.className).not.toContain(
        'border-dashed'
      );
    });
  });

  it('aggregates unread replies across grouped channels', () => {
    const first = basePost({ unreadComments: 0 });
    const second = basePost({
      id: 'post-2',
      unreadComments: 3,
      integration: {
        id: 'int-2',
        providerIdentifier: 'facebook',
        picture: '/fb.jpg',
        name: 'Facebook',
      } as Integration,
    });
    const card = createCalendarCard(first, [first, second]);
    const { container } = render(
      <CalendarItem {...baseProps()} post={first} card={card} />
    );

    const badge = container.querySelector(
      '[data-tooltip-content="3 unread reply"]'
    );
    expect(badge).toBeTruthy();
    expect(badge!.textContent).toBe('3');
  });

  describe('failed post', () => {
    it('carries the error message in the failed status dot tooltip', () => {
      const { container } = render(
        <CalendarItem
          {...baseProps({ state: 'ERROR' })}
          post={basePost({ state: 'ERROR', error: 'boom' })}
        />
      );

      const dot = container.querySelector('[data-tooltip-content="boom"]');
      expect(dot).toBeTruthy();
      expect(dot!.className).toContain('bg-red-500');
    });

    it('uses the failed channel for grouped error display and reconnect state', () => {
      const published = basePost({
        id: 'published-post',
        state: 'PUBLISHED',
        integration: {
          id: 'published-channel',
          providerIdentifier: 'instagram',
          name: 'Instagram',
        } as Integration,
      });
      const failed = basePost({
        id: 'failed-post',
        state: 'ERROR',
        error: 'Facebook token expired',
        integration: {
          id: 'failed-channel',
          providerIdentifier: 'facebook',
          name: 'Facebook',
          refreshNeeded: true,
        } as Integration,
      });
      const card = createCalendarCard(published, [published, failed]);

      render(
        <CalendarItem
          {...baseProps({
            state: 'ERROR',
            integrations: [
              { id: 'failed-channel', refreshNeeded: true } as any,
            ],
          })}
          post={published}
          card={card}
        />
      );

      expect(screen.getByText('Facebook token expired')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Reconnect' })).toBeTruthy();
    });
  });

  describe('imported post', () => {
    it('shows the origin marker and only non-destructive actions', () => {
      const editTags = vi.fn();
      render(
        <CalendarItem
          {...baseProps({ editTags })}
          post={basePost({ creationMethod: 'IMPORT' })}
        />
      );

      expect(screen.getByTestId('creation-method-badge')).toBeTruthy();
      fireEvent.click(screen.getByLabelText('Post actions'));
      expect(screen.getByText('Edit tags')).toBeTruthy();
      expect(screen.getByText('Duplicate as new post')).toBeTruthy();
      expect(screen.queryByText('Preview post')).toBeNull();
      expect(screen.getByText('Statistics')).toBeTruthy();
      expect(screen.queryByText('Edit post')).toBeNull();
      expect(screen.queryByText('Delete post')).toBeNull();
      expect(screen.queryByText('Change color')).toBeNull();
    });
  });

  describe('state-specific safe actions', () => {
    it.each(['day', 'week', 'month'] as const)(
      'does not allow dragging a published card in %s view',
      (display) => {
        render(<CalendarItem {...baseProps({ display })} />);
        expect(dragState.options.canDrag()).toBe(false);
      }
    );

    it('keeps non-published cards draggable', () => {
      render(
        <CalendarItem
          {...baseProps({ state: 'QUEUE' })}
          post={basePost({ state: 'QUEUE' })}
        />
      );
      expect(dragState.options.canDrag()).toBe(true);
    });

    it.each([-3, 0])(
      'does not mark a stored interval of %i days as recurring',
      (intervalInDays) => {
        render(
          <CalendarItem
            {...baseProps({ state: 'QUEUE' })}
            post={basePost({ state: 'QUEUE', intervalInDays })}
          />
        );

        expect(dragState.options.item.interval).toBe(false);
      }
    );

    it('keeps a positive interval marked as recurring', () => {
      render(
        <CalendarItem
          {...baseProps({ state: 'QUEUE' })}
          post={basePost({ state: 'QUEUE', intervalInDays: 7 })}
        />
      );

      expect(dragState.options.item.interval).toBe(true);
    });

    it('shows the published label, fade, lock explanation, and safe platform link', () => {
      render(<CalendarItem {...baseProps()} />);

      expect(screen.getByText('Published')).toBeTruthy();
      expect(screen.getByText("Already published. It can't be moved.")).toBeTruthy();
      expect(screen.getByRole('link', { name: 'View on X' }).getAttribute('href')).toBe(
        'https://x.com/status/123'
      );
      expect(screen.getByText('Hello card content').parentElement!.className).toContain(
        'opacity-75'
      );
    });

    it.each([undefined, 'missing', 'javascript:alert(1)'])(
      'hides the platform link for unsafe or missing release URL %s',
      (releaseURL) => {
        render(
          <CalendarItem {...baseProps()} post={basePost({ releaseURL })} />
        );
        expect(screen.queryByRole('link', { name: 'View on X' })).toBeNull();
      }
    );

    it('renders one valid link per destination for a comma-joined release URL', () => {
      const releaseURL =
        'https://www.reddit.com/r/selfhosted/comments/aaa/post/,https://www.reddit.com/r/webdev/comments/bbb/post/';
      render(
        <CalendarItem
          {...baseProps()}
          post={basePost({
            releaseURL,
            integration: {
              id: 'int-1',
              providerIdentifier: 'reddit',
              picture: '/reddit.jpg',
              name: 'Reddit',
            } as Integration,
          })}
        />
      );

      const links = screen.getAllByRole('link', { name: /View on Reddit/ });
      expect(links.map((link) => link.getAttribute('href'))).toEqual([
        'https://www.reddit.com/r/selfhosted/comments/aaa/post/',
        'https://www.reddit.com/r/webdev/comments/bbb/post/',
      ]);
      expect(links.map((link) => link.textContent)).toEqual([
        'View on Reddit (r/selfhosted)',
        'View on Reddit (r/webdev)',
      ]);
    });

    it('numbers per-destination links for a multi-channel Farcaster post', () => {
      const releaseURL =
        'https://warpcast.com/alice/0xaaa,https://warpcast.com/alice/0xbbb';
      render(
        <CalendarItem
          {...baseProps()}
          post={basePost({
            releaseURL,
            integration: {
              id: 'int-1',
              providerIdentifier: 'wrapcast',
              picture: '/wrapcast.jpg',
              name: 'Farcaster',
            } as Integration,
          })}
        />
      );

      const links = screen.getAllByRole('link', { name: /View on Wrapcast/ });
      expect(links.map((link) => link.getAttribute('href'))).toEqual([
        'https://warpcast.com/alice/0xaaa',
        'https://warpcast.com/alice/0xbbb',
      ]);
      expect(links.map((link) => link.textContent)).toEqual([
        'View on Wrapcast (1)',
        'View on Wrapcast (2)',
      ]);
    });

    it('offers duplicate and Postmill-only removal instead of full editing', () => {
      render(<CalendarItem {...baseProps()} />);
      fireEvent.click(screen.getByLabelText('Post actions'));

      expect(screen.queryByText('Edit post')).toBeNull();
      expect(screen.getByText('Duplicate as new post')).toBeTruthy();
      expect(screen.getByText('Remove from Postmill only')).toBeTruthy();
    });

    it('retries a failed post from the card', async () => {
      const retryPost = vi.fn().mockResolvedValue(undefined);
      render(
        <CalendarItem
          {...baseProps({ state: 'ERROR', retryPost })}
          post={basePost({ state: 'ERROR', error: 'Facebook was disconnected' })}
        />
      );

      expect(screen.getByText('Facebook was disconnected')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(retryPost).toHaveBeenCalledTimes(1));
    });

    it('hides Retry without posts:update while keeping the error and Reconnect', () => {
      permissionState.canUpdatePosts = false;
      render(
        <CalendarItem
          {...baseProps({
            state: 'ERROR',
            retryPost: vi.fn(),
            reconnectChannel: vi.fn(),
            integrations: [],
          })}
          post={basePost({
            state: 'ERROR',
            error: 'Facebook was disconnected',
            integration: {
              id: 'int-1',
              providerIdentifier: 'x',
              picture: '/x.jpg',
              name: 'X',
              refreshNeeded: true,
            } as any,
          })}
        />
      );

      expect(screen.getByText('Facebook was disconnected')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Reconnect' })).toBeTruthy();
    });

    it('shows reconnect only when the channel needs authentication', async () => {
      const reconnectChannel = vi.fn().mockResolvedValue(undefined);
      const { rerender } = render(
        <CalendarItem
          {...baseProps({ state: 'ERROR', reconnectChannel, integrations: [] })}
          post={basePost({ state: 'ERROR' })}
        />
      );
      expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull();

      rerender(
        <CalendarItem
          {...baseProps({
            state: 'ERROR',
            reconnectChannel,
            integrations: [{ id: 'int-1', refreshNeeded: true } as any],
          })}
          post={basePost({ state: 'ERROR' })}
        />
      );
      fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
      await waitFor(() => expect(reconnectChannel).toHaveBeenCalledTimes(1));
    });

    it('offers a date action for a missed draft even when the cell prop is false', () => {
      const editPost = vi.fn();
      render(
        <CalendarItem
          {...baseProps({ state: 'DRAFT', isBeforeNow: false, editPost })}
          post={basePost({ state: 'DRAFT', publishDate: new Date('2020-01-01') })}
        />
      );

      expect(screen.getByText('Never posted · pick a new date')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Pick a new date' }));
      expect(editPost).toHaveBeenCalledTimes(1);
    });
  });

  describe('post without stats', () => {
    it('does not render the stats footer (card stays compact)', () => {
      const { container } = render(
        <CalendarItem
          {...baseProps()}
          post={basePost({
            lastViews: null,
            lastLikes: null,
            lastComments: null,
            commentCount: 0,
          })}
        />
      );

      expect(container.querySelector('span[title="Views"]')).toBeNull();
      expect(container.querySelector('span[title="Likes"]')).toBeNull();
      expect(container.querySelector('span[title="Replies"]')).toBeNull();

      // Content still renders in normal flow
      const content = screen.getByText('Hello card content');
      expect(content).toBeTruthy();
      expect(content.className.split(/\s+/)).not.toContain('absolute');
    });
  });

  describe('clear card identity and status', () => {
    it.each([
      ['PUBLISHED', undefined, null, 'Published'],
      ['QUEUE', undefined, null, 'Scheduled'],
      ['PUBLISHING', undefined, null, 'Publishing'],
      ['ERROR', undefined, null, 'Failed'],
      ['DRAFT', undefined, null, 'Draft'],
      ['DRAFT', 'pending', 'camp-1', 'In review'],
      ['DRAFT', 'pending', null, 'Draft'],
    ] as const)(
      'shows the %s status without hovering',
      (state, approvalStatus, campaignId, label) => {
        const post = basePost({ state, approvalStatus, campaignId });
        render(
          <CalendarItem
            {...baseProps({ state })}
            post={post}
            card={createCalendarCard(post)}
          />
        );

        expect(screen.getByText(label)).toBeTruthy();
      }
    );

    it('uses a dashed border for drafts', () => {
      const post = basePost({ state: 'DRAFT' });
      const { container } = render(
        <CalendarItem
          {...baseProps({ state: 'DRAFT' })}
          post={post}
          card={createCalendarCard(post)}
        />
      );

      expect(container.firstElementChild!.className).toContain('border-dashed');
    });

    it('renders stacked platform icons, names, channel count, and per-channel tooltips', () => {
      const first = basePost({
        id: 'one',
        integration: { id: 'one', providerIdentifier: 'instagram', name: 'Instagram account' } as Integration,
      });
      const second = basePost({
        id: 'two',
        integration: { id: 'two', providerIdentifier: 'facebook', name: 'Facebook account' } as Integration,
      });
      const third = basePost({
        id: 'three',
        integration: { id: 'three', providerIdentifier: 'tiktok', name: 'TikTok account' } as Integration,
      });
      const card = createCalendarCard(first, [first, second, third]);
      const { container } = render(
        <CalendarItem
          {...baseProps()}
          post={first}
          card={card}
          platformNames={{
            instagram: 'Instagram',
            facebook: 'Facebook',
            tiktok: 'TikTok',
          }}
        />
      );

      expect(screen.getByText('Instagram, Facebook, TikTok')).toBeTruthy();
      expect(screen.getByText('3 channels')).toBeTruthy();
      expect(
        container.querySelector('[data-tooltip-content="Instagram: Published"]')
      ).toBeTruthy();
      expect(
        container.querySelector('[data-tooltip-content="Facebook: Published"]')
      ).toBeTruthy();
      expect(
        container.querySelector('[data-tooltip-content="TikTok: Published"]')
      ).toBeTruthy();
    });

    it('renders the campaign bar and campaign name separately from the heading colour', () => {
      const post = basePost({ campaignColor: '#0091ff' });
      const { container } = render(
        <CalendarItem
          {...baseProps()}
          post={post}
          campaignName="Weekend cookie drop"
        />
      );

      expect(screen.getByText('Weekend cookie drop')).toBeTruthy();
      // The strip is decorative — a bare div cannot be named (aria-prohibited-attr).
      const bar = container.querySelector(
        '[data-testid="campaign-color-bar"]'
      ) as HTMLElement;
      expect(bar.getAttribute('aria-hidden')).toBe('true');
      expect(bar.style.backgroundColor).toBe('rgb(0, 145, 255)');
    });
  });

  describe('paused state', () => {
    it('labels a queued card as paused without changing published cards', () => {
      calendarState.pauseStatus = { paused: true };
      const { rerender } = render(
        <CalendarItem
          {...baseProps({ state: 'QUEUE' })}
          post={basePost({ state: 'QUEUE' })}
        />
      );
      expect(screen.getByText('Paused')).toBeTruthy();

      rerender(
        <CalendarItem
          {...baseProps({ state: 'PUBLISHED' })}
          post={basePost({ state: 'PUBLISHED' })}
        />
      );
      expect(screen.queryByText('Paused')).toBeNull();
    });

    it('keeps a missed queued card labelled after the organization resumes', () => {
      calendarState.pauseStatus = { paused: false };
      render(
        <CalendarItem
          {...baseProps({ state: 'QUEUE' })}
          post={basePost({ state: 'QUEUE', pausedAt: new Date() })}
        />
      );

      expect(screen.getByText('Paused')).toBeTruthy();
    });

    it('keeps a future repeat paused after the original publishes', () => {
      calendarState.pauseStatus = { paused: true };
      render(
        <CalendarItem
          {...baseProps()}
          post={basePost({
            publishDate: new Date(Date.now() + 7 * 86400000),
            intervalInDays: 7,
          })}
        />
      );

      expect(screen.getByText('Scheduled')).toBeTruthy();
      expect(screen.getByText('Paused')).toBeTruthy();
    });

    it('does not call a future repeat already published', () => {
      calendarState.pauseStatus = { paused: false };
      const { container } = render(
        <CalendarItem
          {...baseProps()}
          post={basePost({
            publishDate: new Date(Date.now() + 7 * 86400000),
            intervalInDays: 7,
          })}
        />
      );

      expect(screen.getByText('Scheduled')).toBeTruthy();
      expect(
        screen.queryByText("Already published. It can't be moved.")
      ).toBeNull();
      expect(container.innerHTML).not.toContain('opacity-75');
    });
  });

  describe('heading colour precedence', () => {
    const tags = [
      { tag: { id: 'tag-1', name: 'Launch', color: '#30a46c' } },
    ] as CalendarItemPost['tags'];

    const renderedHeaderColor = (post: CalendarItemPost) => {
      const { container } = render(
        <CalendarItem {...baseProps()} post={post} />
      );
      const status = container.querySelector('[data-tooltip-content="Published"]');
      return (status!.closest('.bg-btnPrimary') as HTMLElement).style
        .backgroundColor;
    };

    it('keeps the post colour ahead of campaign and tag colours', () => {
      expect(
        renderedHeaderColor(
          basePost({
            color: '#e5484d',
            campaignColor: '#0091ff',
            tags,
          })
        )
      ).toBe('rgb(229, 72, 77)');
    });

    it('uses the campaign colour ahead of the first tag colour', () => {
      expect(
        renderedHeaderColor(basePost({ campaignColor: '#0091ff', tags }))
      ).toBe('rgb(0, 145, 255)');
    });

    it('falls back to the first tag colour when post and campaign colours are absent', () => {
      expect(renderedHeaderColor(basePost({ tags }))).toBe(
        'rgb(48, 164, 108)'
      );
    });
  });
});


describe('CalendarItem deletion actions', () => {
  it('keeps remote and Postmill-only actions distinct', () => {
    const deletePost = vi.fn();
    const deletePostFromPlatforms = vi.fn();
    render(<CalendarItem {...baseProps({ deletePost, deletePostFromPlatforms })} />);

    fireEvent.click(screen.getByLabelText('Post actions'));
    fireEvent.click(screen.getByText('Delete from platforms too'));
    expect(deletePostFromPlatforms).toHaveBeenCalledTimes(1);
    expect(deletePost).not.toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText('Post actions'));
    fireEvent.click(screen.getByText('Remove from Postmill only'));
    expect(deletePost).toHaveBeenCalledTimes(1);
  });

  it('hides deletion actions when permission callbacks are unavailable', () => {
    render(<CalendarItem {...baseProps({ deletePost: undefined, deletePostFromPlatforms: undefined })} />);

    fireEvent.click(screen.getByLabelText('Post actions'));
    expect(screen.queryByText('Delete from platforms too')).toBeNull();
    expect(screen.queryByText('Remove from Postmill only')).toBeNull();
  });
});
