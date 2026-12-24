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
import { resolveTemplateContent } from '@postmill-ai/frontend/components/composer/template.content';
import { createRoot } from 'react-dom/client';
import { EditorContent, useEditor } from '@tiptap/react';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';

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
  closeCurrent: vi.fn(),
  openModal: vi.fn(),
  routerPush: vi.fn(),
  copilotChatProps: vi.fn(),
  assistantInput: () => null,
  aiActive: false,
  defaultPostDate: undefined as any,
  preflightData: null as any,
  inlinePreflightCallback: null as any,
  inlineScheduled: vi.fn(),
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
    data: h.preflightData,
    error: null as null,
    reset: vi.fn(),
  }),
}));

vi.mock('use-debounce', () => ({
  useDebouncedCallback: (callback: any) => {
    h.inlinePreflightCallback = callback;
    const debounced = () => h.inlineScheduled();
    debounced.cancel = vi.fn();
    debounced.flush = () => h.inlinePreflightCallback();
    return debounced;
  },
}));

vi.mock(
  '@postmill-ai/frontend/components/composer/content-qa/preflight.panel',
  () => ({
    PreflightPanel: ({ data, expanded, onFix }: any) => (
      <div data-testid="preflight-panel" data-expanded={expanded}>
        <button
          data-testid="preflight-fix"
          onClick={() => onFix(data.results[0].findings[0])}
        >
          Fix finding
        </button>
      </div>
    ),
  })
);

vi.mock('@postmill-ai/frontend/components/composer/store', () => {
  const useLaunchStore = (selector: any) => selector(h.state);
  useLaunchStore.getState = () => h.state;
  return { useLaunchStore };
});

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
    closeCurrent: (...a: any[]) => h.closeCurrent(...a),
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
    ShortlinkPreferenceComponent: (): null => null,
  })
);

vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: vi.fn(async () => true),
}));

vi.mock('@postmill-ai/nestjs-libraries/services/make.is', () => {
  // Unique per call so a test can tell a reused group id from a re-minted one.
  let i = 0;
  return { makeId: (n: number) => `gen-${n}-${++i}` };
});

// ShowAllProviders exposes getAllValues through its ref — the composer reads it.
vi.mock(
  '@postmill-ai/frontend/components/composer/providers/show.all.providers',
  async () => {
    const RealReact = (await vi.importActual<any>('react')).default;
    return {
      Providers: [{ identifier: 'x-provider', component: (): null => null }],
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
  PicksSocialsComponent: ({ onOpenChange, open }: any) => (
    <>
      <button
        data-testid="close-channel-picker"
        onClick={() => onOpenChange?.(false)}
      />
      {open && <div data-testid="channel-picker-open" />}
    </>
  ),
}));
vi.mock('@postmill-ai/frontend/components/composer/editor', () => ({
  EditorWrapper: (): null => null,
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
  RepeatComponent: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/launches/tags.component', () => ({
  TagsComponent: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/launches/brand-picker', () => ({
  BrandPicker: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/composer/shortlink-picker', () => ({
  ShortlinkPicker: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/launches/creation.method.badge', () => ({
  CreationMethodBadge: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/composer/dummy.code.component', () => ({
  DummyCodeComponent: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/composer/composer-library.modal', () => ({
  ComposerLibraryModal: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/ui/color-picker', () => ({
  ColorPicker: (): null => null,
  DEFAULT_POST_COLOR: '#2B5CD3',
}));
vi.mock('@postmill-ai/frontend/components/ui/icons', () => ({
  SettingsIcon: (): null => null,
  ChevronDownIcon: (): null => null,
  TrashIcon: (): null => null,
  DropdownArrowSmallIcon: (): null => null,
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
  default: (): null => null,
}));
vi.mock('@copilotkit/react-ui', () => ({
  CopilotChat: (props: any): null => {
    h.copilotChatProps(props);
    return null;
  },
}));
vi.mock('@postmill-ai/frontend/components/agents/agent.input', () => ({
  Input: h.assistantInput,
}));

// Import AFTER mocks are registered.
import { ManageModal } from './manage.modal';

const RealTiptapEditor = () => {
  const editor = useEditor({
    extensions: [Document, Paragraph, Text],
    content: '<p>Caption</p>',
    immediatelyRender: false,
  });
  return <EditorContent editor={editor} data-composer-content />;
};

