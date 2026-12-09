import React from 'react';
import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
} from 'vitest';
import {
  render,
  screen,
  fireEvent,
  act,
  waitFor,
  cleanup,
} from '@testing-library/react';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';

dayjs.extend(utc);

// ---------------------------------------------------------------------------
// Shared mutable holder — vi.mock factories are hoisted, so they read from this
// (populated per-test in beforeEach). Reassigning `h.*` between tests works
// because the mock closures call through to `h` at invocation time.
// ---------------------------------------------------------------------------
const h = vi.hoisted(() => ({
  fetchImpl: (..._a: any[]) => Promise.resolve({ ok: true, json: async () => ({}) }) as any,
  runPreflightImpl: (..._a: any[]) => Promise.resolve(null) as any,
  state: {} as any,
  existing: {} as any,
  getAllValues: [] as any[],
  toasterShow: vi.fn(),
  closeAll: vi.fn(),
  openModal: vi.fn(),
  routerPush: vi.fn(),
  copilotChatProps: vi.fn(),
  assistantInput: () => null,
  aiActive: false,
  defaultPostDate: undefined as any,
}));

const res = (ok: boolean, status: number, body: any) => ({
  ok,
  status,
  json: async () => body,
});

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------
vi.mock('@postmill-ai/react/translation/get.transation.service.client', async () => {
  const { default: i18next } = await import(
    '@postmill-ai/react/translation/i18next'
  );
  return {
    useT: () =>
      (
        key: string,
        fallback?: string,
        params?: Record<string, string | number>
      ) => i18next.t(key, { defaultValue: fallback, ...params }),
  };
});

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => (...args: any[]) => h.fetchImpl(...args),
}));

vi.mock('@postmill-ai/frontend/components/composer/content-qa/usePreflight', () => ({
  usePreflight: () => ({
    runPreflight: (...args: any[]) => h.runPreflightImpl(...args),
    loading: false,
    data: null,
    error: null,
    reset: vi.fn(),
  }),
}));

vi.mock(
  '@postmill-ai/frontend/components/composer/content-qa/preflight.panel',
  () => ({
    PreflightPanel: ({ onProceed, onClose }: any) => (
      <div data-testid="preflight-panel">
        <button data-testid="preflight-proceed" onClick={onProceed}>
          Proceed
        </button>
        <button data-testid="preflight-close" onClick={onClose}>
          Close
        </button>
      </div>
    ),
  })
);

vi.mock('@postmill-ai/frontend/components/composer/store', () => ({
  useLaunchStore: (selector: any) => selector(h.state),
}));

vi.mock('@postmill-ai/frontend/components/launches/helpers/use.existing.data', () => ({
  useExistingData: () => h.existing,
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: (...a: any[]) => h.toasterShow(...a) }),
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({
    openModal: (...a: any[]) => h.openModal(...a),
    closeAll: (...a: any[]) => h.closeAll(...a),
  }),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: (...a: any[]) => h.routerPush(...a) }),
}));

vi.mock('@postmill-ai/frontend/components/layout/use-ai-active', () => ({
  useAiActive: () => h.aiActive,
}));

vi.mock(
  '@postmill-ai/frontend/components/settings/shortlink-preference.component',
  () => ({
    useShortlinkPreference: () => ({ data: { shortlink: 'NO' } }),
    ShortlinkPreferenceComponent: () => null,
  })
);

vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: vi.fn(async () => true),
}));

vi.mock('@postmill-ai/nestjs-libraries/services/make.is', () => ({
  makeId: () => 'grp-generated',
}));

// ShowAllProviders exposes getAllValues through its ref — the composer reads it.
vi.mock(
  '@postmill-ai/frontend/components/composer/providers/show.all.providers',
  async () => {
    const RealReact = (await vi.importActual<any>('react')).default;
    return {
      ShowAllProviders: RealReact.forwardRef((_props: any, ref: any) => {
        RealReact.useImperativeHandle(ref, () => ({
          getAllValues: async () => h.getAllValues,
        }));
        return <div data-testid="providers" />;
      }),
    };
  }
);

