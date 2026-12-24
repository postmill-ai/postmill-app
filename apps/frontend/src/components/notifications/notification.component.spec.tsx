import { render, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import dayjs from 'dayjs';
import 'dayjs/locale/de';
import i18next from 'i18next';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? _key,
}));

// Response every `fetch()` in the component resolves to; swapped per test.
let mockResponse: any;

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn().mockImplementation(() => Promise.resolve(mockResponse)),
}));

// Minimal useSWR: actually runs the fetcher and, like real SWR, keeps the last good
// data when a revalidation rejects.
vi.mock('swr', () => ({
  // Named `use…` so react-hooks/rules-of-hooks treats the body as a hook; a
  // function expression so the mock factory stays self-contained (vi.mock is
  // hoisted above module scope).
  default: function useMockSwr(key: string, fetcher: any) {
    const [state, setState] = React.useState<{
      data?: any;
      error?: any;
      isLoading: boolean;
    }>({ isLoading: true });
    React.useEffect(() => {
      let cancelled = false;
      Promise.resolve(fetcher(key)).then(
        (data) => !cancelled && setState({ data, isLoading: false }),
        (error) =>
          !cancelled &&
          setState((prev) => ({ data: prev.data, error, isLoading: false }))
      );
      return () => {
        cancelled = true;
      };
    }, [key, fetcher]);
    return { ...state, mutate: vi.fn() };
  },
  useSWRConfig: () => ({ mutate: vi.fn() }),
}));

vi.mock('@uidotdev/usehooks', () => ({
  useClickAway: () => ({ current: null as null }),
}));

vi.mock('@postmill-ai/frontend/components/layout/loading', () => ({
  default: () => <div data-testid="loading" />,
}));

vi.mock('@postmill-ai/frontend/components/shared/safe-content', () => ({
  SafeContent: ({ content }: any) => <div>{content}</div>,
}));

import NotificationComponent, {
  NotificationOpenComponent,
  NotificationRow,
} from './notification.component';

const throttled = {
  ok: false,
  status: 429,
  json: () =>
    Promise.resolve({
      statusCode: 429,
      message: 'ThrottlerException: Too Many Requests',
    }),
};

describe('NotificationRow action visibility (KAN-1135)', () => {
  const unread = {
    id: 'n1',
    type: 'post_published',
    title: 'Published',
    content: 'Your post went out',
    createdAt: new Date().toISOString(),
    readAt: null as null,
  };

  it('reveals Read and Delete for keyboard focus and hover-less (touch) devices', () => {
    render(
      <NotificationRow
        notification={unread}
        onMarkRead={vi.fn()}
        onDelete={vi.fn()}
      />
    );

    const read = screen.getByRole('button', { name: 'Read' });
    const del = screen.getByRole('button', { name: 'Delete' });
    const actions = read.parentElement as HTMLElement;

    // The actions stay tabbable, so focus can land on them while the row is not
    // hovered; the row must reveal them for that focus as well as on touch.
    read.focus();
    expect(document.activeElement).toBe(read);
    expect(actions.className).toContain('group-focus-within:opacity-100');
    expect(actions.className).toContain('[@media(hover:none)]:opacity-100');

    // A visible focus indicator is required now that the controls are shown.
    expect(read.className).toContain('focus-visible:ring-2');
    expect(del.className).toContain('focus-visible:ring-2');
  });
});

describe('NotificationComponent unread badge (C4)', () => {
  beforeEach(() => {
    mockResponse = undefined;
  });

  it('renders the unread count on a healthy response', async () => {
    mockResponse = { ok: true, status: 200, json: () => Promise.resolve({ total: 5 }) };

    render(<NotificationComponent />);

    await waitFor(() => {
      expect(screen.getByText('5')).toBeDefined();
    });
  });

  it('does not render a badge from a throttled response body', async () => {
    // `{"statusCode":429}` has no `total`; without the res.ok guard the badge would be
    // driven by whatever that body happens to contain.
    mockResponse = throttled;

    const { container } = render(<NotificationComponent />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Notifications' })).toBeDefined();
    });
    expect(container.querySelector('span.bg-badge')).toBeNull();
  });
});

describe('NotificationOpenComponent list (C4)', () => {
  it('renders the list on a healthy response', async () => {
    mockResponse = {
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          notifications: [
            {
              id: 'n1',
              type: 'post_published',
              title: 'Published',
              content: 'Your post went out',
              createdAt: new Date().toISOString(),
              readAt: null,
            },
          ],
        }),
    };

    render(<NotificationOpenComponent onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Your post went out')).toBeDefined();
    });
  });

  it('survives a throttled response instead of throwing on the missing array', async () => {
    // Pre-fix the 429 body was parsed as data, so `data.notifications.length` threw and
    // took the whole panel down.
    mockResponse = throttled;

    render(<NotificationOpenComponent onClose={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('No notifications')).toBeDefined();
    });
    // "Mark all read" is only meaningful with real data — it must stay hidden.
    expect(screen.queryByText('Mark all read')).toBeNull();
  });

  it('links to the full /notifications manager page from the footer', async () => {
    mockResponse = {
      ok: true,
      status: 200,
      json: () => Promise.resolve({ notifications: [] }),
    };

    render(<NotificationOpenComponent onClose={vi.fn()} />);

    await waitFor(() => {
      const link = screen.getByText('View all notifications');
      expect(link.getAttribute('href')).toBe('/notifications');
    });
    // The preferences link stays put.
    expect(screen.getByText('Notification preferences').getAttribute('href')).toBe(
      '/user/me/notifications'
    );
  });
});

