import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, within, waitFor } from '@testing-library/react';
import dayjs from 'dayjs';

// ---------------------------------------------------------------------------
// KAN-861: the composer dismissed its own sub-modals (repeat, post colour,
// templates/signatures library, save-as-template) with `modal.closeAll()`,
// which also closed the composer whenever the composer itself was mounted in a
// modal (calendar duplicate, Sets, campaign templates, file/new-post
// composers) — losing the composed post. These specs drive the real modal
// manager and assert that closing a sub-modal leaves the composer open with its
// content/state intact.
// ---------------------------------------------------------------------------
const h = vi.hoisted(() => ({
  fetchImpl: (..._a: any[]) =>
    Promise.resolve({ ok: true, json: async () => ({}) }) as any,
  runPreflightImpl: (..._a: any[]) => Promise.resolve(null) as any,
  state: {} as any,
  existing: {} as any,
  getAllValues: [] as any[],
  toasterShow: vi.fn(),
  routerPush: vi.fn(),
  aiActive: false,
  defaultPostDate: undefined as any,
  preflightData: null as any,
  inlinePreflightCallback: null as any,
  inlineScheduled: vi.fn(),
  idCounter: 0,
}));

const res = (ok: boolean, status: number, body: any) => ({
  ok,
  status,
  json: async () => body,
});