// Lightweight stubs for the remaining heavy children.
vi.mock('@postmill-ai/frontend/components/composer/picks.socials.component', () => ({
  PicksSocialsComponent: ({ onOpenChange }: any) => (
    <button
      data-testid="close-channel-picker"
      onClick={() => onOpenChange?.(false)}
    />
  ),
}));
vi.mock('@postmill-ai/frontend/components/composer/editor', () => ({
  EditorWrapper: () => null,
}));
vi.mock('@postmill-ai/frontend/components/composer/select.current', () => ({
  SelectCurrent: ({ onEditChannels }: any) => (
    <button data-testid="open-channel-picker" onClick={onEditChannels} />
  ),
}));
vi.mock('@postmill-ai/frontend/components/launches/helpers/date.picker', () => ({
  DatePicker: () => <div data-testid="date-picker" />,
}));
vi.mock('@postmill-ai/frontend/components/launches/helpers/best-time.picker', () => ({
  BestTimePicker: () => <div data-testid="best-time-picker" />,
}));
vi.mock('@postmill-ai/frontend/components/launches/helpers/use.default.post.date', () => ({
  useDefaultPostDate: () => ({ data: h.defaultPostDate }),
}));
vi.mock('@postmill-ai/frontend/components/launches/repeat.component', () => ({
  RepeatComponent: () => null,
}));
vi.mock('@postmill-ai/frontend/components/launches/tags.component', () => ({
  TagsComponent: () => null,
}));
vi.mock('@postmill-ai/frontend/components/launches/brand-picker', () => ({
  BrandPicker: () => null,
}));
vi.mock('@postmill-ai/frontend/components/composer/shortlink-picker', () => ({
  ShortlinkPicker: () => null,
}));
vi.mock('@postmill-ai/frontend/components/launches/creation.method.badge', () => ({
  CreationMethodBadge: () => null,
}));
vi.mock('@postmill-ai/frontend/components/composer/dummy.code.component', () => ({
  DummyCodeComponent: () => null,
}));
vi.mock('@postmill-ai/frontend/components/composer/composer-library.modal', () => ({
  ComposerLibraryModal: () => null,
}));
vi.mock('@postmill-ai/frontend/components/ui/color-picker', () => ({
  ColorPicker: () => null,
  DEFAULT_POST_COLOR: '#2B5CD3',
}));
vi.mock('@postmill-ai/frontend/components/ui/icons', () => ({
  SettingsIcon: () => null,
  ChevronDownIcon: () => null,
  TrashIcon: () => null,
  DropdownArrowSmallIcon: () => null,
}));
vi.mock('@postmill-ai/frontend/components/ui/is.scroll.hook', () => ({
  useHasScroll: () => false,
}));
vi.mock('@postmill-ai/react/form/button', () => ({
  Button: ({ children, loading, secondary, innerClassName, ...p }: any) => (
    <button {...p}>{children}</button>
  ),
}));
vi.mock('@postmill-ai/react/helpers/safe.image', () => ({
  default: () => null,
}));
vi.mock('@copilotkit/react-ui', () => ({
  CopilotChat: (props: any) => {
    h.copilotChatProps(props);
    return null;
  },
}));
vi.mock('@postmill-ai/frontend/components/agents/agent.input', () => ({
  Input: h.assistantInput,
}));

// Import AFTER mocks are registered.
import { ManageModal } from './manage.modal';

const PASSING_PREFLIGHT = {
  passed: true,
  results: [
    {
      integrationId: 'int1',
      identifier: 'x-provider',
      name: 'X',
      valid: true,
      warnings: [],
      blocks: [],
    },
  ],
  blocking: [],
};

const VALID_OK = [
  {
    id: 'int1',
    identifier: 'x-provider',
    name: 'X',
    valid: true,
    errors: true,
    emptyContent: false,
    tooLong: false,
  },
];

const renderModal = (overrides: Partial<any> = {}) =>
  render(
    <ManageModal
      {...({ mutate: vi.fn(), dummy: false, ...overrides } as any)}
    />
  );

const scheduleButton = () => screen.getByTestId('composer-primary-action');

