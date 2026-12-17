import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const h = vi.hoisted(() => ({
  params: {} as Record<string, string>,
  composerProps: undefined as any,
  fetch: vi.fn(),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (_k: string, d: string, vars?: Record<string, unknown>) =>
      vars ? d.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(vars[k])) : d,
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => ({
    get: (key: string) => h.params[key] ?? null,
  }),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => h.fetch,
}));

// Composer pulls in the whole launch store tree; stub it — this spec covers
// page-level zero-channel behavior, not the composer.
vi.mock('@postmill-ai/frontend/components/composer/composer', () => ({
  Composer: (props: any) => {
    h.composerProps = props;
    return <div data-testid="composer" />;
  },
}));

vi.mock('@postmill-ai/frontend/components/layout/loading', () => ({
  LoadingComponent: () => <div data-testid="loading" />,
}));

const mockAddChannel = vi.fn();
const mockTourRegistration = vi.fn();
vi.mock('@postmill-ai/frontend/components/guided-tour/registration', () => ({
  useGuidedTourRegistration: (registration: unknown) =>
    mockTourRegistration(registration),
}));
vi.mock(
  '@postmill-ai/frontend/components/launches/add.provider.component',
  () => ({
    useAddProvider: () => mockAddChannel,
  })
);

const mockPermissions = vi.fn();
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => mockPermissions(),
}));

const mockUseSWR = vi.fn();
vi.mock('swr', () => ({
  default: (...args: unknown[]) => mockUseSWR(...args),
}));

import CreatePostPage from './page';
import { shouldRetryReadError } from '@postmill-ai/frontend/components/shared/swr-read-retry';
import { saveGeneratorHandoff } from '@postmill-ai/frontend/components/launches/generator/generator.handoff';

function stubSWR({
  data = [],
  isLoading = false,
  media,
  isMediaLoading = false,
  mediaError,
  mediaMutate = vi.fn(),
}: {
  data?: unknown[];
  isLoading?: boolean;
  media?: unknown;
  isMediaLoading?: boolean;
  mediaError?: unknown;
  mediaMutate?: ReturnType<typeof vi.fn>;
} = {}) {
  mockUseSWR.mockImplementation((key: unknown) => {
    if (key === null) {
      return { data: undefined, isLoading: false, mutate: vi.fn() };
    }
    if (Array.isArray(key) && key[0] === 'composer-handoff-media') {
      return {
        data: media,
        error: mediaError,
        isLoading: isMediaLoading,
        mutate: mediaMutate,
      };
    }
    return { data, isLoading, mutate: vi.fn() };
  });
}

function handoffLoader() {
  const call = mockUseSWR.mock.calls.find(
    ([key]) => Array.isArray(key) && key[0] === 'composer-handoff-media'
  );
  return call?.[1] as (() => Promise<unknown>) | undefined;
}

function stubPermissions(over: any = {}) {
  mockPermissions.mockReturnValue({
    isResolved: true,
    hasPermission: () => true,
    ...over,
  });
}