vi.mock('@postmill-ai/react/translation/get.transation.service.client', async () => {
  const { default: i18next } = await import(
    '@postmill-ai/react/translation/i18next'
  );
  return {
    useT: () =>
      (key: string, fallback?: string) =>
        i18next.t(key, { defaultValue: fallback }),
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
    PreflightPanel: (): null => null,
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

// A monotonic id: several modals are opened in a row, and the store ignores an
// open whose generated id already exists.
vi.mock('@postmill-ai/nestjs-libraries/services/make.is', () => ({
  makeId: () => `test-id-${++h.idCounter}`,
}));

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

// Lightweight stubs for the heavy children. The two pickers expose the
// user's choice so the spec can assert state persisted across the sub-modal.
vi.mock('@postmill-ai/frontend/components/composer/picks.socials.component', () => ({
  PicksSocialsComponent: (): null => null,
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
  BestTimePicker: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/launches/helpers/use.default.post.date', () => ({
  useDefaultPostDate: () => ({ data: h.defaultPostDate }),
}));
vi.mock('@postmill-ai/frontend/components/launches/repeat.component', () => ({
  RepeatComponent: ({ onChange }: any) => (
    <button type="button" onClick={() => onChange(2)}>
      repeat-two-days
    </button>
  ),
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
  ComposerLibraryModal: ({ onClose, onLoadDraft }: any) => (
    <>
      <button type="button" onClick={onClose}>
        apply-library-item
      </button>
      <button
        type="button"
        onClick={() => {
          onLoadDraft('grp-1');
          onClose();
        }}
      >
        load-draft-item
      </button>
    </>
  ),
}));
vi.mock('@postmill-ai/frontend/components/ui/color-picker', () => ({
  ColorPicker: ({ value, onChange }: any) => (
    <>
      <span data-testid="picker-value">{value}</span>
      <button type="button" onClick={() => onChange('#ff1234')}>
        pick-color
      </button>
    </>
  ),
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
  CopilotChat: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/agents/agent.input', () => ({
  Input: (): null => null,
}));

// Real modal manager on purpose — that's what regressed.
import {
  ModalManager,
  useModals,
} from '@postmill-ai/frontend/components/layout/new-modal';
import { ManageModal } from './manage.modal';

// The modal stack lives in a module-level zustand store; unmounting does not
// clear it. Reset it after each spec so one test's dialogs can't leak in.
const CloseModalsOnUnmount = (): null => {
  const { closeAll } = useModals();
  React.useEffect(() => closeAll, [closeAll]);
  return null;
};

const ComposerLauncher = (props: Record<string, any>) => {
  const modal = useModals();
  const { removeLayout, ...manageProps } = props;
  return (
    <button
      data-testid="open-composer"
      onClick={() =>
        modal.openModal({
          id: 'composer',
          title: 'Compose',
          removeLayout,
          fullScreen: removeLayout,
          children: (
            <ManageModal
              {...({ mutate: vi.fn(), dummy: false, ...manageProps } as any)}
            />
          ),
        })
      }
    >
      open composer
    </button>
  );
};

const openComposerInModal = (props: Record<string, any> = {}) => {
  render(
    <ModalManager>
      <CloseModalsOnUnmount />
      <ComposerLauncher {...props} />
    </ModalManager>
  );
  fireEvent.click(screen.getByTestId('open-composer'));
};

const dialogs = () => screen.queryAllByRole('dialog');
const topDialog = () => dialogs()[dialogs().length - 1];
const expectComposerStillOpen = () => {
  expect(dialogs()).toHaveLength(1);
  expect(screen.getByText('Create post')).toBeTruthy();
  expect(screen.getByTestId('providers')).toBeTruthy();
};

describe('ManageModal sub-modals keep the composer open (KAN-861)', () => {
  beforeEach(() => {
    h.idCounter = 0;
    h.toasterShow = vi.fn();
    h.routerPush = vi.fn();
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
    h.runPreflightImpl = vi.fn(async () => null);
    h.fetchImpl = vi.fn(async () => res(true, 200, {}));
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
      setSubmissionPending: vi.fn(),
      repeater: undefined,
      setRepeater: vi.fn(),
      tags: [],
      setTags: vi.fn(),
      selectedIntegrations: [
        {
          integration: { id: 'int1', providerName: 'X' },
          settings: {},
          ref: { current: {} },
        },
      ],
      integrations: [{ id: 'int1', identifier: 'x-provider', name: 'X' }],
      setSelectedIntegrations: vi.fn(),
      locked: false,
      hasPendingOperations: () => false,
      activateExitButton: false,
      setActivateExitButton: vi.fn(),
      setGlobalValueMedia: vi.fn(),
      setInternalValueMedia: vi.fn(),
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

  const openRepeatFromMoreMenu = () => {
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Repeat' }));
  };

  it('closes only the repeat picker and keeps the composed post', () => {
    openComposerInModal();
    expectComposerStillOpen();

    openRepeatFromMoreMenu();
    expect(dialogs()).toHaveLength(2);

    fireEvent.click(within(topDialog()).getByText('repeat-two-days'));

    expect(h.state.setRepeater).toHaveBeenCalledWith(2);
    expectComposerStillOpen();
  });

  it('closes only the post colour picker (More menu) and applies the colour', () => {
    openComposerInModal();

    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Post color' }));
    expect(dialogs()).toHaveLength(2);

    fireEvent.click(within(topDialog()).getByText('pick-color'));
    fireEvent.click(within(topDialog()).getByRole('button', { name: 'Apply' }));

    expectComposerStillOpen();

    // Reopening shows the applied colour — the composer kept its state.
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Post color' }));
    expect(
      within(topDialog()).getByTestId('picker-value').textContent
    ).toBe('#ff1234');
  });

  it('closes only the calendar colour picker and keeps the composed post', () => {
    openComposerInModal();

    fireEvent.click(
      screen.getByRole('button', { name: 'Color on the calendar' })
    );
    expect(dialogs()).toHaveLength(2);

    fireEvent.click(within(topDialog()).getByText('pick-color'));
    fireEvent.click(within(topDialog()).getByRole('button', { name: 'Apply' }));

    expectComposerStillOpen();
  });

  it('closes only the templates & drafts library after applying an item', () => {
    openComposerInModal();

    fireEvent.click(screen.getByRole('button', { name: 'Templates & drafts' }));
    expect(dialogs()).toHaveLength(2);

    fireEvent.click(within(topDialog()).getByText('apply-library-item'));

    expectComposerStillOpen();
  });

  it('closes the removeLayout composer when loading a draft hands off to its route', () => {
    openComposerInModal({ removeLayout: true });
    expect(dialogs()).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Templates & drafts' }));
    expect(dialogs()).toHaveLength(2);

    fireEvent.click(within(topDialog()).getByText('load-draft-item'));

    expect(h.routerPush).toHaveBeenCalledWith('/posts/post/grp-1');
    expect(dialogs()).toHaveLength(0);
  });

  it('closes the removeLayout composer after a successful save', async () => {
    h.state.selectedIntegrations = [];
    h.getAllValues = [];
    h.fetchImpl = vi.fn(async (u: string) =>
      res(true, 200, u === '/posts/valid' ? [] : {})
    );
    openComposerInModal({ removeLayout: true });
    expect(dialogs()).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));

    await waitFor(() => expect(dialogs()).toHaveLength(0));
  });

  it('closes only the save-as-template dialog after saving', async () => {
    openComposerInModal();

    fireEvent.click(
      screen.getByRole('button', { name: 'More save options' })
    );
    fireEvent.click(screen.getByRole('menuitem', { name: 'Save as Template' }));
    await waitFor(() => expect(dialogs()).toHaveLength(2));

    fireEvent.change(
      within(topDialog()).getByPlaceholderText('e.g. Product launch boilerplate'),
      { target: { value: 'My template' } }
    );
    fireEvent.click(within(topDialog()).getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(dialogs()).toHaveLength(1);
    });
    expectComposerStillOpen();
    expect(h.toasterShow).toHaveBeenCalledWith(
      'Template saved successfully',
      'success'
    );
  });

  it('closes only the save-as-template dialog on cancel', async () => {
    openComposerInModal();

    fireEvent.click(
      screen.getByRole('button', { name: 'More save options' })
    );
    fireEvent.click(screen.getByRole('menuitem', { name: 'Save as Template' }));
    await waitFor(() => expect(dialogs()).toHaveLength(2));

    fireEvent.click(within(topDialog()).getByRole('button', { name: 'Cancel' }));

    expectComposerStillOpen();
  });
});