describe('NotificationRow full date localization', () => {
  const originalLanguage = i18next.resolvedLanguage;

  beforeEach(() => {
    // The component must not depend on the global Dayjs locale, which the app
    // only sets when the calendar has been visited.
    dayjs.locale('en');
    i18next.resolvedLanguage = 'de';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-09T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    dayjs.locale('en');
    i18next.resolvedLanguage = originalLanguage;
  });

  it('renders the full date for old notifications in the selected UI language', () => {
    render(
      <NotificationRow
        notification={{
          id: 'n1',
          type: 'post_published',
          content: 'Your post went out',
          createdAt: '2026-03-07T12:00:00Z',
        }}
        onMarkRead={vi.fn()}
        onDelete={vi.fn()}
      />
    );

    expect(screen.getByText(/7\. März 2026/)).toBeTruthy();
    expect(screen.queryByText(/Mar 7, 2026/)).toBeNull();
    expect(dayjs.locale()).toBe('en');
  });
});

describe('NotificationRow relative time localization', () => {
  const originalLanguage = i18next.resolvedLanguage;

  beforeEach(() => {
    // The component must not depend on the global Dayjs locale, which the app
    // only sets when the calendar has been visited.
    dayjs.locale('en');
    i18next.resolvedLanguage = 'de';
  });

  afterEach(() => {
    dayjs.locale('en');
    i18next.resolvedLanguage = originalLanguage;
  });

  it('renders relative time in the selected UI language', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-09T12:00:00Z'));

    try {
      render(
        <NotificationRow
          notification={{
            id: 'n1',
            type: 'post_published',
            content: 'Your post went out',
            createdAt: '2026-03-09T11:55:00Z',
          }}
          onMarkRead={vi.fn()}
          onDelete={vi.fn()}
        />
      );

      expect(screen.getByText('vor 5 Minuten')).toBeTruthy();
      expect(dayjs.locale()).toBe('en');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('NotificationRow content escaping (KAN-1539)', () => {
  it('renders injected markup as literal text with no elements', () => {
    const notification = {
      id: 'n1',
      type: 'post_published',
      title: 'Published',
      content:
        'Your post on <img src="https://attacker.example/p"> was published. <a href="https://evil.example">Reconnect</a> <strong>Acme<br>',
      link: null as null,
      metadata: null as null,
      createdAt: new Date().toISOString(),
      readAt: null as null,
    };

    const { container } = render(
      <NotificationRow
        notification={notification}
        onMarkRead={vi.fn()}
        onDelete={vi.fn()}
      />
    );

    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('a')).toBeNull();
    expect(container.querySelector('strong')).toBeNull();
    expect(container.querySelector('br')).toBeNull();
    expect(container.textContent).toContain(
      '<img src="https://attacker.example/p">'
    );
    expect(container.textContent).toContain(
      '<a href="https://evil.example">Reconnect</a>'
    );
    expect(container.textContent).toContain('<strong>Acme<br>');
  });

  it('decodes stored HTML entities without recreating markup', () => {
    const notification = {
      id: 'n2',
      type: 'analytics_anomaly',
      title: 'Analytics alert',
      content: 'likely driven by "Fish &amp; chips&nbsp;day &lt;3"',
      link: null as null,
      metadata: null as null,
      createdAt: new Date().toISOString(),
      readAt: null as null,
    };

    const { container } = render(
      <NotificationRow
        notification={notification}
        onMarkRead={vi.fn()}
        onDelete={vi.fn()}
      />
    );

    expect(container.textContent).toContain(
      'likely driven by "Fish & chips day <3"'
    );
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('a')).toBeNull();
  });
});

describe('NotificationRow URL linkification (KAN-2626)', () => {
  const renderContent = (content: string, link: string | null = null) =>
    render(
      <NotificationRow
        notification={{
          id: 'n1',
          type: 'announcements',
          title: 'Announcement',
          content,
          link,
          createdAt: new Date().toISOString(),
          readAt: null,
        }}
        onMarkRead={vi.fn()}
        onDelete={vi.fn()}
      />
    );

  it('links a broadcast URL in message-only content without a notification link', () => {
    const { container } = renderContent(
      'Maintenance starts at 10:00. Read the details at https://status.example.com/maintenance'
    );

    const link = screen.getByRole('link', {
      name: 'https://status.example.com/maintenance',
    });
    expect(link.getAttribute('href')).toBe(
      'https://status.example.com/maintenance'
    );
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(container.textContent).toContain('Maintenance starts at 10:00.');
  });

  it('decodes entities before linking and keeps trailing punctuation outside the anchor', () => {
    const { container } = renderContent(
      'See https://example.com/docs?a=1&amp;b=2, then https://example.com/faq.'
    );

    const links = screen.getAllByRole('link');
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      'https://example.com/docs?a=1&b=2',
      'https://example.com/faq',
    ]);
    expect(container.textContent).toContain(
      'See https://example.com/docs?a=1&b=2, then https://example.com/faq.'
    );
  });

  it('keeps non-http(s) schemes literal', () => {
    const { container } = renderContent(
      'Use javascript:alert(1), ftp://example.com/file, mailto:hi@example.com, or data:text/html,hi'
    );

    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).toContain('javascript:alert(1)');
    expect(container.textContent).toContain('ftp://example.com/file');
    expect(container.textContent).toContain('mailto:hi@example.com');
    expect(container.textContent).toContain('data:text/html,hi');
  });
});