describe('ManageModal', () => {
  beforeEach(() => {
    h.toasterShow = vi.fn();
    h.closeAll = vi.fn();
    h.openModal = vi.fn();
    h.routerPush = vi.fn();
    h.copilotChatProps = vi.fn();
    h.aiActive = false;
    h.defaultPostDate = undefined;
    h.existing = { group: undefined, integration: undefined, posts: [] };
    h.getAllValues = [
      {
        id: 'int1',
        identifier: 'x-provider',
        settings: {},
        values: [{ id: 'v1', content: 'hi', delay: 0, media: [] }],
      },
    ];
    h.runPreflightImpl = vi.fn(async () => PASSING_PREFLIGHT);
    h.fetchImpl = vi.fn(async (url: string) => {
      if (url === '/posts/valid') return res(true, 200, VALID_OK);
      if (url === '/posts') return res(true, 200, {});
      return res(true, 200, {});
    });
    h.state = {
      hide: false,
      setHide: vi.fn(),
      date: dayjs(),
      setDate: vi.fn(),
      current: 'global',
      repeater: undefined,
      setRepeater: vi.fn(),
      tags: [],
      setTags: vi.fn(),
      selectedIntegrations: [
        { integration: { id: 'int1' }, settings: {}, ref: { current: {} } },
      ],
      integrations: [
        { id: 'int1', identifier: 'x-provider', name: 'X' },
      ],
      setSelectedIntegrations: vi.fn(),
      locked: false,
      activateExitButton: false,
      brandId: undefined,
      campaignId: undefined,
      global: [{ id: 'g1', content: '<p>hi</p>', delay: 0, media: [] }],
      internal: [],
    };
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  const postCalls = () =>
    (h.fetchImpl as any).mock.calls.filter((c: any[]) => c[0] === '/posts')
      .length;

  it('shows a literal apostrophe in an account name on the too-long toast', async () => {
    h.fetchImpl = vi.fn(async (url: string) => {
      if (url === '/posts/valid') {
        return res(true, 200, [
          {
            ...VALID_OK[0],
            name: "Rick's page",
            tooLong: true,
          },
        ]);
      }
      return res(true, 200, {});
    });

    renderModal();
    await act(async () => {
      fireEvent.click(scheduleButton());
    });

    await waitFor(() =>
      expect(h.toasterShow).toHaveBeenCalledWith(
        "Rick's page (x-provider) post is too long, please fix it",
        'warning'
      )
    );
    expect(h.toasterShow).not.toHaveBeenCalledWith(
      expect.stringContaining('&#39;'),
      'warning'
    );
  });

  // P0 — POST /posts 400s: every post's settings must carry the `__type`
  // discriminator (the provider identifier) so the server can route settings
  // to the right provider DTO.
  it('attaches __type per post on the preflight payload and the final POST /posts body', async () => {
    h.getAllValues = [
      {
        id: 'int1',
        identifier: 'x',
        settings: { who_can_reply_post: 'everyone' },
        values: [{ id: 'v1', content: 'hi', delay: 0, media: [] }],
      },
      {
        id: 'int2',
        identifier: 'bluesky',
        settings: {},
        values: [{ id: 'v2', content: 'hi', delay: 0, media: [] }],
      },
    ];

    renderModal();
    await act(async () => {
      fireEvent.click(scheduleButton());
    });
    await waitFor(() => expect(postCalls()).toBe(1));

    // Path 1: the preflight payload (built at the first submit site).
    const preflightPayload = (h.runPreflightImpl as any).mock.calls[0][0];
    expect(
      preflightPayload.posts.map((p: any) => p.settings.__type)
    ).toEqual(['x', 'bluesky']);

    // Path 2: the final POST /posts body (built at the second submit site).
    const postCall = (h.fetchImpl as any).mock.calls.find(
      (c: any[]) => c[0] === '/posts'
    );
    const postedBody = JSON.parse(postCall[1].body);
    expect(postedBody.posts.map((p: any) => p.settings.__type)).toEqual([
      'x',
      'bluesky',
    ]);
    // The provider's own settings keys survive alongside __type.
    expect(postedBody.posts[0].settings).toEqual({
      who_can_reply_post: 'everyone',
      __type: 'x',
    });

    // /posts/valid sees the same discriminated settings.
    const validCall = (h.fetchImpl as any).mock.calls.find(
      (c: any[]) => c[0] === '/posts/valid'
    );
    const validBody = JSON.parse(validCall[1].body);
    expect(validBody.posts.map((p: any) => p.settings.__type)).toEqual([
      'x',
      'bluesky',
    ]);
  });

  it('saves global content without a channel or fallback date', async () => {
    h.state.selectedIntegrations = [];
    h.getAllValues = [];
    renderModal();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /save draft/i }));
    });

    await waitFor(() => expect(postCalls()).toBe(1));
    const postCall = (h.fetchImpl as any).mock.calls.find(
      (c: any[]) => c[0] === '/posts'
    );
    const postedBody = JSON.parse(postCall[1].body);
    expect(postedBody).not.toHaveProperty('date');
    expect(postedBody.posts[0]).not.toHaveProperty('integration');
    expect(postedBody.posts[0].value[0]).toMatchObject({
      id: 'g1',
      content: '<p>hi</p>',
    });
  });

  it('accepts the stored date when re-saving an existing draft', async () => {
    h.existing = {
      group: 'group-1',
      integration: 'int1',
      posts: [{ state: 'DRAFT', publishDate: '2030-01-01T10:00:00.000Z' }],
    };
    renderModal();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /save draft/i }));
    });

    await waitFor(() => expect(postCalls()).toBe(1));
    expect(h.toasterShow).not.toHaveBeenCalledWith(
      'Choose a date before saving this draft',
      'warning'
    );
  });

  it('snaps an untouched expired date when scheduling an existing draft', async () => {
    const yesterday = dayjs().subtract(1, 'day');
    h.existing = {
      group: 'group-1',
      integration: 'int1',
      posts: [{ state: 'DRAFT', publishDate: yesterday.toISOString() }],
    };
    h.state.date = yesterday;
    renderModal();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Schedule post' }));
    });

    await waitFor(() => expect(postCalls()).toBe(1));
    const postCall = (h.fetchImpl as any).mock.calls.find(
      (c: any[]) => c[0] === '/posts'
    );
    const postedBody = JSON.parse(postCall[1].body);
    expect(dayjs.utc(postedBody.date).isAfter(dayjs.utc())).toBe(true);
  });

  it('requires an explicit date before scheduling an undated existing draft', async () => {
    h.existing = {
      group: 'group-1',
      integration: 'int1',
      posts: [{ state: 'DRAFT', publishDate: null }],
    };
    renderModal();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^schedule post$/i }));
    });

    expect(h.toasterShow).toHaveBeenCalledWith(
      'Choose a date before scheduling this draft',
      'warning'
    );
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });

  it('attaches __type per post on a draft save (settings validation skipped server-side)', async () => {
    renderModal({ dateExplicit: true });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /save draft/i }));
    });
    await waitFor(() => expect(postCalls()).toBe(1));

    const postCall = (h.fetchImpl as any).mock.calls.find(
      (c: any[]) => c[0] === '/posts'
    );
    const postedBody = JSON.parse(postCall[1].body);
    expect(postedBody.posts[0].settings.__type).toBe('x-provider');
    expect(postedBody.date).toBe(h.state.date.utc().format('YYYY-MM-DDTHH:mm:ss'));
  });

  // 0.11 — save discards the POST Response.
  it('0.11: keeps the modal open and toasts the server message when the save fails', async () => {
    h.fetchImpl = vi.fn(async (url: string) => {
      if (url === '/posts/valid') return res(true, 200, VALID_OK);
      if (url === '/posts') return res(false, 400, { message: 'boom' });
      return res(true, 200, {});
    });

    renderModal();
    await act(async () => {
      fireEvent.click(scheduleButton());
    });
    await waitFor(() => expect(postCalls()).toBe(1));

    const shown = h.toasterShow.mock.calls.flat();
    expect(shown).toContain('boom');
    expect(shown).not.toContain('Added successfully');
    // Modal stays open (never closed) and the button is re-enabled.
    expect(h.closeAll).not.toHaveBeenCalled();
    await waitFor(() => expect((scheduleButton() as HTMLButtonElement).disabled).toBe(false));
  });

  // 3.8 — double-submit window before setLoading(true).
  it('3.8: a second click during preflight does not create a second post', async () => {
    let resolvePreflight!: (v: any) => void;
    h.runPreflightImpl = vi.fn(
      () =>
        new Promise((r) => {
          resolvePreflight = r;
        })
    );

    renderModal();
    const btn = scheduleButton();

    // First click: preflight is in flight; loading lock disables the button.
    await act(async () => {
      fireEvent.click(btn);
    });
    expect((btn as HTMLButtonElement).disabled).toBe(true);

    // Second click during the preflight window is ignored (button disabled).
    await act(async () => {
      fireEvent.click(btn);
    });

    await act(async () => {
      resolvePreflight(PASSING_PREFLIGHT);
      await Promise.resolve();
    });

    await waitFor(() => expect(postCalls()).toBe(1));
  });

  it('switches from Schedule post to Post now without using AI or the date', async () => {
    h.aiActive = false;
    renderModal();

    expect(scheduleButton().textContent).toBe('Schedule post');
    expect(screen.getByTestId('date-picker')).toBeTruthy();
    expect(screen.getByTestId('best-time-picker')).toBeTruthy();

    fireEvent.click(
      screen.getByRole('button', { name: 'Post now', pressed: false })
    );

    expect(scheduleButton().textContent).toBe('Post now');
    expect(screen.queryByTestId('date-picker')).toBeNull();
    expect(screen.queryByTestId('best-time-picker')).toBeNull();

    await act(async () => {
      fireEvent.click(scheduleButton());
    });
    await waitFor(() => expect(postCalls()).toBe(1));

    expect((h.runPreflightImpl as any).mock.calls[0][0].type).toBe('now');
    const postCall = (h.fetchImpl as any).mock.calls.find(
      (call: any[]) => call[0] === '/posts'
    );
    expect(JSON.parse(postCall[1].body).type).toBe('now');
  });

  it('restores the date controls when switching back to Schedule', () => {
    renderModal();
    fireEvent.click(
      screen.getByRole('button', { name: 'Post now', pressed: false })
    );
    fireEvent.click(
      screen.getByRole('button', { name: 'Schedule', pressed: false })
    );

    expect(scheduleButton().textContent).toBe('Schedule post');
    expect(screen.getByTestId('date-picker')).toBeTruthy();
    expect(screen.getByTestId('best-time-picker')).toBeTruthy();
  });

  it('labels an existing scheduled post Update in Schedule mode', () => {
    h.existing = {
      group: 'group-1',
      integration: { id: 'int1' },
      posts: [{ state: 'QUEUE' }],
    };
    renderModal();

    expect(scheduleButton().textContent).toBe('Update');

    fireEvent.click(
      screen.getByRole('button', { name: 'Post now', pressed: false })
    );
    expect(scheduleButton().textContent).toBe('Post now');
  });

  it('applies a resolved default only when automatic dating is enabled', async () => {
    h.defaultPostDate = { date: '2026-06-01T01:20:00' };
    renderModal({ autoDate: true });

    await waitFor(() => expect(h.state.setDate).toHaveBeenCalled());
    expect(h.state.setDate.mock.calls[0][0].toISOString()).toBe(
      '2026-06-01T01:20:00.000Z'
    );
  });

  it('does not replace an explicitly supplied date', async () => {
    h.defaultPostDate = { date: '2026-06-01T01:20:00' };
    renderModal({ autoDate: false });

    await act(async () => Promise.resolve());
    expect(h.state.setDate).not.toHaveBeenCalled();
  });

  // 3.9 — unsaved-changes guard must inspect `internal` (edit mode).
  it('3.9: arms the beforeunload guard when editing content lives in internal', async () => {
    h.state.activateExitButton = true;
    h.state.global = [{ id: 'g1', content: '', delay: 0, media: [] }];
    h.state.internal = [
      {
        integration: { id: 'int1' },
        integrationValue: [
          { id: 'v1', content: '<p>edited</p>', delay: 0, media: [] },
        ],
      },
    ];

    const addSpy = vi.spyOn(window, 'addEventListener');
    renderModal();

    expect(
      addSpy.mock.calls.some((c) => c[0] === 'beforeunload')
    ).toBe(true);
    addSpy.mockRestore();
  });

  // 3.10 — /posts/valid response not ok-checked.
  it('3.10: toasts and re-enables the button when /posts/valid errors', async () => {
    h.fetchImpl = vi.fn(async (url: string) => {
      if (url === '/posts/valid') return res(false, 500, { message: 'nope' });
      if (url === '/posts') return res(true, 200, {});
      return res(true, 200, {});
    });

    renderModal();
    await act(async () => {
      fireEvent.click(scheduleButton());
    });

    await waitFor(() =>
      expect(h.toasterShow.mock.calls.flat()).toContain('nope')
    );
    // Never POSTed the post, and the button is usable again.
    expect(postCalls()).toBe(0);
    await waitFor(() => expect((scheduleButton() as HTMLButtonElement).disabled).toBe(false));
  });

  // 3.13 — warnings-only opens the panel; Proceed submits exactly once.
  it('3.13: warnings-only opens the preflight panel and Proceed submits once', async () => {
    h.runPreflightImpl = vi.fn(async () => ({
      passed: false,
      results: [
        {
          integrationId: 'int1',
          identifier: 'x-provider',
          name: 'X',
          valid: true,
          warnings: ['Consider a shorter caption'],
          blocks: [],
        },
      ],
      blocking: [],
    }));

    renderModal();
    await act(async () => {
      fireEvent.click(scheduleButton());
    });

    // Panel opened even though there are zero blocking issues.
    const panel = await screen.findByTestId('preflight-panel');
    expect(panel).toBeTruthy();
    expect(postCalls()).toBe(0);

    // Proceed bypasses the re-check and submits.
    await act(async () => {
      fireEvent.click(screen.getByTestId('preflight-proceed'));
    });

    await waitFor(() => expect(postCalls()).toBe(1));
    // Preflight ran once (the initial run), not again on Proceed.
    expect(h.runPreflightImpl).toHaveBeenCalledTimes(1);
  });

  // B4 — Assistant button must guide instead of silently no-op'ing when the
  // org has no active AI provider.
  it('B4: clicking Assistant without an active AI provider toasts guidance', () => {
    h.aiActive = false;
    renderModal();
    fireEvent.click(screen.getByRole('button', { name: /your assistant/i }));
    expect(h.toasterShow).toHaveBeenCalledWith(
      'Connect an AI provider in Settings to use the assistant',
      'warning'
    );
    expect(h.copilotChatProps).not.toHaveBeenCalled();
  });

  it('B4: clicking Assistant with an active AI provider opens the panel with the shared input and media instructions', async () => {
    h.aiActive = true;
    renderModal();
    fireEvent.click(screen.getByRole('button', { name: /your assistant/i }));
    expect(h.toasterShow).not.toHaveBeenCalled();
    // The assistant dialog header renders (portal to document.body).
    expect(await screen.findByText('Your Assistant')).toBeTruthy();
    await waitFor(() => expect(h.copilotChatProps).toHaveBeenCalled());

    const props = h.copilotChatProps.mock.calls.at(-1)?.[0];
    expect(props.Input).toBe(h.assistantInput);
    expect(props.instructions).toContain('setPosts');
    expect(props.instructions).toContain('Attached media metadata for each post');
    expect(props.instructions).toContain('cannot watch or listen to it');
    expect(props.instructions).toContain('names the video file');
    expect(props.instructions).not.toContain('addPostContentFor');
    expect(props.instructions).not.toContain('addPostFor');
  });

  it('restores the composer scroll position when the channel picker closes', () => {
    renderModal();
    const content = document.querySelector<HTMLDivElement>('#social-content')!;
    content.scrollTop = 40;
    fireEvent.click(screen.getByTestId('open-channel-picker'));

    content.scrollTop = 120;
    fireEvent.click(screen.getByTestId('close-channel-picker'));

    expect(content.scrollTop).toBe(40);
  });

  it('uses consistent Templates & drafts wording for the trigger and modal', () => {
    renderModal();

    fireEvent.click(screen.getByRole('button', { name: 'Templates & drafts' }));

    expect(h.openModal).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Templates & drafts' })
    );
  });

  it('labels the post color as its calendar color in the trigger and modal', () => {
    renderModal();

    fireEvent.click(
      screen.getByRole('button', { name: 'Color on the calendar' })
    );

    expect(h.openModal).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Color on the calendar' })
    );
  });

  it('renders Settings as a themed disclosure instead of a primary-blue bar', () => {
    h.state.current = 'int1';
    renderModal();

    const disclosure = screen.getByRole('button', { name: /X Settings/ });
    const settings = document.querySelector('#social-settings')!;
    const settingsPanel = settings.parentElement!.parentElement!;

    expect(disclosure.className).toContain('bg-newSettings');
    expect(disclosure.className).not.toContain('bg-[#2B5CD3]');
    expect(disclosure.getAttribute('aria-expanded')).toBe('false');
    expect(settingsPanel.className).toContain('hidden');

    fireEvent.click(disclosure);

    expect(disclosure.getAttribute('aria-expanded')).toBe('true');
    expect(settingsPanel.className).not.toContain('hidden');
  });
});