const PASSING_PREFLIGHT = {
  passed: true,
  results: [
    {
      integrationId: 'int1',
      identifier: 'x-provider',
      name: 'X',
      valid: true,
      warnings: [] as never[],
      blocks: [] as never[],
    },
  ],
  blocking: [] as never[],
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

const modalProps = (overrides: Partial<any> = {}) => ({
  mutate: vi.fn(),
  dummy: false,
  // The edit page filters its channel list to the stored integration, so
  // a connected edit sees exactly that channel.
  integrations: [{ id: 'int1', identifier: 'x-provider', name: 'X' }],
  ...overrides,
});

const renderModal = (overrides: Partial<any> = {}) =>
  render(<ManageModal {...(modalProps(overrides) as any)} />);

// jsdom's global shim always reports `matches: false` (tall viewport). Tests for
// the folded laptop checklist install a short-desktop match instead.
const SHORT_DESKTOP_QUERY = '(max-height: 800px) and (min-width: 1024px)';
const mockShortDesktopViewport = () => {
  const original = Object.getOwnPropertyDescriptor(window, 'matchMedia');
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: query === SHORT_DESKTOP_QUERY,
      media: query,
      onchange: null as null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
  return () => {
    if (original) {
      Object.defineProperty(window, 'matchMedia', original);
    } else {
      delete (window as any).matchMedia;
    }
  };
};

const scheduleButton = () => screen.getByTestId('composer-primary-action');

describe('ManageModal', () => {
  beforeEach(() => {
    h.toasterShow = vi.fn();
    h.closeAll = vi.fn();
    h.closeCurrent = vi.fn();
    h.openModal = vi.fn();
    h.routerPush = vi.fn();
    h.copilotChatProps = vi.fn();
    h.aiActive = false;
    h.defaultPostDate = undefined;
    h.preflightData = null;
    h.inlinePreflightCallback = null;
    h.inlineScheduled = vi.fn();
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
      date: dayjs(),
      setDate: vi.fn(),
      dateUserPicked: false,
      setDateUserPicked: vi.fn(),
      current: 'global',
      setCurrent: vi.fn(),
      providerValidation: {},
      settingsRevision: 0,
      hide: false,
      setHide: vi.fn(),
      repeater: undefined,
      setRepeater: vi.fn(),
      tags: [],
      setTags: vi.fn(),
      selectedIntegrations: [
        {
          integration: {
            id: 'int1',
            identifier: 'x-provider',
            providerName: 'X',
          },
          settings: {},
          ref: { current: {} },
        },
      ],
      integrations: [
        { id: 'int1', identifier: 'x-provider', name: 'X' },
      ],
      setSelectedIntegrations: vi.fn(),
      locked: false,
      hasPendingOperations: () => false,
      submissionPending: false,
      setSubmissionPending: vi.fn(),
      activateExitButton: false,
      setActivateExitButton: vi.fn(),
      setGlobalValueMedia: vi.fn(),
      setInternalValueMedia: vi.fn(),
      brandId: undefined,
      campaignId: undefined,
      global: [{ id: 'g1', content: '<p>hi</p>', delay: 0, media: [] }],
      internal: [],
      designAttachments: {},
      designManualSelections: {},
      designFormatReadiness: {},
    };
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  const postCalls = () =>
    (h.fetchImpl as any).mock.calls.filter((c: any[]) => c[0] === '/posts')
      .length;

  it('opens collapsed footer options through the More menu', () => {
    renderModal();
    const options = [
      ['Tags', 'Tags'],
      ['Post color', 'Post color'],
      ['Repeat', 'Repeat'],
    ];

    for (const [item, title] of options) {
      fireEvent.click(screen.getByRole('button', { name: 'More' }));
      fireEvent.click(screen.getByRole('menuitem', { name: item }));
      expect(h.openModal).toHaveBeenLastCalledWith(
        expect.objectContaining({ title })
      );
    }
  });

  const validationCases = [
    {
      kind: 'empty content',
      result: {
        valid: true,
        errors: true,
        emptyContent: true,
        tooLong: false,
      },
      expected:
        'Your post should have at least one character or one image.',
    },
    {
      kind: 'invalid settings',
      result: {
        valid: false,
        settingsError: 'Title is required',
        errors: true,
        emptyContent: false,
        tooLong: false,
      },
      expected: 'Title is required',
    },
    {
      kind: 'provider error',
      result: {
        valid: true,
        errors: 'Should have at least one media',
        emptyContent: false,
        tooLong: false,
      },
      expected: 'Should have at least one media',
    },
    {
      kind: 'too long',
      result: {
        valid: true,
        errors: true,
        emptyContent: false,
        tooLong: true,
      },
      expected: 'post is too long, please fix it',
    },
  ];
  const instagramAccounts = [
    { identifier: 'instagram', accountName: 'Business account' },
    {
      identifier: 'instagram-standalone',
      accountName: 'Standalone account',
    },
  ];

  it.each(
    instagramAccounts.flatMap((account) =>
      validationCases.map((validation) => ({ ...account, ...validation })),
    ),
  )(
    'uses the shared Instagram label for $identifier $kind validation',
    async ({ identifier, accountName, kind, result, expected }) => {
      h.state.selectedIntegrations = [
        {
          integration: {
            id: 'int1',
            identifier,
            providerName: 'Instagram',
            name: accountName,
          },
          settings: {},
          ref: { current: {} },
        },
      ];
      h.fetchImpl = vi.fn(async (url: string) => {
        if (url === '/posts/valid') {
          return res(true, 200, [
            {
              id: 'int1',
              identifier,
              name: accountName,
              ...result,
            },
          ]);
        }
        return res(true, 200, {});
      });

      renderModal();
      await act(async () => {
        fireEvent.click(scheduleButton());
      });

      const platformMessage =
        kind === 'too long'
          ? `Instagram (${accountName}) ${expected}`
          : `Instagram (${accountName}): ${expected}`;
      await waitFor(() =>
        expect(h.toasterShow).toHaveBeenCalledWith(platformMessage, 'warning'),
      );
      expect(platformMessage).not.toContain(identifier);
    },
  );

  it('preserves the legacy validation fallback for an unmatched channel', async () => {
    h.state.selectedIntegrations = [
      { integration: { id: 'int1' }, settings: {}, ref: { current: {} } },
    ];
    h.fetchImpl = vi.fn(async (url: string) => {
      if (url === '/posts/valid') {
        return res(true, 200, [
          {
            id: 'int1',
            identifier: 'instagram-standalone',
            name: 'Unmatched account',
            valid: true,
            errors: true,
            emptyContent: true,
            tooLong: false,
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
        'Instagram (Unmatched account): Your post should have at least one character or one image.',
        'warning',
      ),
    );
  });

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
        "X (Rick's page) post is too long, please fix it",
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

  it('preserves image dimensions in the submitted post body', async () => {
    h.getAllValues = [
      {
        id: 'int1',
        identifier: 'x',
        settings: {},
        values: [
          {
            id: 'v1',
            content: 'hi',
            delay: 0,
            media: [
              {
                id: 'm1',
                path: '/media/one.jpg',
                alt: 'One',
                thumbnail: '/media/one-thumb.jpg',
                thumbnailTimestamp: 12,
                width: 800,
                height: 600,
              },
            ],
          },
        ],
      },
    ];

    renderModal();
    await act(async () => {
      fireEvent.click(scheduleButton());
    });
    await waitFor(() => expect(postCalls()).toBe(1));

    const postCall = (h.fetchImpl as any).mock.calls.find(
      (c: any[]) => c[0] === '/posts'
    );
    const postedBody = JSON.parse(postCall[1].body);
    expect(postedBody.posts[0].value[0].image[0]).toEqual({
      id: 'm1',
      path: '/media/one.jpg',
      alt: 'One',
      thumbnail: '/media/one-thumb.jpg',
      thumbnailTimestamp: 12,
      width: 800,
      height: 600,
    });
  });

  // KAN-1519 — Settings → Templates stores the `addEditSets` payload verbatim.
  // It must carry the v2 envelope, or editing a template loses the shared draft
  // and turns every channel's effective content into a per-channel override.
  it('saves Settings → Templates payloads with the v2 shared/per-channel split', async () => {
    h.state.global = [
      { id: 'g1', content: '<p>Shared</p>', delay: 0, media: [] },
    ];
    h.state.internal = [
      {
        integration: { id: 'int1', providerName: 'X' },
        integrationValue: [
          { id: 'i1', content: '<p>Only X</p>', delay: 5, media: [] },
        ],
      },
    ];
    const addEditSets = vi.fn();

    renderModal({ addEditSets });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save Set' }));
    });

    await waitFor(() => expect(addEditSets).toHaveBeenCalledTimes(1));
    const payload = addEditSets.mock.calls[0][0];

    expect(payload.version).toBe(2);
    expect(payload.global).toEqual([
      expect.objectContaining({ content: '<p>Shared</p>', delay: 0 }),
    ]);
    expect(payload.internal).toEqual([
      expect.objectContaining({
        integration: { id: 'int1' },
        value: [
          expect.objectContaining({ content: '<p>Only X</p>', delay: 5 }),
        ],
      }),
    ]);

    const plan = resolveTemplateContent(JSON.stringify(payload));
    expect(plan.global.map((value) => value.content)).toEqual(['<p>Shared</p>']);
    expect(
      plan.internal.map((entry) => [
        entry.integrationId,
        entry.values[0].content,
      ])
    ).toEqual([['int1', '<p>Only X</p>']]);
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

  it('uses a fresh group for a channel-less draft from a connected edit', async () => {
    h.existing = {
      group: 'group-1',
      integration: 'int1',
      posts: [
        {
          id: 'post-1',
          state: 'QUEUE',
          integrationId: 'int1',
          integration: { id: 'int1' },
        },
      ],
    };
    h.state.selectedIntegrations = [];
    renderModal();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /save draft/i }));
    });

    await waitFor(() => expect(postCalls()).toBe(1));
    const postCall = (h.fetchImpl as any).mock.calls.find(
      (c: any[]) => c[0] === '/posts'
    );
    const postedBody = JSON.parse(postCall[1].body);
    expect(postedBody.posts[0].group).not.toBe('group-1');
  });

  it('reuses the group when re-saving an existing channel-less draft', async () => {
    h.existing = {
      group: 'draft-group',
      integration: undefined,
      posts: [{ id: 'post-1', state: 'DRAFT' }],
    };
    h.state.selectedIntegrations = [];
    renderModal();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /save draft/i }));
    });

    await waitFor(() => expect(postCalls()).toBe(1));
    const postCall = (h.fetchImpl as any).mock.calls.find(
      (c: any[]) => c[0] === '/posts'
    );
    const postedBody = JSON.parse(postCall[1].body);
    expect(postedBody.posts[0].group).toBe('draft-group');
  });

  it('saves a mixed group edit from the healthy channel under a fresh group', async () => {
    h.existing = {
      group: 'group-1',
      integration: 'int1',
      posts: [
        {
          id: 'post-detached',
          parentPostId: null,
          state: 'QUEUE',
          publishDate: '2030-01-01T10:00:00.000Z',
          integrationId: 'channel-1',
          integration: { id: 'channel-1' },
        },
        {
          id: 'post-detached-reply',
          parentPostId: 'post-detached',
          state: 'QUEUE',
          publishDate: '2030-01-01T10:00:00.000Z',
          integrationId: 'channel-1',
        },
        {
          id: 'post-connected',
          parentPostId: null,
          state: 'QUEUE',
          publishDate: '2030-01-01T10:00:00.000Z',
          integrationId: 'int1',
          integration: { id: 'int1' },
        },
        {
          id: 'post-connected-reply',
          parentPostId: 'post-connected',
          state: 'QUEUE',
          publishDate: '2030-01-01T10:00:00.000Z',
          integrationId: 'int1',
        },
      ],
    };
    renderModal();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /save draft/i }));
    });

    await waitFor(() => expect(postCalls()).toBe(1));
    const postCall = (h.fetchImpl as any).mock.calls.find(
      (c: any[]) => c[0] === '/posts'
    );
    const postedBody = JSON.parse(postCall[1].body);
    expect(postedBody.posts[0].integration).toEqual({ id: 'int1' });
    // Moving the submitted connected channel to a fresh group leaves the
    // detached channel's live rows in the old group untouched instead of
    // reconciling (soft-deleting) them.
    expect(postedBody.posts[0].group).not.toBe('group-1');
  });

  it('saves a disconnected-post recovery as a fresh channel-less draft', async () => {
    h.existing = {
      group: 'group-1',
      integration: 'channel-1',
      posts: [
        {
          id: 'post-1',
          state: 'QUEUE',
          publishDate: '2030-01-01T10:00:00.000Z',
        },
      ],
    };
    h.state.selectedIntegrations = [];
    h.state.global = [
      { id: 'post-1', content: '<p>Recovered</p>', delay: 0, media: [] },
      {
        id: 'post-1-reply',
        content: '<p>Recovered reply</p>',
        delay: 10,
        media: [],
      },
    ];
    renderModal({ integrations: [] });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /save draft/i }));
    });

    await waitFor(() => expect(postCalls()).toBe(1));
    const postCall = (h.fetchImpl as any).mock.calls.find(
      (c: any[]) => c[0] === '/posts'
    );
    const postedBody = JSON.parse(postCall[1].body);
    expect(postedBody.posts[0]).not.toHaveProperty('integration');
    expect(postedBody.posts[0].value.map((value: any) => value.id)).toEqual([
      'post-1',
      'post-1-reply',
    ]);
    // A recovery must not carry the old group id: the server soft-deletes every
    // post left in the supplied group, which would delete the healthy channels.
    expect(postedBody.posts[0].group).not.toBe('group-1');
  });

  it('keeps the stored group when the edited channel is still connected', async () => {
    h.existing = {
      group: 'group-1',
      integration: 'int1',
      posts: [
        {
          id: 'post-1',
          state: 'QUEUE',
          publishDate: '2030-01-01T10:00:00.000Z',
        },
      ],
    };
    renderModal();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /save draft/i }));
    });

    await waitFor(() => expect(postCalls()).toBe(1));
    const postCall = (h.fetchImpl as any).mock.calls.find(
      (c: any[]) => c[0] === '/posts'
    );
    const postedBody = JSON.parse(postCall[1].body);
    expect(postedBody.posts[0].integration).toEqual({ id: 'int1' });
    expect(postedBody.posts[0].group).toBe('group-1');
  });

  it('saves a template applied on a disconnected-post recovery under a fresh group', async () => {
    // A recovery page passes an empty channel list because the stored channel is
    // gone. Applying a template selects a healthy channel, so the selection is
    // non-empty — the recovery decision must still come from the missing stored
    // channel, not from an empty selection.
    h.existing = {
      group: 'group-1',
      integration: 'channel-1',
      posts: [
        {
          id: 'post-1',
          state: 'QUEUE',
          publishDate: '2030-01-01T10:00:00.000Z',
        },
      ],
    };
    h.state.selectedIntegrations = [
      {
        integration: { id: 'int1', providerName: 'X' },
        settings: {},
        ref: { current: {} },
      },
    ];
    h.state.global = [
      { id: 'template-1', content: '<p>Template body</p>', delay: 0, media: [] },
    ];
    h.getAllValues = [
      {
        id: 'int1',
        identifier: 'x-provider',
        settings: {},
        values: [{ id: 'v1', content: 'Template body', delay: 0, media: [] }],
      },
    ];
    renderModal({ integrations: [] });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /save draft/i }));
    });

    await waitFor(() => expect(postCalls()).toBe(1));
    const postCall = (h.fetchImpl as any).mock.calls.find(
      (c: any[]) => c[0] === '/posts'
    );
    const postedBody = JSON.parse(postCall[1].body);
    expect(postedBody.posts[0].integration).toEqual({ id: 'int1' });
    // The server soft-deletes every post in the supplied group, so a recovery
    // save must never send the stored group even when a template selected a
    // healthy channel.
    expect(postedBody.posts[0].group).not.toBe('group-1');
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

  it('posts an undated existing draft now without selecting a date', async () => {
    h.existing = {
      group: 'group-1',
      integration: 'int1',
      posts: [{ state: 'DRAFT', publishDate: null }],
    };
    renderModal();

    fireEvent.click(
      screen.getByRole('button', { name: 'Post now', pressed: false })
    );
    await act(async () => {
      fireEvent.click(scheduleButton());
    });

    await waitFor(() => expect(postCalls()).toBe(1));
    expect(h.toasterShow).not.toHaveBeenCalledWith(
      'Choose a date before scheduling this draft',
      'warning'
    );
    const postCall = (h.fetchImpl as any).mock.calls.find(
      (call: any[]) => call[0] === '/posts'
    );
    expect(JSON.parse(postCall[1].body).type).toBe('now');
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

  // KAN-656 — a retry after an ambiguous failure must reuse the submit's key
  // and the same payload (the server binds the key to the payload fingerprint).
  it('KAN-656: retries a failed submit with the same x-idempotency-key and body', async () => {
    // A future date keeps the payload stable across the two attempts (an
    // untouched expired date is snapped forward on each submit).
    h.state.date = dayjs().add(1, 'day');
    let fail = true;
    h.fetchImpl = vi.fn(async (url: string) => {
      if (url === '/posts/valid') return res(true, 200, VALID_OK);
      if (url === '/posts') {
        return fail
          ? res(false, 502, { message: 'bad gateway' })
          : res(true, 200, {});
      }
      return res(true, 200, {});
    });

    renderModal();
    await act(async () => {
      fireEvent.click(scheduleButton());
    });
    await waitFor(() => expect(postCalls()).toBe(1));
    await waitFor(() =>
      expect((scheduleButton() as HTMLButtonElement).disabled).toBe(false)
    );

    fail = false;
    await act(async () => {
      fireEvent.click(scheduleButton());
    });
    await waitFor(() => expect(postCalls()).toBe(2));

    const calls = (h.fetchImpl as any).mock.calls.filter(
      (c: any[]) => c[0] === '/posts'
    );
    const keys = calls.map((c: any[]) => c[1]?.headers?.['x-idempotency-key']);
    const bodies = calls.map((c: any[]) => JSON.parse(c[1].body));
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    expect(bodies[1]).toEqual(bodies[0]);
    expect(bodies[1].posts[0].group).toBe(bodies[0].posts[0].group);
  });

  // KAN-656 — a 409 means the key already belongs to a create; retrying it
  // would loop, so ask for a refresh and leave the submit locked.
  it('KAN-656: handles a 409 by asking for a refresh and keeping the submit locked', async () => {
    h.fetchImpl = vi.fn(async (url: string) => {
      if (url === '/posts/valid') return res(true, 200, VALID_OK);
      if (url === '/posts')
        return res(false, 409, { message: 'This post is already being created' });
      return res(true, 200, {});
    });

    renderModal();
    await act(async () => {
      fireEvent.click(scheduleButton());
    });
    await waitFor(() => expect(postCalls()).toBe(1));

    await waitFor(() =>
      expect(h.toasterShow).toHaveBeenCalledWith(
        'We are experiencing some difficulty, try to refresh the page',
        'warning'
      )
    );
    expect(h.toasterShow).not.toHaveBeenCalledWith(
      'This post is already being created',
      'warning'
    );
    await waitFor(() =>
      expect((scheduleButton() as HTMLButtonElement).disabled).toBe(true)
    );
  });
  it.each([
    { failureUrl: '/posts/valid', malformed: false, expectedPostCalls: 0 },
    { failureUrl: '/posts/valid', malformed: true, expectedPostCalls: 0 },
  ])(
    'releases the loading lock when $failureUrl fails (malformed: $malformed)',
    async ({ failureUrl, malformed, expectedPostCalls }) => {
      h.fetchImpl = vi.fn(async (url: string) => {
        if (url === failureUrl) {
          if (malformed) {
            return {
              ok: true,
              json: async () => {
                throw new SyntaxError('Invalid JSON');
              },
            };
          }
          throw new Error('Network unavailable');
        }
        if (url === '/posts/valid') return res(true, 200, VALID_OK);
        return res(true, 200, {});
      });

      renderModal();
      await act(async () => {
        fireEvent.click(scheduleButton());
      });

      await waitFor(() =>
        expect(h.toasterShow).toHaveBeenCalledWith(
          'Failed to save your post',
          'warning'
        )
      );
      expect(postCalls()).toBe(expectedPostCalls);
      expect(h.closeAll).not.toHaveBeenCalled();
      await waitFor(() =>
        expect((scheduleButton() as HTMLButtonElement).disabled).toBe(false)
      );
      expect(h.state.setSubmissionPending).toHaveBeenLastCalledWith(false);
    }
  );

  it('unfreezes submission when validation rejects so a later upload can attach', async () => {
    h.state.setSubmissionPending = vi.fn((pending: boolean) => {
      h.state.submissionPending = pending;
    });
    h.fetchImpl = vi.fn(async (url: string) => {
      if (url === '/posts/valid') {
        throw new Error('Network unavailable');
      }
      return res(true, 200, {});
    });

    renderModal();
    await act(async () => {
      fireEvent.click(scheduleButton());
    });

    await waitFor(() =>
      expect(h.toasterShow).toHaveBeenCalledWith(
        'Failed to save your post',
        'warning'
      )
    );
    // Validation rejected before POST /posts, so the payload is no longer
    // frozen and a completed upload must still be attachable.
    expect(h.state.submissionPending).toBe(false);
    expect(h.state.setSubmissionPending).toHaveBeenNthCalledWith(1, true);
    expect(h.state.setSubmissionPending).toHaveBeenLastCalledWith(false);
  });

  it('keeps the loading lock after an ambiguous final save rejection', async () => {
    const mutate = vi.fn();
    let saveAttempts = 0;
    h.fetchImpl = vi.fn(async (url: string) => {
      if (url === '/posts/valid') return res(true, 200, VALID_OK);
      if (url === '/posts' && ++saveAttempts === 1) {
        throw new TypeError('Failed to fetch');
      }
      return res(true, 200, {});
    });

    renderModal({ mutate });
    await act(async () => {
      fireEvent.click(scheduleButton());
    });

    await waitFor(() =>
      expect(h.toasterShow).toHaveBeenCalledWith(
        'We are experiencing some difficulty, try to refresh the page',
        'warning'
      )
    );
    await act(async () => {
      fireEvent.click(scheduleButton());
    });

    expect(postCalls()).toBe(1);
    expect(mutate).toHaveBeenCalled();
    expect((scheduleButton() as HTMLButtonElement).disabled).toBe(true);
    // The post request started, so a late upload must still be diverted to
    // Files rather than mutating the in-flight payload.
    expect(h.state.setSubmissionPending).toHaveBeenCalledWith(true);
    expect(h.state.setSubmissionPending).not.toHaveBeenCalledWith(false);
  });

  // KAN-1810 — once the payload is frozen, a late upload can no longer be
  // attached; the editor relies on this flag to surface it instead.
  it('freezes the submission before the payload snapshot and keeps it frozen after a successful save', async () => {
    renderModal();
    await act(async () => {
      fireEvent.click(scheduleButton());
    });
    await waitFor(() => expect(postCalls()).toBe(1));

    expect(h.state.setSubmissionPending).toHaveBeenCalledWith(true);
    expect(h.state.setSubmissionPending).not.toHaveBeenCalledWith(false);
  });

  it('clears the frozen submission when validation keeps the modal open', async () => {
    h.fetchImpl = vi.fn(async (url: string) => {
      if (url === '/posts/valid') return res(false, 500, { message: 'nope' });
      return res(true, 200, {});
    });

    renderModal();
    await act(async () => {
      fireEvent.click(scheduleButton());
    });
    await waitFor(() => expect(h.toasterShow).toHaveBeenCalled());

    expect(h.state.setSubmissionPending).toHaveBeenNthCalledWith(1, true);
    expect(h.state.setSubmissionPending).toHaveBeenLastCalledWith(false);
  });

  it('does not submit while a Composer upload or media generation is pending', async () => {
    h.state.hasPendingOperations = () => true;

    renderModal();
    await act(async () => {
      fireEvent.click(scheduleButton());
    });

    expect(postCalls()).toBe(0);
    expect((h.runPreflightImpl as any)).not.toHaveBeenCalled();
    expect(h.toasterShow.mock.calls.flat()).toContain(
      'Upload current in progress, please wait and then try again.'
    );
  });

  it('re-checks pending media that starts during preflight before server validation', async () => {
    let pending = false;
    h.state.hasPendingOperations = () => pending;
    h.runPreflightImpl = vi.fn(async () => {
      // Simulate a second editor starting an upload while preflight is in flight.
      pending = true;
      return PASSING_PREFLIGHT;
    });

    renderModal();
    await act(async () => {
      fireEvent.click(scheduleButton());
    });

    expect(postCalls()).toBe(0);
    expect(
      (h.fetchImpl as any).mock.calls.filter(
        (c: any[]) => c[0] === '/posts/valid'
      )
    ).toHaveLength(0);
    expect(h.toasterShow.mock.calls.flat()).toContain(
      'Upload current in progress, please wait and then try again.'
    );
  });

  it('re-checks pending media that starts during server validation before sending the payload', async () => {
    let pending = false;
    h.state.hasPendingOperations = () => pending;
    h.fetchImpl = vi.fn(async (url: string) => {
      if (url === '/posts/valid') {
        // Simulate a second editor starting an upload while validation is in flight.
        pending = true;
        return res(true, 200, VALID_OK);
      }
      if (url === '/posts') return res(true, 200, {});
      return res(true, 200, {});
    });

    renderModal();
    await act(async () => {
      fireEvent.click(scheduleButton());
    });

    expect(h.fetchImpl).toHaveBeenCalledWith('/posts/valid', expect.anything());
    expect(postCalls()).toBe(0);
    expect(h.toasterShow.mock.calls.flat()).toContain(
      'Upload current in progress, please wait and then try again.'
    );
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

  const openPublishedChoice = async () => {
    h.existing = {
      group: 'group-1',
      integration: { id: 'int1' },
      posts: [{ state: 'PUBLISHED' }],
    };
    renderModal();
    fireEvent.click(
      screen.getByRole('button', { name: 'Post now', pressed: false })
    );
    await act(async () => {
      fireEvent.click(scheduleButton());
    });
    await waitFor(() => expect(h.openModal).toHaveBeenCalledTimes(1));
    return h.openModal.mock.calls[0][0];
  };

  it('releases the loading lock without saving when the published choice is dismissed', async () => {
    const options = await openPublishedChoice();
    expect(options.onClose).toBeTypeOf('function');

    await act(async () => {
      options.onClose();
    });

    await waitFor(() =>
      expect((scheduleButton() as HTMLButtonElement).disabled).toBe(false)
    );
    expect(h.fetchImpl).not.toHaveBeenCalled();
    expect(h.closeAll).not.toHaveBeenCalled();
  });

  it.each([
    { choice: 'Just update the post details', expectedType: 'update' },
    { choice: 'Republish the post', expectedType: 'now' },
  ])(
    'closes the published choice after $choice',
    async ({ choice, expectedType }) => {
      const options = await openPublishedChoice();
      expect(options.children).toBeTypeOf('function');
      const close = vi.fn(() => options.onClose());
      render(options.children(close));

      fireEvent.click(screen.getByRole('button', { name: choice }));

      await waitFor(() => expect(postCalls()).toBe(1));
      expect(close).toHaveBeenCalledTimes(1);
      const postCall = (h.fetchImpl as any).mock.calls.find(
        (call: any[]) => call[0] === '/posts'
      );
      expect(JSON.parse(postCall[1].body).type).toBe(expectedType);
    }
  );

  it('applies a resolved default only when automatic dating is enabled', async () => {
    h.defaultPostDate = { date: '2026-06-01T01:20:00' };
    renderModal({ autoDate: true });

    await waitFor(() => expect(h.state.setDate).toHaveBeenCalled());
    expect(h.state.setDate.mock.calls[0][0].toISOString()).toBe(
      '2026-06-01T01:20:00.000Z'
    );
  });

  it('does not replace a user-picked date when automatic dating is enabled', async () => {
    h.defaultPostDate = { date: '2026-06-01T01:20:00' };
    h.state.dateUserPicked = true;
    renderModal({ autoDate: true });

    await act(async () => Promise.resolve());
    expect(h.state.setDate).not.toHaveBeenCalled();
  });

  it('does not replace an explicitly supplied date', async () => {
    h.defaultPostDate = { date: '2026-06-01T01:20:00' };
    renderModal({ autoDate: false });

    await act(async () => Promise.resolve());
    expect(h.state.setDate).not.toHaveBeenCalled();
  });

  it('arms the beforeunload guard only after a loaded post changes', async () => {
    h.state.activateExitButton = true;
    h.existing = {
      group: 'group-1',
      integration: 'int1',
      posts: [{ id: 'post-1', state: 'QUEUE' }],
    };
    h.state.global = [{ id: 'g1', content: '', delay: 0, media: [] }];
    h.state.internal = [
      {
        integration: { id: 'int1' },
        integrationValue: [
          { id: 'v1', content: '<p>loaded</p>', delay: 0, media: [] },
        ],
      },
    ];

    const addSpy = vi.spyOn(window, 'addEventListener');
    const view = renderModal();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(
      addSpy.mock.calls.some((c) => c[0] === 'beforeunload')
    ).toBe(false);

    h.state.internal = [
      {
        ...h.state.internal[0],
        integrationValue: [
          { ...h.state.internal[0].integrationValue[0], content: '<p>edited</p>' },
        ],
      },
    ];
    view.rerender(<ManageModal {...(modalProps() as any)} />);

    await waitFor(() =>
      expect(
        addSpy.mock.calls.some((c) => c[0] === 'beforeunload')
      ).toBe(true)
    );
    addSpy.mockRestore();
  });

  it.each([undefined, 'agent-draft-group'])(
    'arms the beforeunload guard for onlyValues content with group %s',
    async (group) => {
      h.state.activateExitButton = true;
      h.existing = {
        group,
        integration: group ? 'int1' : undefined,
        posts: group ? [{ id: 'agent-post-1', state: 'DRAFT' }] : [],
      };
      h.state.global = [
        {
          id: 'handoff-1',
          content: '<p>Handed off from the assistant</p>',
          delay: 0,
          media: [],
        },
      ];
      const addSpy = vi.spyOn(window, 'addEventListener');

      renderModal({
        onlyValues: [{ content: 'Handed off from the assistant' }],
      });

      await waitFor(() =>
        expect(
          addSpy.mock.calls.some((call) => call[0] === 'beforeunload')
        ).toBe(true)
      );
      addSpy.mockRestore();
    }
  );

  it('does not recapture a saved baseline when provider refs remount after edits', async () => {
    h.state.activateExitButton = true;
    h.existing = {
      group: 'group-1',
      integration: 'int1',
      posts: [{ id: 'post-1', state: 'QUEUE' }],
    };
    h.state.global = [{ id: 'g1', content: '<p>loaded</p>', delay: 0, media: [] }];
    const addSpy = vi.spyOn(window, 'addEventListener');
    const removeSpy = vi.spyOn(window, 'removeEventListener');
    const guardActive = () =>
      addSpy.mock.calls.filter((call) => call[0] === 'beforeunload').length >
      removeSpy.mock.calls.filter((call) => call[0] === 'beforeunload').length;
    const view = renderModal();

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(guardActive()).toBe(false);

    h.state.global = [{ id: 'g1', content: '<p>edited</p>', delay: 0, media: [] }];
    view.rerender(<ManageModal {...(modalProps() as any)} />);
    await waitFor(() => expect(guardActive()).toBe(true));

    h.state.selectedIntegrations[0].ref = { current: null };
    view.rerender(<ManageModal {...(modalProps() as any)} />);
    h.state.selectedIntegrations[0].ref = { current: {} };
    view.rerender(<ManageModal {...(modalProps() as any)} />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(guardActive()).toBe(true);
  });

  it('waits for late design catalogs before capturing the saved baseline', async () => {
    h.state.activateExitButton = true;
    h.existing = {
      group: 'group-1',
      integration: 'int1',
      posts: [{ id: 'post-1', state: 'QUEUE' }],
    };
    h.state.global = [
      {
        id: 'g1',
        content: '<p>loaded</p>',
        delay: 0,
        media: [{ id: 'media-1', path: '/media/design.png' }],
      },
    ];
    const addSpy = vi.spyOn(window, 'addEventListener');
    const view = renderModal();

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(
      addSpy.mock.calls.some((call) => call[0] === 'beforeunload')
    ).toBe(false);

    h.state.designFormatReadiness = { g1: true };
    h.state.designAttachments = {
      'g1:media-1': {
        design: { id: 'design-1', name: 'Campaign' },
        sourceFileId: 'media-1',
        sourceOutputId: null,
        formats: [],
      },
    };
    view.rerender(<ManageModal {...(modalProps() as any)} />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(
      addSpy.mock.calls.some((call) => call[0] === 'beforeunload')
    ).toBe(false);
  });

  it('captures an edit-mode baseline immediately when only internal values have media', async () => {
    h.state.activateExitButton = true;
    h.existing = {
      group: 'group-1',
      integration: 'int1',
      posts: [{ id: 'post-1', state: 'QUEUE' }],
    };
    h.state.global = [{ id: 'g1', content: '', delay: 0, media: [] }];
    h.state.internal = [
      {
        integration: { id: 'int1' },
        integrationValue: [
          {
            id: 'v1',
            content: '<p>loaded</p>',
            delay: 0,
            media: [{ id: 'media-1', path: '/media/design.png' }],
          },
        ],
      },
    ];
    const addSpy = vi.spyOn(window, 'addEventListener');
    const view = renderModal();

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(
      addSpy.mock.calls.some((call) => call[0] === 'beforeunload')
    ).toBe(false);

    h.state.internal = [
      {
        ...h.state.internal[0],
        integrationValue: [
          {
            ...h.state.internal[0].integrationValue[0],
            content: '<p>edited immediately</p>',
          },
        ],
      },
    ];
    view.rerender(<ManageModal {...(modalProps() as any)} />);

    await waitFor(() =>
      expect(
        addSpy.mock.calls.some((call) => call[0] === 'beforeunload')
      ).toBe(true)
    );
  });

  it('arms the guard when a channel has no registered provider component', async () => {
    h.state.activateExitButton = true;
    h.state.selectedIntegrations[0].integration.identifier = 'missing-provider';
    h.state.selectedIntegrations[0].ref = { current: null };
    const addSpy = vi.spyOn(window, 'addEventListener');

    renderModal();

    await waitFor(() =>
      expect(
        addSpy.mock.calls.some((call) => call[0] === 'beforeunload')
      ).toBe(true)
    );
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

  it('falls through to /posts/valid when the click-time preflight fails', async () => {
    h.runPreflightImpl = vi.fn(async () => null);

    renderModal();
    await act(async () => {
      fireEvent.click(scheduleButton());
    });

    await waitFor(() => expect(h.runPreflightImpl).toHaveBeenCalledTimes(1));
    expect(h.fetchImpl).toHaveBeenCalledWith(
      '/posts/valid',
      expect.objectContaining({ method: 'POST' })
    );
    await waitFor(() => expect(postCalls()).toBe(1));
  });

  it('checks-only results submit through /posts/valid without a Proceed dialog', async () => {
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
          findings: [],
        },
      ],
      blocking: [],
    }));

    renderModal();
    await act(async () => {
      fireEvent.click(scheduleButton());
    });

    await waitFor(() => expect(postCalls()).toBe(1));
    expect(screen.queryByTestId('preflight-panel')).toBeNull();
    expect(screen.queryByText('Proceed')).toBeNull();
    expect(h.runPreflightImpl).toHaveBeenCalledTimes(1);
    expect(h.fetchImpl).toHaveBeenCalledWith(
      '/posts/valid',
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('shows inline findings before Schedule and runs the latest debounced check in the background', async () => {
    const finding = {
      code: 'invalid_settings',
      severity: 'block',
      integrationId: 'int1',
      providerIdentifier: 'x-provider',
      field: 'title',
      params: { platform: 'X' },
    };
    h.preflightData = {
      passed: false,
      results: [
        {
          integrationId: 'int1',
          identifier: 'x-provider',
          name: 'Account name',
          platform: 'X',
          valid: false,
          warnings: [],
          blocks: ['Title is required'],
          findings: [finding],
        },
      ],
      blocking: [],
    };
    h.preflightData.blocking = [h.preflightData.results[0]];

    const view = renderModal();
    expect(screen.getByTestId('preflight-panel')).toBeTruthy();
    expect(h.runPreflightImpl).not.toHaveBeenCalled();

    h.state.global = [
      { id: 'g1', content: '<p>changed</p>', delay: 0, media: [] },
    ];
    view.rerender(<ManageModal {...({ mutate: vi.fn(), dummy: false } as any)} />);
    await act(async () => {
      await h.inlinePreflightCallback();
    });

    expect(h.runPreflightImpl).toHaveBeenCalledTimes(1);
    expect(h.runPreflightImpl).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'schedule' }),
      { background: true, signal: expect.any(AbortSignal) }
    );
  });

  it('starts with the inline checklist folded on short laptop viewports', () => {
    const restoreViewport = mockShortDesktopViewport();
    h.preflightData = PASSING_PREFLIGHT;

    try {
      renderModal();
      expect(
        screen.getByTestId('preflight-panel').getAttribute('data-expanded')
      ).toBe('false');
    } finally {
      restoreViewport();
    }
  });

  it('expands a folded inline checklist when a Schedule attempt is blocked', async () => {
    const restoreViewport = mockShortDesktopViewport();
    const blocking = {
      passed: false,
      results: [
        {
          integrationId: 'int1',
          identifier: 'x-provider',
          name: 'Account name',
          platform: 'X',
          valid: false,
          warnings: [] as never[],
          blocks: ['Title is required'],
          findings: [
            {
              code: 'invalid_settings',
              severity: 'block',
              integrationId: 'int1',
              providerIdentifier: 'x-provider',
              field: 'title',
              params: { platform: 'X' },
            },
          ],
        },
      ],
      blocking: [] as any[],
    };
    blocking.blocking = [blocking.results[0]];
    h.preflightData = blocking;
    h.runPreflightImpl = vi.fn(async () => blocking);

    try {
      renderModal();
      expect(
        screen.getByTestId('preflight-panel').getAttribute('data-expanded')
      ).toBe('false');

      await act(async () => {
        fireEvent.click(scheduleButton());
      });

      await waitFor(() =>
        expect(
          screen.getByTestId('preflight-panel').getAttribute('data-expanded')
        ).toBe('true')
      );
      expect(postCalls()).toBe(0);
    } finally {
      restoreViewport();
    }
  });

  it('keeps a blocking Schedule attempt in the expanded inline panel and routes its fix action', async () => {
    const finding = {
      code: 'invalid_settings',
      severity: 'block',
      integrationId: 'int1',
      providerIdentifier: 'x-provider',
      field: 'title',
      params: { platform: 'X' },
    };
    const blocking = {
      passed: false,
      results: [
        {
          integrationId: 'int1',
          identifier: 'x-provider',
          name: 'Account name',
          platform: 'X',
          valid: false,
          warnings: [] as never[],
          blocks: ['Title is required'],
          findings: [finding],
        },
      ],
      blocking: [] as any[],
    };
    blocking.blocking = [blocking.results[0]];
    h.preflightData = blocking;
    h.runPreflightImpl = vi.fn(async () => blocking);
    const fix = vi.fn();
    h.state.selectedIntegrations[0].ref.current.fix = fix;

    renderModal();
    await act(async () => {
      fireEvent.click(scheduleButton());
    });

    await waitFor(() => expect(h.runPreflightImpl).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('preflight-panel').getAttribute('data-expanded')).toBe('true');
    expect(postCalls()).toBe(0);
    expect(
      (h.fetchImpl as any).mock.calls.filter((call: any[]) => call[0] === '/posts/valid')
    ).toHaveLength(0);
    expect(h.openModal).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('preflight-fix'));
    expect(fix).toHaveBeenCalledWith('title');
  });

  it('opens the existing media picker from an inline finding', () => {
    vi.useFakeTimers();
    const finding = {
      code: 'media_required',
      severity: 'block',
      integrationId: 'int1',
      providerIdentifier: 'instagram',
      field: 'media',
      params: { platform: 'Instagram' },
    };
    h.preflightData = {
      passed: false,
      results: [
        {
          integrationId: 'int1',
          identifier: 'instagram',
          name: 'Account name',
          platform: 'Instagram',
          valid: false,
          warnings: [],
          blocks: ['Should have at least one media'],
          findings: [finding],
        },
      ],
      blocking: [],
    };
    const root = document.createElement('div');
    root.id = 'social-content';
    const picker = document.createElement('button');
    picker.setAttribute('data-composer-media-picker', '');
    const open = vi.fn();
    picker.onclick = open;
    root.appendChild(picker);
    document.body.appendChild(root);
    renderModal();

    fireEvent.click(screen.getByTestId('preflight-fix'));
    act(() => vi.runAllTimers());

    expect(h.state.setCurrent).toHaveBeenCalledWith('global');
    expect(h.state.setHide).toHaveBeenCalledWith(false);
    expect(open).toHaveBeenCalledTimes(1);
    root.remove();
    vi.useRealTimers();
  });

  it('focuses the real Tiptap contenteditable from Edit caption', async () => {
    h.preflightData = {
      passed: false,
      results: [
        {
          integrationId: 'int1',
          identifier: 'x-provider',
          name: 'Account name',
          platform: 'X',
          valid: false,
          warnings: [],
          blocks: ['Post is too long'],
          findings: [
            {
              code: 'too_long',
              severity: 'block',
              integrationId: 'int1',
              providerIdentifier: 'x-provider',
              field: 'content',
              params: { platform: 'X' },
            },
          ],
        },
      ],
      blocking: [],
    };
    const root = document.createElement('div');
    root.id = 'social-content';
    const host = document.createElement('div');
    root.appendChild(host);
    document.body.appendChild(root);
    const editorRoot = createRoot(host);
    await act(async () => {
      editorRoot.render(<RealTiptapEditor />);
    });
    const editable = await waitFor(() => {
      const element = host.querySelector<HTMLElement>(
        '[data-composer-content] [contenteditable="true"]'
      );
      if (!element) throw new Error('Tiptap contenteditable not mounted');
      return element;
    });
    renderModal();

    fireEvent.click(screen.getByTestId('preflight-fix'));

    await waitFor(() => expect(document.activeElement).toBe(editable));
    await act(async () => editorRoot.unmount());
    root.remove();
  });

  it('focuses an existing remove control for too many media without opening the picker or deleting', () => {
    vi.useFakeTimers();
    h.preflightData = {
      passed: false,
      results: [
        {
          integrationId: 'int1',
          identifier: 'instagram',
          name: 'Account name',
          platform: 'Instagram',
          valid: true,
          warnings: ['Too many'],
          blocks: [],
          findings: [
            {
              code: 'too_many_media',
              severity: 'check',
              integrationId: 'int1',
              providerIdentifier: 'instagram',
              field: 'media',
              params: { platform: 'Instagram', maxMedia: 1 },
            },
          ],
        },
      ],
      blocking: [],
    };
    const root = document.createElement('div');
    root.id = 'social-content';
    const picker = document.createElement('button');
    picker.setAttribute('data-composer-media-picker', '');
    const open = vi.fn();
    picker.onclick = open;
    const remove = document.createElement('button');
    remove.setAttribute('data-composer-media-remove', '');
    const removeMedia = vi.fn();
    remove.onclick = removeMedia;
    root.append(picker, remove);
    document.body.appendChild(root);
    renderModal();

    fireEvent.click(screen.getByTestId('preflight-fix'));
    act(() => vi.runAllTimers());

    expect(document.activeElement).toBe(remove);
    expect(open).not.toHaveBeenCalled();
    expect(removeMedia).not.toHaveBeenCalled();
    root.remove();
    vi.useRealTimers();
  });

  it('opens existing media settings for invalid media instead of the add picker', () => {
    h.preflightData = {
      passed: false,
      results: [
        {
          integrationId: 'int1',
          identifier: 'pinterest',
          name: 'Account name',
          platform: 'Pinterest',
          valid: false,
          warnings: [],
          blocks: ['Invalid media'],
          findings: [
            {
              code: 'media_invalid',
              severity: 'block',
              integrationId: 'int1',
              providerIdentifier: 'pinterest',
              field: 'media',
              params: { platform: 'Pinterest', message: 'Invalid media' },
            },
          ],
        },
      ],
      blocking: [],
    };
    h.state.global[0].media = [{ id: 'media-1', path: 'video.mp4' }];
    const root = document.createElement('div');
    root.id = 'social-content';
    const picker = document.createElement('button');
    picker.setAttribute('data-composer-media-picker', '');
    const open = vi.fn();
    picker.onclick = open;
    root.appendChild(picker);
    document.body.appendChild(root);
    renderModal();

    fireEvent.click(screen.getByTestId('preflight-fix'));

    expect(h.openModal).toHaveBeenCalledTimes(1);
    expect(h.openModal.mock.calls[0][0].title).toBe('Media Settings');
    expect(open).not.toHaveBeenCalled();
    root.remove();
  });

  it('focuses the media group without choosing an item when several attachments could be invalid', () => {
    vi.useFakeTimers();
    h.preflightData = {
      passed: false,
      results: [
        {
          integrationId: 'int1',
          identifier: 'pinterest',
          name: 'Account name',
          platform: 'Pinterest',
          valid: false,
          warnings: [],
          blocks: ['Invalid media'],
          findings: [
            {
              code: 'media_invalid',
              severity: 'block',
              integrationId: 'int1',
              providerIdentifier: 'pinterest',
              field: 'media',
              params: { platform: 'Pinterest', message: 'Invalid media' },
            },
          ],
        },
      ],
      blocking: [],
    };
    const media = [
      { id: 'media-1', path: 'one.png' },
      { id: 'media-2', path: 'two.png' },
    ];
    h.state.global[0].media = media;
    const root = document.createElement('div');
    root.id = 'social-content';
    const list = document.createElement('div');
    list.tabIndex = -1;
    list.setAttribute('data-composer-media-list', '');
    root.appendChild(list);
    document.body.appendChild(root);
    renderModal();

    fireEvent.click(screen.getByTestId('preflight-fix'));
    act(() => vi.runAllTimers());

    expect(document.activeElement).toBe(list);
    expect(h.openModal).not.toHaveBeenCalled();
    expect(h.state.setGlobalValueMedia).not.toHaveBeenCalled();
    expect(h.state.setInternalValueMedia).not.toHaveBeenCalled();
    expect(h.state.global[0].media).toBe(media);
    root.remove();
    vi.useRealTimers();
  });

  it('focuses the first thread post with media when an earlier post has none', () => {
    vi.useFakeTimers();
    h.preflightData = {
      passed: false,
      results: [
        {
          integrationId: 'int1',
          identifier: 'pinterest',
          name: 'Account name',
          platform: 'Pinterest',
          valid: false,
          warnings: [],
          blocks: ['Invalid media'],
          findings: [
            {
              code: 'media_invalid',
              severity: 'block',
              integrationId: 'int1',
              providerIdentifier: 'pinterest',
              field: 'media',
              params: { platform: 'Pinterest', message: 'Invalid media' },
            },
          ],
        },
      ],
      blocking: [],
    };
    const media = [
      { id: 'media-1', path: 'one.png' },
      { id: 'media-2', path: 'two.png' },
    ];
    h.state.global = [
      { id: 'g1', content: '<p>First</p>', delay: 0, media: [] },
      { id: 'g2', content: '<p>Second</p>', delay: 0, media },
    ];
    const root = document.createElement('div');
    root.id = 'social-content';
    const lists = [document.createElement('div'), document.createElement('div')];
    for (const list of lists) {
      list.tabIndex = -1;
      list.setAttribute('data-composer-media-list', '');
    }
    root.append(...lists);
    document.body.appendChild(root);
    renderModal();

    fireEvent.click(screen.getByTestId('preflight-fix'));
    act(() => vi.runAllTimers());

    expect(document.activeElement).toBe(lists[1]);
    expect(h.openModal).not.toHaveBeenCalled();
    expect(h.state.setGlobalValueMedia).not.toHaveBeenCalled();
    expect(h.state.setInternalValueMedia).not.toHaveBeenCalled();
    expect(h.state.global[1].media).toBe(media);
    root.remove();
    vi.useRealTimers();
  });

  it.each([false, true])(
    'opens and saves alt text for the first missing item (override: %s)',
    async (hasOverride) => {
      h.preflightData = {
        passed: false,
        results: [
          {
            integrationId: 'int1',
            identifier: 'instagram',
            name: 'Account name',
            platform: 'Instagram',
            valid: true,
            warnings: ['Missing alt'],
            blocks: [],
            findings: [
              {
                code: 'missing_alt_text',
                severity: 'check',
                integrationId: 'int1',
                providerIdentifier: 'instagram',
                field: 'alt',
                params: { platform: 'Instagram' },
              },
            ],
          },
        ],
        blocking: [],
      };
      const values = [
        {
          id: 'g1',
          content: '<p>hi</p>',
          delay: 0,
          media: [
            { id: 'media-1', path: 'one.png', alt: 'Existing' },
            { id: 'media-2', path: 'two.png', alt: '' },
          ],
        },
      ];
      h.state.global = hasOverride ? [] : values;
      h.state.internal = hasOverride
        ? [{ integration: { id: 'int1' }, integrationValue: values }]
        : [];
      h.fetchImpl = vi.fn(async (url: string) => {
        if (url === '/files/information') {
          return res(true, 200, {
            id: 'media-2',
            path: 'two.png',
            alt: 'Described',
            thumbnail: '',
          });
        }
        return res(true, 200, {});
      });
      renderModal();

      fireEvent.click(screen.getByTestId('preflight-fix'));

      expect(h.openModal).toHaveBeenCalledTimes(1);
      const modal = h.openModal.mock.calls[0][0];
      expect(modal.title).toBe('Media Settings');
      const close = vi.fn();
      render(<>{modal.children(close)}</>);
      const input = await screen.findByLabelText('Alt Text (for accessibility)');
      await waitFor(() => expect(document.activeElement).toBe(input));
      fireEvent.change(input, { target: { value: 'Described' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

      const expected = [
        { id: 'media-1', path: 'one.png', alt: 'Existing' },
        {
          id: 'media-2',
          path: 'two.png',
          alt: 'Described',
          thumbnail: '',
        },
      ];
      await waitFor(() => {
        if (hasOverride) {
          expect(h.state.setInternalValueMedia).toHaveBeenCalledWith(
            'int1',
            0,
            expected
          );
          expect(h.state.setGlobalValueMedia).not.toHaveBeenCalled();
        } else {
          expect(h.state.setGlobalValueMedia).toHaveBeenCalledWith(0, expected);
          expect(h.state.setInternalValueMedia).not.toHaveBeenCalled();
        }
      });
      const informationCall = (h.fetchImpl as any).mock.calls.find(
        (call: any[]) => call[0] === '/files/information'
      );
      expect(JSON.parse(informationCall[1].body).id).toBe('media-2');
      expect(close).toHaveBeenCalled();
    }
  );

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
    expect(props.instructions).toContain('applies even when the post text is empty');
    expect(props.instructions).toContain('ground the caption you propose in that alt text');
    expect(props.instructions).not.toContain('addPostContentFor');
    expect(props.instructions).not.toContain('addPostFor');
  });

  it('keeps the settings outlet in the editor scroll area without the legacy blue panel', () => {
    const { container } = renderModal();
    const content = container.querySelector('#social-content');
    const settings = container.querySelector('#social-settings');

    expect(content?.contains(settings)).toBe(true);
    expect(container.querySelector('#wrapper-settings')).toBeNull();
    expect(container.querySelector('#social-settings style')).toBeNull();
  });

  it('lists invalid platforms in All mode and selects the channel on demand', () => {
    h.state.selectedIntegrations = [
      {
        integration: {
          id: 'dribbble-1',
          identifier: 'dribbble',
          providerName: 'Dribbble',
          name: 'Design account',
        },
        settings: {},
        ref: { current: {} },
      },
    ];
    h.state.providerValidation = {
      'dribbble-1': { valid: false, errors: ['Title is required'] },
    };

    renderModal();
    fireEvent.click(
      screen.getByRole('button', { name: /dribbble needs 1 detail/i })
    );
    expect(h.state.setCurrent).toHaveBeenCalledWith('dribbble-1');
    expect(screen.queryByText('Design account Settings')).toBeNull();
  });

  it('uses the plural issue label when a platform needs multiple details', () => {
    h.state.selectedIntegrations = [
      {
        integration: {
          id: 'dribbble-1',
          identifier: 'dribbble',
          providerName: 'Dribbble',
          name: 'Design account',
        },
        settings: {},
        ref: { current: {} },
      },
    ];
    h.state.providerValidation = {
      'dribbble-1': {
        valid: false,
        errors: ['Title is required', 'Description is required'],
      },
    };

    renderModal();
    fireEvent.click(
      screen.getByRole('button', { name: /dribbble needs 2 details/i })
    );
    expect(h.state.setCurrent).toHaveBeenCalledWith('dribbble-1');
  });

  it('anchors the Create Post tour on the channel picker for a new post', () => {
    renderModal();

    const anchors = document.querySelectorAll(
      '[data-tour="create-post-channels"]'
    );
    expect(anchors).toHaveLength(1);
    expect(
      anchors[0].querySelector('[data-testid="open-channel-picker"]')
    ).not.toBeNull();
  });

  it('anchors the Create Post tour on the channel strip for an existing post', () => {
    h.existing = {
      group: 'grp-1',
      integration: 'int1',
      posts: [{ state: 'DRAFT', settings: {} }],
      settings: {},
    };
    renderModal();

    const anchors = document.querySelectorAll(
      '[data-tour="create-post-channels"]'
    );
    expect(anchors).toHaveLength(1);
    expect(
      anchors[0].querySelector('[data-testid="close-channel-picker"]')
    ).not.toBeNull();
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

  it('blocks a submit while the channel picker has an uncommitted draft', async () => {
    renderModal();
    fireEvent.click(screen.getByTestId('open-channel-picker'));
    expect(screen.getByTestId('channel-picker-open')).toBeDefined();

    await act(async () => {
      fireEvent.click(scheduleButton());
    });

    expect(h.toasterShow).toHaveBeenCalledWith(
      'Select Done to apply your channel changes before saving',
      'warning'
    );
    expect(postCalls()).toBe(0);
    expect(
      (h.fetchImpl as any).mock.calls.filter(
        (call: any[]) => call[0] === '/posts/valid'
      )
    ).toHaveLength(0);
    expect(screen.getByTestId('channel-picker-open')).toBeDefined();
  });

  it('opens the current channel details when submit-time validation fails', async () => {
    h.state.current = 'int1';
    h.fetchImpl = vi.fn(async (url: string) => {
      if (url === '/posts/valid') {
        return res(true, 200, [
          {
            ...VALID_OK[0],
            valid: false,
            settingsError: 'Title is required',
          },
        ]);
      }
      return res(true, 200, {});
    });
    const fix = vi.fn();
    h.state.selectedIntegrations[0].ref.current.fix = fix;

    renderModal();
    const disclosure = screen.getByRole('button', { name: /X Settings/ });
    expect(disclosure.getAttribute('aria-expanded')).toBe('false');

    await act(async () => {
      fireEvent.click(scheduleButton());
    });

    await waitFor(() =>
      expect(h.toasterShow).toHaveBeenCalledWith(
        expect.stringContaining('Title is required'),
        'warning'
      )
    );
    expect(fix).toHaveBeenCalled();
    expect(disclosure.getAttribute('aria-expanded')).toBe('true');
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

  const saveComposerTemplate = async () => {
    fireEvent.click(
      screen.getByRole('button', { name: 'More save options' })
    );
    fireEvent.click(
      screen.getByRole('menuitem', { name: 'Save as Template' })
    );
    await waitFor(() => expect(h.openModal).toHaveBeenCalled());

    const modal = h.openModal.mock.calls.at(-1)![0];
    render(
      typeof modal.children === 'function'
        ? modal.children(vi.fn())
        : modal.children
    );

    fireEvent.change(
      screen.getByPlaceholderText('e.g. Product launch boilerplate'),
      { target: { value: 'Weekly template' } }
    );
    fireEvent.submit(
      screen
        .getByPlaceholderText('e.g. Product launch boilerplate')
        .closest('form')!
    );

    await waitFor(() =>
      expect(
        (h.fetchImpl as any).mock.calls.some(
          (call: any[]) => call[0] === '/sets'
        )
      ).toBe(true)
    );
    const setCall = (h.fetchImpl as any).mock.calls.find(
      (call: any[]) => call[0] === '/sets'
    );
    return JSON.parse(JSON.parse(setCall[1].body).content);
  };

  // Regression (KAN-833): the composer's Save as Template omitted the repeat
  // interval, so a template saved from a repeating post could never restore it
  // when applied or opened (KAN-803).
  it('saves the composer repeat interval in the template content', async () => {
    h.state.repeater = 7;
    renderModal();

    const content = await saveComposerTemplate();

    expect(content.inter).toBe(7);
  });

  it('omits the repeat interval from the template when there is no repeat', async () => {
    renderModal();

    const content = await saveComposerTemplate();

    expect(content).not.toHaveProperty('inter');
  });
});