describe('CreatePostPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    h.params = {};
    h.composerProps = undefined;
    stubPermissions();
  });

  it('renders the loading state while integrations load', () => {
    stubSWR({ isLoading: true });
    render(<CreatePostPage />);
    expect(screen.getByTestId('loading')).toBeTruthy();
  });

  it('renders the composer when channels exist', () => {
    stubSWR({ data: [{ id: 'int-1' }] });
    render(<CreatePostPage />);
    expect(screen.getByTestId('composer')).toBeTruthy();
    expect(mockTourRegistration).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: true })
    );
  });

  it('leaves the date unset when no calendar slot was supplied', () => {
    stubSWR({ data: [{ id: 'int-1' }] });
    render(<CreatePostPage />);
    expect(h.composerProps.date).toBeUndefined();
  });

  it('passes an explicitly supplied calendar date to the composer', () => {
    h.params = { date: '2030-01-02T10:30:00' };
    stubSWR({ data: [{ id: 'int-1' }] });
    render(<CreatePostPage />);
    expect(h.composerProps.date.format('YYYY-MM-DDTHH:mm:ss')).toBe(
      h.params.date
    );
  });

  it('shows malformed content encoding literally instead of crashing', () => {
    h.params = { content: '50% off' };
    stubSWR({ data: [{ id: 'int-1' }] });

    render(<CreatePostPage />);

    expect(screen.getByTestId('composer')).toBeTruthy();
    expect(h.composerProps.onlyValues).toEqual([
      { content: '50% off', id: 'new' },
    ]);
  });

  it('attaches the org files resolved from the image ids', () => {
    const stored = [
      { id: 'file-1', path: '/uploads/org/stored.png' },
      { id: 'file-2', path: '/uploads/org/stored-2.png' },
    ];
    h.params = {
      content: encodeURIComponent('H\nhello'),
      image: 'file-1,file-2',
    };
    stubSWR({ data: [{ id: 'int-1' }], media: stored });

    render(<CreatePostPage />);

    expect(h.composerProps.onlyValues).toEqual([
      {
        content: 'H\nhello',
        id: 'new',
        image: stored,
      },
    ]);
    expect(mockUseSWR).toHaveBeenCalledWith(
      ['composer-handoff-media', 'file-1,file-2'],
      expect.any(Function),
      expect.any(Object)
    );
  });

  it('resolves ids through the org-scoped lookup and drops ids it does not return', async () => {
    h.params = {
      content: encodeURIComponent('hello'),
      image:
        '[{"id":"evil","path":"https://evil.example/a.png"}],file-1',
    };
    h.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [
          { id: 'file-1', path: '/uploads/org/stored.png', name: 'stored.png' },
          { id: 'someone-else', path: 'https://evil.example/other.png' },
        ],
      }),
    });
    stubSWR({ data: [{ id: 'int-1' }] });

    render(<CreatePostPage />);

    const loader = handoffLoader();
    expect(loader).toBeTypeOf('function');
    await expect(loader!()).resolves.toEqual([
      { id: 'file-1', path: '/uploads/org/stored.png' },
    ]);
    expect(h.fetch).toHaveBeenCalledWith(
      `/files/by-ids?ids=${encodeURIComponent(h.params.image)}`
    );
  });

  it('throws a status-tagged error when the media lookup is not OK', async () => {
    h.params = { content: encodeURIComponent('hello'), image: 'file-1' };
    h.fetch.mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ message: 'unavailable' }),
    });
    stubSWR({ data: [{ id: 'int-1' }] });

    render(<CreatePostPage />);

    const loader = handoffLoader();
    expect(loader).toBeTypeOf('function');
    await expect(loader!()).rejects.toMatchObject({ status: 503 });
  });

  it('throws a status-tagged error when the media lookup returns malformed JSON', async () => {
    h.params = { content: encodeURIComponent('hello'), image: 'file-1' };
    h.fetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token');
      },
    });
    stubSWR({ data: [{ id: 'int-1' }] });

    render(<CreatePostPage />);

    const loader = handoffLoader();
    await expect(loader!()).rejects.toMatchObject({ status: 200 });
  });

  it('throws a status-tagged error when the media lookup body has no results array', async () => {
    h.params = { content: encodeURIComponent('hello'), image: 'file-1' };
    h.fetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ unexpected: true }),
    });
    stubSWR({ data: [{ id: 'int-1' }] });

    render(<CreatePostPage />);

    const loader = handoffLoader();
    await expect(loader!()).rejects.toMatchObject({ status: 200 });
  });

  it('uses the standard read-retry policy for the media lookup', () => {
    h.params = { content: encodeURIComponent('hello'), image: 'file-1' };
    stubSWR({ data: [{ id: 'int-1' }] });

    render(<CreatePostPage />);

    const call = mockUseSWR.mock.calls.find(
      ([key]) => Array.isArray(key) && key[0] === 'composer-handoff-media'
    );
    expect(call?.[2]).toEqual(
      expect.objectContaining({ shouldRetryOnError: shouldRetryReadError })
    );
  });

  it('blocks the composer with a recoverable error when the media lookup fails', () => {
    h.params = { content: encodeURIComponent('hello'), image: 'file-1' };
    const mediaMutate = vi.fn();
    stubSWR({
      data: [{ id: 'int-1' }],
      mediaError: Object.assign(new Error('failed'), { status: 500 }),
      mediaMutate,
    });

    render(<CreatePostPage />);

    expect(screen.queryByTestId('composer')).toBeNull();
    expect(screen.getByText("Couldn't load generated media")).toBeTruthy();
    expect(screen.getByText('Retry')).toBeTruthy();
    fireEvent.click(screen.getByText('Retry'));
    expect(mediaMutate).toHaveBeenCalledTimes(1);
  });

  it('opens a media-free composer only after the user chooses to continue without media', () => {
    h.params = { content: encodeURIComponent('hello'), image: 'file-1' };
    stubSWR({
      data: [{ id: 'int-1' }],
      mediaError: Object.assign(new Error('failed'), { status: 500 }),
    });

    render(<CreatePostPage />);

    expect(screen.queryByTestId('composer')).toBeNull();
    fireEvent.click(screen.getByText('Continue without media'));

    expect(screen.getByTestId('composer')).toBeTruthy();
    expect(h.composerProps.onlyValues).toEqual([
      { content: 'hello', id: 'new' },
    ]);
  });

  it('keeps the media-free composer mounted when a background media retry starts', () => {
    h.params = { content: encodeURIComponent('hello'), image: 'file-1' };
    stubSWR({
      data: [{ id: 'int-1' }],
      mediaError: Object.assign(new Error('failed'), { status: 503 }),
    });

    const { rerender } = render(<CreatePostPage />);
    fireEvent.click(screen.getByText('Continue without media'));
    const seeded = h.composerProps.onlyValues;
    expect(screen.getByTestId('composer')).toBeTruthy();

    // SWR's bounded retry runs while no media data is cached; the bypassed
    // lookup must not swap the composer back to the loading view.
    stubSWR({
      data: [{ id: 'int-1' }],
      isMediaLoading: true,
    });
    rerender(<CreatePostPage />);

    expect(screen.getByTestId('composer')).toBeTruthy();
    expect(screen.queryByTestId('loading')).toBeNull();
    expect(h.composerProps.onlyValues).toBe(seeded);
    expect(h.composerProps.onlyValues).toEqual([
      { content: 'hello', id: 'new' },
    ]);
  });

  it('waits for the media lookup before opening the composer', () => {
    h.params = { content: encodeURIComponent('hello'), image: 'file-1' };
    stubSWR({ data: [{ id: 'int-1' }], isMediaLoading: true });

    render(<CreatePostPage />);

    expect(screen.getByTestId('loading')).toBeTruthy();
    expect(screen.queryByTestId('composer')).toBeNull();
  });

  it('does not look up media without an image param', () => {
    h.params = { content: encodeURIComponent('hello') };
    stubSWR({ data: [{ id: 'int-1' }] });

    render(<CreatePostPage />);

    expect(mockUseSWR).toHaveBeenCalledWith(
      null,
      expect.any(Function),
      expect.any(Object)
    );
    expect(
      mockUseSWR.mock.calls.filter(
        ([key]) => Array.isArray(key) && key[0] === 'composer-handoff-media'
      )
    ).toHaveLength(0);
  });

  it('opens every post of a Generator thread and resolves all picture ids in one lookup', () => {
    const handoff = saveGeneratorHandoff([
      { content: 'H\nfirst', imageIds: ['file-1'] },
      { content: 'second', imageIds: [] },
      { content: 'third', imageIds: ['file-2'] },
    ]);
    h.params = { handoff: handoff! };
    stubSWR({
      data: [{ id: 'int-1' }],
      media: [
        { id: 'file-1', path: '/uploads/org/one.png' },
        { id: 'file-2', path: '/uploads/org/two.png' },
      ],
    });

    render(<CreatePostPage />);

    expect(mockUseSWR).toHaveBeenCalledWith(
      ['composer-handoff-media', 'file-1,file-2'],
      expect.any(Function),
      expect.any(Object)
    );
    expect(h.composerProps.onlyValues).toEqual([
      {
        content: 'H\nfirst',
        id: 'new',
        image: [{ id: 'file-1', path: '/uploads/org/one.png' }],
      },
      { content: 'second', id: 'new' },
      {
        content: 'third',
        id: 'new',
        image: [{ id: 'file-2', path: '/uploads/org/two.png' }],
      },
    ]);
  });

  it('keeps onlyValues stable when the integrations data re-renders', () => {
    h.params = { content: encodeURIComponent('H\nhello') };
    stubSWR({ data: [{ id: 'int-1' }] });

    const { rerender } = render(<CreatePostPage />);
    const seeded = h.composerProps.onlyValues;
    expect(seeded).toEqual([{ content: 'H\nhello', id: 'new' }]);

    // Connecting a channel from the no-channels banner calls mutate(), which
    // hands the page a new integrations array and re-renders it.
    stubSWR({ data: [{ id: 'int-1' }, { id: 'int-2' }] });
    rerender(<CreatePostPage />);

    expect(h.composerProps.onlyValues).toBe(seeded);
  });

  it('keeps a Generator thread with resolved pictures stable across an integrations re-render', () => {
    const handoff = saveGeneratorHandoff([
      { content: 'H\nfirst', imageIds: ['file-1'] },
      { content: 'second', imageIds: [] },
    ]);
    const media = [{ id: 'file-1', path: '/uploads/org/one.png' }];
    h.params = { handoff: handoff! };
    stubSWR({ data: [{ id: 'int-1' }], media });

    const { rerender } = render(<CreatePostPage />);
    const seeded = h.composerProps.onlyValues;
    expect(seeded).toEqual([
      {
        content: 'H\nfirst',
        id: 'new',
        image: [{ id: 'file-1', path: '/uploads/org/one.png' }],
      },
      { content: 'second', id: 'new' },
    ]);

    stubSWR({ data: [{ id: 'int-1' }, { id: 'int-2' }], media });
    rerender(<CreatePostPage />);

    expect(h.composerProps.onlyValues).toBe(seeded);
  });

  it('rebuilds onlyValues when the handoff content changes', () => {
    h.params = { content: encodeURIComponent('first') };
    stubSWR({ data: [{ id: 'int-1' }] });
    const { rerender } = render(<CreatePostPage />);
    const seeded = h.composerProps.onlyValues;

    h.params = { content: encodeURIComponent('second') };
    rerender(<CreatePostPage />);

    expect(h.composerProps.onlyValues).not.toBe(seeded);
    expect(h.composerProps.onlyValues).toEqual([
      { content: 'second', id: 'new' },
    ]);
  });

  it('attaches handoff pictures that resolve after the first render', () => {
    h.params = { content: encodeURIComponent('hello'), image: 'file-1' };
    stubSWR({ data: [{ id: 'int-1' }], isMediaLoading: true });

    const { rerender } = render(<CreatePostPage />);
    expect(screen.getByTestId('loading')).toBeTruthy();

    const media = [{ id: 'file-1', path: '/uploads/org/one.png' }];
    stubSWR({ data: [{ id: 'int-1' }], media });
    rerender(<CreatePostPage />);

    expect(h.composerProps.onlyValues).toEqual([
      {
        content: 'hello',
        id: 'new',
        image: [{ id: 'file-1', path: '/uploads/org/one.png' }],
      },
    ]);
  });

  it('ignores a handoff id this tab did not store', () => {
    h.params = {
      handoff: 'forged',
      content: encodeURIComponent('hello'),
    };
    stubSWR({ data: [{ id: 'int-1' }] });

    render(<CreatePostPage />);

    expect(h.composerProps.onlyValues).toEqual([
      { content: 'hello', id: 'new' },
    ]);
  });

  it('passes the calendar instant, brand, and explicit zone to the composer', () => {
    stubSWR({ data: [{ id: 'int-1' }] });
    h.params = {
      date: '2026-12-06T22:00:00.000Z',
      timezone: 'Australia/Sydney',
      brandId: 'brand-1',
    };

    render(<CreatePostPage />);

    expect(h.composerProps).toEqual(
      expect.objectContaining({
        timezone: 'Australia/Sydney',
        brandId: 'brand-1',
      })
    );
    expect(h.composerProps.date.format()).toBe('2026-12-07T09:00:00+11:00');
  });

  it('renders the composer and an Add Channel prompt when no channels exist', () => {
    stubSWR({ data: [] });
    render(<CreatePostPage />);

    expect(screen.getByTestId('composer')).toBeTruthy();
    expect(screen.getByText('No channels connected')).toBeTruthy();
    expect(
      screen.getByText(
        'Connect a channel to schedule or publish. You can still save this as a draft.'
      )
    ).toBeTruthy();
    fireEvent.click(screen.getByText('Add Channel'));
    expect(mockAddChannel).toHaveBeenCalled();
  });

  it('allows draft composition without channels:create and hides Add Channel', () => {
    stubSWR({ data: [] });
    stubPermissions({
      hasPermission: (resource: string) => resource === 'posts',
    });
    render(<CreatePostPage />);

    expect(screen.getByTestId('composer')).toBeTruthy();
    expect(
      screen.getByText(
        'Ask an admin to connect a channel to schedule or publish. You can still save this as a draft.'
      )
    ).toBeTruthy();
    expect(screen.queryByText('Add Channel')).toBeNull();
  });

  it('denies direct composer access without posts:create', () => {
    stubSWR({ data: [{ id: 'int-1' }] });
    stubPermissions({
      hasPermission: (resource: string, action: string) =>
        resource !== 'posts' || action !== 'create',
    });
    render(<CreatePostPage />);

    expect(screen.getByText('You do not have permission to create posts.')).toBeTruthy();
    expect(screen.queryByTestId('composer')).toBeNull();
    expect(mockUseSWR).toHaveBeenCalledWith(null, expect.anything(), expect.anything());
    expect(mockTourRegistration).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: false })
    );
  });

  it('opens the composer with the full set picked from a calendar slot', () => {
    const setContent = JSON.stringify({
      inter: 7,
      posts: [
        {
          integration: { id: 'channel-1' },
          settings: { some: 'setting' },
          value: [{ content: 'Weekly launch body', delay: 0 }],
        },
      ],
    });
    h.params = { set: 'set-1', date: '2030-01-02T10:30:00' };
    mockUseSWR.mockImplementation((key: string) =>
      key === '/sets'
        ? {
            data: [
              { id: 'set-1', name: 'Weekly launch', content: setContent },
            ],
            isLoading: false,
          }
        : {
            data: [{ id: 'int-1' }],
            isLoading: false,
            mutate: vi.fn(),
          }
    );

    render(<CreatePostPage />);

    expect(h.composerProps.set).toEqual(JSON.parse(setContent));
    expect(h.composerProps.onlyValues).toBeUndefined();
  });

  it('waits for the set before mounting the composer', () => {
    h.params = { set: 'set-1' };
    mockUseSWR.mockImplementation((key: string) =>
      key === '/sets'
        ? { data: undefined, isLoading: true, isValidating: true }
        : {
            data: [{ id: 'int-1' }],
            isLoading: false,
            mutate: vi.fn(),
          }
    );

    render(<CreatePostPage />);

    expect(screen.getByTestId('loading')).toBeTruthy();
    expect(screen.queryByTestId('composer')).toBeNull();
  });

  it('does not load sets without a set parameter', () => {
    stubSWR({ data: [{ id: 'int-1' }] });
    render(<CreatePostPage />);

    const keys = mockUseSWR.mock.calls.map((call) => call[0]);
    expect(keys).toContain('/integrations/list');
    expect(keys).not.toContain('/sets');
  });
});
