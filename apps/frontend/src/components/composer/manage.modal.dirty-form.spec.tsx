import 'reflect-metadata';
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UseFormReturn } from 'react-hook-form';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';

dayjs.extend(utc);

type TestPlug = {
  identifier: string;
  delay?: string;
  integrations?: unknown[];
  [key: string]: unknown;
};

type MockButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> & {
  loading?: boolean;
  secondary?: boolean;
  innerClassName?: string;
};

const h = vi.hoisted(() => ({
  shortlink: 'NO',
  internalPlugs: null as TestPlug[] | null,
  secondInternalPlugs: undefined as TestPlug[] | null | undefined,
  internalPlugsError: null as Error | null,
  secondInternalPlugsError: null as Error | null,
  swrOptions: null as unknown,
  form: null as UseFormReturn | null,
  holdReady: false,
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () =>
    (
      key: string,
      fallback?: string,
      params?: Record<string, string | number>
    ) =>
      Object.entries(params || {}).reduce(
        (text, [name, value]) =>
          text.replaceAll(`{{${name}}}`, String(value)),
        fallback || key
      ),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => async () => ({
    ok: true,
    json: async () => ({ internalPlugs: [] as never[] }),
  }),
}));

vi.mock('swr', () => {
  const dataCache = new Map<
    string,
    { source: TestPlug[]; data: { internalPlugs: TestPlug[] } }
  >();
  return {
    default: (_key: string, _fetcher: unknown, options: unknown) => {
      if (!_key.startsWith('internal-')) {
        return { data: undefined, error: null, isLoading: true };
      }
      h.swrOptions = options;
      const secondChannel = _key === 'internal-facebook-2';
      const internalPlugs =
        secondChannel && h.secondInternalPlugs !== undefined
          ? h.secondInternalPlugs
          : h.internalPlugs;
      const error = secondChannel
        ? h.secondInternalPlugsError
        : h.internalPlugsError;
      let data;
      if (internalPlugs) {
        const cached = dataCache.get(_key);
        if (cached?.source !== internalPlugs) {
          dataCache.set(_key, {
            source: internalPlugs,
            data: { internalPlugs },
          });
        }
        data = dataCache.get(_key)!.data;
      } else {
        dataCache.delete(_key);
      }
      return {
        data,
        error,
        isLoading: !internalPlugs && !error,
      };
    },
  };
});

vi.mock('@postmill-ai/frontend/components/composer/content-qa/usePreflight', () => ({
  usePreflight: () => ({
    runPreflight: vi.fn(),
    loading: false,
    data: null as null,
    error: null as null,
    reset: vi.fn(),
  }),
}));

vi.mock('use-debounce', () => ({
  useDebouncedCallback: () => Object.assign(vi.fn(), { cancel: vi.fn() }),
}));

vi.mock('@postmill-ai/frontend/components/composer/content-qa/preflight.panel', () => ({
  PreflightPanel: (): null => null,
}));

vi.mock('@postmill-ai/frontend/components/settings/shortlink-preference.component', () => ({
  useShortlinkPreference: () => ({ data: { shortlink: h.shortlink } }),
}));

vi.mock('@postmill-ai/frontend/components/launches/helpers/use.default.post.date', () => ({
  useDefaultPostDate: () => ({ data: undefined as undefined }),
}));

vi.mock('@postmill-ai/frontend/components/layout/use-ai-active', () => ({
  useAiActive: () => false,
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({
    openModal: vi.fn(),
    closeAll: vi.fn(),
    closeCurrent: vi.fn(),
  }),
}));

vi.mock('@postmill-ai/react/toaster/toaster', () => ({
  useToaster: () => ({ show: vi.fn() }),
}));

vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: vi.fn(async () => true),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock(
  '@postmill-ai/frontend/components/composer/providers/show.all.providers',
  async () => {
    const RealReact = await import('react');
    const { default: FacebookProvider } = await import(
      './providers/facebook/facebook.provider'
    );
    const { useLaunchStore } = await import('./store');
    const { withProvider } = await import('./providers/high.order.provider');
    const { PostComment } = await import('./providers/post-comment.enum');
    const { useFormContext } = await import('react-hook-form');

    const NestedSettings = () => {
      const { register } = useFormContext();
      return RealReact.createElement('input', {
        'aria-label': 'Nested setting',
        ...register('subreddit.0.value'),
      });
    };
    const NestedProvider = withProvider({
      postComment: PostComment.ALL,
      minimumCharacters: [],
      SettingsComponent: NestedSettings,
      maximumCharacters: 100,
    });

    return {
      Providers: [
        { identifier: 'facebook', component: FacebookProvider },
        { identifier: 'facebook-2', component: FacebookProvider },
        { identifier: 'nested', component: NestedProvider },
      ],
      ShowAllProviders: RealReact.forwardRef(
        (_props: Record<string, never>, ref: React.ForwardedRef<unknown>) => {
          const selectedIntegrations = useLaunchStore(
            (state) => state.selectedIntegrations
          );
          RealReact.useImperativeHandle(ref, () => ({
            getAllValues: async () =>
              Promise.all(
                selectedIntegrations.map((selected) =>
                  selected.ref?.current.getValues()
                )
              ),
          }));

          return RealReact.createElement(
            RealReact.Fragment,
            null,
            selectedIntegrations.map((selected) =>
              RealReact.createElement(
                selected.integration.identifier === 'nested'
                  ? NestedProvider
                  : FacebookProvider,
                {
                  id: selected.integration.id,
                  key: selected.integration.id,
                  ref: selected.ref,
                }
              )
            )
          );
        }
      ),
    };
  }
);

vi.mock('@postmill-ai/frontend/components/composer/picks.socials.component', () => ({
  PicksSocialsComponent: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/composer/editor', () => ({
  EditorWrapper: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/composer/select.current', () => ({
  SelectCurrent: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/launches/helpers/date.picker', () => ({
  DatePicker: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/launches/helpers/best-time.picker', () => ({
  BestTimePicker: (): null => null,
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
vi.mock('@postmill-ai/frontend/components/launches/general.preview.component', () => ({
  GeneralPreviewComponent: (): null => null,
}));
vi.mock('@postmill-ai/frontend/components/launches/internal.channels', async () => {
  const { useFormContext } = await import('react-hook-form');
  return {
    InternalChannels: ({
      plugs,
      onReady,
      omittedSavedPlugs = [],
      onRemoveSavedPlug,
    }: {
      plugs: TestPlug[];
      onReady?: () => void;
      omittedSavedPlugs?: TestPlug[];
      onRemoveSavedPlug?: (identifier: string) => void;
    }) => {
      const form = useFormContext();
      const [loaded, setLoaded] = React.useState(false);
      React.useEffect(() => {
        const timer = setTimeout(() => setLoaded(true), 20);
        return () => clearTimeout(timer);
      }, []);
      // Apply a catalog plug's delay once when it (re)appears, not on every
      // provider render: the provider rebuilds `plugs` each render, and
      // re-applying would overwrite the user's edit. The real Plug never
      // writes the delay at all.
      const appliedDelays = React.useRef(new Map<string, unknown>());
      React.useEffect(() => {
        const present = new Set(plugs.map((plug: TestPlug) => plug.identifier));
        for (const identifier of appliedDelays.current.keys()) {
          if (!present.has(identifier)) appliedDelays.current.delete(identifier);
        }
        plugs.forEach((plug: TestPlug) => {
          form.setValue(
            `plug--${plug.identifier}--integrations`,
            plug.integrations ?? []
          );
          if (
            plug.delay !== undefined &&
            appliedDelays.current.get(plug.identifier) !== plug.delay
          ) {
            appliedDelays.current.set(plug.identifier, plug.delay);
            form.setValue(`plug--${plug.identifier}--delay`, plug.delay);
          }
        });
      }, [form, plugs]);
      React.useEffect(() => {
        if (loaded && !h.holdReady) onReady?.();
      }, [loaded, onReady]);
      if (!loaded) return null;
      return (
        <>
          {plugs.map((plug: TestPlug) => (
            <div key={plug.identifier} data-plug-identifier={plug.identifier}>
              <select {...form.register(`plug--${plug.identifier}--delay`)}>
                <option value="0">Immediately</option>
                <option value="3600000">1 hour</option>
              </select>
              <button
                type="button"
                aria-label={`Toggle ${plug.identifier}`}
                onClick={() =>
                  form.setValue(`plug--${plug.identifier}--active`, true, {
                    shouldDirty: true,
                  })
                }
              >
                Toggle
              </button>
            </div>
          ))}
          {omittedSavedPlugs.map((plug: TestPlug) => (
            <button
              key={plug.identifier}
              type="button"
              onClick={() => onRemoveSavedPlug?.(plug.identifier)}
            >
              Remove from post
            </button>
          ))}
        </>
      );
    },
  };
});
vi.mock('@postmill-ai/frontend/components/composer/providers/channel.global.plugs', async () => {
  const { useFormContext } = await import('react-hook-form');
  return {
    ChannelGlobalPlugs: (): null => {
      h.form = useFormContext();
      return null;
    },
  };
});
vi.mock('@postmill-ai/frontend/components/composer/providers/facebook/facebook.preview', () => ({
  FacebookPreview: (): null => null,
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
  Button: ({ children, ...props }: MockButtonProps) => {
    const buttonProps = { ...props };
    delete buttonProps.loading;
    delete buttonProps.secondary;
    delete buttonProps.innerClassName;
    return <button {...buttonProps}>{children}</button>;
  },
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

import { ManageModal } from './manage.modal';
import { useLaunchStore } from './store';
import { ExistingDataContextProvider } from '@postmill-ai/frontend/components/launches/helpers/use.existing.data';
import type { Integrations } from '@postmill-ai/frontend/components/launches/calendar.context';
import type { DesignExportedFormatsResponse } from '@postmill-ai/nestjs-libraries/media/designer-doc/design-exported-formats';

const channel = {
  id: 'channel-1',
  identifier: 'facebook',
  providerName: 'Facebook',
  name: 'Facebook page',
  picture: null,
  additionalSettings: '[]',
  editor: 'normal',
} as Integrations;

const secondChannel = {
  ...channel,
  id: 'channel-2',
  identifier: 'facebook-2',
  name: 'Second Facebook page',
} as Integrations;

const nestedChannel = {
  ...channel,
  id: 'nested-channel',
  identifier: 'nested',
  name: 'Nested provider',
} as Integrations;

const existingData = {
  group: 'group-1',
  integration: channel.id,
  posts: [{ id: 'post-1', state: 'QUEUE', settings: { __type: 'facebook' } }],
  settings: {},
};

const composer = (date?: dayjs.Dayjs) => (
  <ExistingDataContextProvider value={existingData}>
    <ManageModal
      {...({
        mutate: vi.fn(),
        reopenModal: vi.fn(),
        dummy: false,
        integrations: [channel, secondChannel, nestedChannel],
        date,
      } as React.ComponentProps<typeof ManageModal>)}
    />
  </ExistingDataContextProvider>
);

const expectSettled = async (assertion: () => void) => {
  await waitFor(assertion);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  assertion();
};

describe('ManageModal provider-form dirty baseline', () => {
  beforeEach(() => {
    h.shortlink = 'NO';
    h.internalPlugs = [];
    h.secondInternalPlugs = undefined;
    h.internalPlugsError = null;
    h.secondInternalPlugsError = null;
    h.swrOptions = null;
    h.form = null;
    h.holdReady = false;
    useLaunchStore.getState().reset();
    useLaunchStore.getState().setAllIntegrations([channel, secondChannel, nestedChannel]);
    useLaunchStore
      .getState()
      .addOrRemoveSelectedIntegration(channel, { __type: 'facebook' });
    useLaunchStore.getState().setGlobalValue([
      {
        id: 'post-1',
        key: 'post-1-key',
        content: '<p>Loaded caption</p>',
        delay: 0,
        media: [],
      },
    ]);
    useLaunchStore.getState().setCurrent('global');
    useLaunchStore.getState().setActivateExitButton?.(true);
  });

  afterEach(() => {
    cleanup();
    useLaunchStore.getState().reset();
    vi.restoreAllMocks();
  });

  it('stays clean when the short-link preference resolves after a real provider form initializes', async () => {
    const addSpy = vi.spyOn(window, 'addEventListener');
    const view = render(composer());

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.getValues()
          .settings.post_type
      ).toBe('post')
    );

    h.shortlink = 'YES';
    view.rerender(composer());
    await act(async () => {
      await Promise.resolve();
    });

    expect(
      addSpy.mock.calls.some((call) => call[0] === 'beforeunload')
    ).toBe(false);
  });

  it('arms the guard for a store-preserved picked date after remount', async () => {
    const originalDate = dayjs('2030-06-01T10:00:00Z');
    const pickedDate = dayjs('2030-06-02T12:00:00Z');
    act(() => {
      useLaunchStore.getState().setDate(pickedDate);
      useLaunchStore.getState().setDateUserPicked(true);
    });
    const addSpy = vi.spyOn(window, 'addEventListener');
    render(composer(originalDate));

    await waitFor(() =>
      expect(
        addSpy.mock.calls.some((call) => call[0] === 'beforeunload')
      ).toBe(true)
    );
    const event = new Event('beforeunload', { cancelable: true });
    expect(window.dispatchEvent(event)).toBe(false);
  });

  it('waits for the internal plug delay select before capturing the baseline', async () => {
    h.internalPlugs = null;
    const addSpy = vi.spyOn(window, 'addEventListener');
    const view = render(composer());

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(
      useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
    ).toBe(false);

    h.internalPlugs = [{ identifier: 'late-plug' }];
    view.rerender(composer());

    await waitFor(() => {
      const provider = useLaunchStore.getState().selectedIntegrations[0].ref?.current;
      expect(provider.getValues().settings['plug--late-plug--integrations']).toEqual([]);
      expect(provider.getValues().settings['plug--late-plug--delay']).toBe('0');
      expect(provider.isSettingsReady()).toBe(true);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    h.shortlink = 'YES';
    view.rerender(composer());
    await act(async () => {
      await Promise.resolve();
    });

    expect(
      addSpy.mock.calls.some((call) => call[0] === 'beforeunload')
    ).toBe(false);
  });

  it('preserves a provider setting changed before the form becomes ready as an edit', async () => {
    h.internalPlugs = null;
    const view = render(composer());
    await screen.findByText('Post Type');
    const postType = document.querySelector<HTMLSelectElement>(
      'select[name="post_type"]'
    )!;
    expect(
      useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
    ).toBe(false);

    fireEvent.change(postType, { target: { value: 'story' } });
    expect((postType as HTMLSelectElement).value).toBe('story');

    h.internalPlugs = [];
    view.rerender(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const event = new Event('beforeunload', { cancelable: true });
    expect(window.dispatchEvent(event)).toBe(false);
  });

  it('stays clean when an early provider edit returns to its registered default', async () => {
    h.internalPlugs = null;
    const view = render(composer());
    await screen.findByText('Post Type');
    const postType = document.querySelector<HTMLSelectElement>(
      'select[name="post_type"]'
    )!;
    fireEvent.change(postType, { target: { value: 'story' } });
    fireEvent.change(postType, { target: { value: 'post' } });

    h.internalPlugs = [];
    view.rerender(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const event = new Event('beforeunload', { cancelable: true });
    expect(window.dispatchEvent(event)).toBe(true);
  });

  it('arms the guard for content replaced before internal plugs settle', async () => {
    h.internalPlugs = null;
    const addSpy = vi.spyOn(window, 'addEventListener');
    const view = render(composer());

    act(() => {
      useLaunchStore.getState().setGlobalValue([
        {
          id: 'post-1',
          key: 'post-1-key',
          content: '<p>Replacement caption</p>',
          delay: 0,
          media: [],
        },
      ]);
    });
    view.rerender(composer());

    h.internalPlugs = [];
    view.rerender(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );

    await waitFor(() =>
      expect(
        addSpy.mock.calls.some((call) => call[0] === 'beforeunload')
      ).toBe(true)
    );
  });

  it('preserves a nested provider edit made after readiness but before parent capture', async () => {
    act(() => {
      const state = useLaunchStore.getState();
      state.addOrRemoveSelectedIntegration(channel, { __type: 'facebook' });
      state.addOrRemoveSelectedIntegration(nestedChannel, {
        subreddit: [{ value: 'original' }],
      });
      state.setGlobalValue([
        {
          id: 'post-1',
          key: 'post-1-key',
          content: '<p>Loaded caption</p>',
          delay: 0,
          media: [{ id: 'media-1', path: '/media-1.png' }],
        },
      ]);
    });
    render(composer());
    const nestedInput = await screen.findByLabelText('Nested setting');
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );

    fireEvent.change(nestedInput, { target: { value: 'edited' } });
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      useLaunchStore.getState().setDesignFormatReadiness('post-1', true);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(
      useLaunchStore.getState().selectedIntegrations[0].ref?.current.getValues()
        .settings.subreddit[0].value
    ).toBe('edited');
    const event = new Event('beforeunload', { cancelable: true });
    expect(window.dispatchEvent(event)).toBe(false);
  });

  it('preserves a provider setting changed while retried plugs settle', async () => {
    h.internalPlugs = null;
    h.internalPlugsError = new Error('request failed');
    const view = render(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    h.internalPlugsError = null;
    h.internalPlugs = [{ identifier: 'retry-edit-plug' }];
    view.rerender(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(false)
    );
    const postType = document.querySelector<HTMLSelectElement>(
      'select[name="post_type"]'
    )!;
    fireEvent.change(postType, { target: { value: 'story' } });

    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(
      useLaunchStore.getState().selectedIntegrations[0].ref?.current.getValues()
        .settings.post_type
    ).toBe('story');
    const event = new Event('beforeunload', { cancelable: true });
    expect(window.dispatchEvent(event)).toBe(false);
  });

  it('keeps outside-section settings edits out of the recovery baseline', async () => {
    h.internalPlugs = null;
    h.internalPlugsError = new Error('request failed');
    const view = render(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    h.internalPlugsError = null;
    h.internalPlugs = [{ identifier: 'outside-edit-plug' }];
    view.rerender(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(false)
    );
    act(() => {
      useLaunchStore
        .getState()
        .selectedIntegrations[0].ref?.current.setFirstComment(
          'Edited outside the settings section'
        );
    });

    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const event = new Event('beforeunload', { cancelable: true });
    expect(window.dispatchEvent(event)).toBe(false);
  });

  it('restores retry and folds fail-then-succeed internal plugs into an untouched baseline', async () => {
    h.internalPlugs = null;
    h.internalPlugsError = new Error('request failed');
    const view = render(composer());

    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(h.swrOptions).toEqual({
      shouldRetryOnError: expect.any(Function),
    });

    h.internalPlugsError = null;
    h.internalPlugs = [{ identifier: 'retry-plug' }];
    view.rerender(composer());

    await waitFor(() => {
      const provider = useLaunchStore.getState().selectedIntegrations[0].ref?.current;
      expect(provider.getValues().settings['plug--retry-plug--delay']).toBe('0');
      expect(provider.isSettingsReady()).toBe(true);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const event = new Event('beforeunload', { cancelable: true });
    expect(window.dispatchEvent(event)).toBe(true);
  });

  it('uses the modal baseline after provider refs reset before plug recovery', async () => {
    h.internalPlugs = null;
    h.internalPlugsError = new Error('request failed');
    const view = render(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    act(() => {
      useLaunchStore.setState((state) => ({
        selectedIntegrations: state.selectedIntegrations.map((selected, index) =>
          index === 0
            ? { ...selected, settings: { ...selected.settings } }
            : selected
        ),
      }));
    });
    view.rerender(composer());
    h.internalPlugsError = null;
    h.internalPlugs = [{ identifier: 'retry-after-reset-plug' }];
    view.rerender(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(false)
    );

    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const event = new Event('beforeunload', { cancelable: true });
    expect(window.dispatchEvent(event)).toBe(true);
  });

  it('folds plug defaults for two channels with staggered recovery', async () => {
    h.internalPlugs = null;
    h.internalPlugsError = new Error('first request failed');
    h.secondInternalPlugs = null;
    h.secondInternalPlugsError = new Error('second request failed');
    act(() => {
      useLaunchStore
        .getState()
        .addOrRemoveSelectedIntegration(secondChannel, { __type: 'facebook' });
    });
    const view = render(composer());
    await waitFor(() => {
      const selected = useLaunchStore.getState().selectedIntegrations;
      expect(selected).toHaveLength(2);
      expect(selected.every((item) => item.ref?.current.isSettingsReady())).toBe(
        true
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    h.internalPlugsError = null;
    h.internalPlugs = [{ identifier: 'first-retry-plug' }];
    view.rerender(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(false)
    );
    h.secondInternalPlugsError = null;
    h.secondInternalPlugs = [{ identifier: 'second-retry-plug' }];
    view.rerender(composer());

    await waitFor(() => {
      const selected = useLaunchStore.getState().selectedIntegrations;
      expect(
        selected[0].ref?.current.getValues().settings[
          'plug--first-retry-plug--delay'
        ]
      ).toBe('0');
      expect(
        selected[1].ref?.current.getValues().settings[
          'plug--second-retry-plug--delay'
        ]
      ).toBe('0');
      expect(selected.every((item) => item.ref?.current.isSettingsReady())).toBe(
        true
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const event = new Event('beforeunload', { cancelable: true });
    expect(window.dispatchEvent(event)).toBe(true);
  });

  it('keeps edits dirty when internal plugs succeed after an initial failure', async () => {
    h.internalPlugs = null;
    h.internalPlugsError = new Error('request failed');
    const addSpy = vi.spyOn(window, 'addEventListener');
    const view = render(composer());

    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    act(() => {
      useLaunchStore.getState().setGlobalValue([
        {
          id: 'post-1',
          key: 'post-1-key',
          content: '<p>Edited before retry</p>',
          delay: 0,
          media: [],
        },
      ]);
    });
    await waitFor(() =>
      expect(
        addSpy.mock.calls.some((call) => call[0] === 'beforeunload')
      ).toBe(true)
    );

    h.internalPlugsError = null;
    h.internalPlugs = [{ identifier: 'retry-plug' }];
    view.rerender(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const event = new Event('beforeunload', { cancelable: true });
    expect(window.dispatchEvent(event)).toBe(false);
  });

  it('keeps a newly added channel dirty after its provider form mounts', async () => {
    render(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    act(() => {
      useLaunchStore
        .getState()
        .addOrRemoveSelectedIntegration(secondChannel, { __type: 'facebook' });
    });
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[1]?.ref?.current?.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const event = new Event('beforeunload', { cancelable: true });
    expect(window.dispatchEvent(event)).toBe(false);
  });

  it('preserves edits to another channel while a new provider form recovers', async () => {
    h.internalPlugs = [];
    h.secondInternalPlugs = null;
    const addSpy = vi.spyOn(window, 'addEventListener');
    const view = render(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    act(() => {
      useLaunchStore
        .getState()
        .addOrRemoveSelectedIntegration(secondChannel, { __type: 'facebook' });
    });
    const firstChannelUrl = document.querySelector(
      'section[data-id="channel-1"] input[name="url"]'
    )!;
    fireEvent.change(firstChannelUrl, {
      target: { value: 'https://example.com/edited-while-loading' },
    });
    await waitFor(() =>
      expect(
        addSpy.mock.calls.some((call) => call[0] === 'beforeunload')
      ).toBe(true)
    );
    h.secondInternalPlugs = [];
    view.rerender(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[1]?.ref?.current?.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(
      useLaunchStore.getState().selectedIntegrations[0].ref?.current.getValues()
        .settings.url
    ).toBe('https://example.com/edited-while-loading');
    const event = new Event('beforeunload', { cancelable: true });
    expect(window.dispatchEvent(event)).toBe(false);
  });

  it('folds late design-catalog data into an untouched baseline', async () => {
    render(composer());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    act(() => {
      useLaunchStore.getState().setDesignAttachment('post-1:file-1', {
        design: { id: 'design-1' },
      } as DesignExportedFormatsResponse);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const event = new Event('beforeunload', { cancelable: true });
    expect(window.dispatchEvent(event)).toBe(true);
  });

  it('keeps edits dirty when design-catalog data arrives late', async () => {
    const addSpy = vi.spyOn(window, 'addEventListener');
    render(composer());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    act(() => {
      useLaunchStore.getState().setGlobalValue([
        {
          id: 'post-1',
          key: 'post-1-key',
          content: '<p>Edited before catalog retry</p>',
          delay: 0,
          media: [],
        },
      ]);
    });
    await waitFor(() =>
      expect(
        addSpy.mock.calls.some((call) => call[0] === 'beforeunload')
      ).toBe(true)
    );

    act(() => {
      useLaunchStore.getState().setDesignAttachment('post-1:file-1', {
        design: { id: 'design-1' },
      } as DesignExportedFormatsResponse);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const event = new Event('beforeunload', { cancelable: true });
    expect(window.dispatchEvent(event)).toBe(false);
  });

  it('keeps a plug edit dirty when plug data revalidates', async () => {
    h.internalPlugs = [{ identifier: 'revalidate-plug' }];
    const view = render(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const delay = document.querySelector<HTMLSelectElement>(
      'select[name="plug--revalidate-plug--delay"]'
    )!;
    fireEvent.change(delay, { target: { value: '3600000' } });
    await waitFor(() =>
      expect(
        window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
      ).toBe(false)
    );

    h.internalPlugs = [{ identifier: 'revalidate-plug', label: 'Changed payload' }];
    view.rerender(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(delay.value).toBe('3600000');
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(
      false
    );
  });

  it('keeps a user-created plug toggle dirty when plug data revalidates', async () => {
    h.internalPlugs = [{ identifier: 'toggle-plug' }];
    const view = render(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    fireEvent.click(screen.getByLabelText('Toggle toggle-plug'));
    await waitFor(() =>
      expect(
        window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
      ).toBe(false)
    );

    h.internalPlugs = [{ identifier: 'toggle-plug', label: 'Changed payload' }];
    view.rerender(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(
      useLaunchStore.getState().selectedIntegrations[0].ref?.current.getValues()
        .settings['plug--toggle-plug--active']
    ).toBe(true);
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(
      false
    );
  });

  it('refreshes an untouched plug default after revalidation', async () => {
    h.internalPlugs = [
      { identifier: 'refresh-plug', integrations: [{ id: 'before' }] },
    ];
    const view = render(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const normalized = [{ id: 'normalized' }];
    h.internalPlugs = [
      { identifier: 'refresh-plug', integrations: normalized, label: 'Changed' },
    ];
    view.rerender(composer());
    await waitFor(() => {
      const provider = useLaunchStore.getState().selectedIntegrations[0].ref?.current;
      expect(provider.isSettingsReady()).toBe(true);
      expect(provider.getValues().settings['plug--refresh-plug--integrations']).toEqual(
        normalized
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(
      true
    );
  });

  it('keeps a design-format pick made before initial capture dirty', async () => {
    h.internalPlugs = null;
    act(() => {
      useLaunchStore.getState().setGlobalValue([
        {
          id: 'post-1',
          key: 'post-1-key',
          content: '<p>Loaded caption</p>',
          delay: 0,
          media: [{ id: 'file-1', path: '/file-1.png' }],
        },
      ]);
      useLaunchStore.getState().setDesignAttachment('post-1:file-1', {
        design: { id: 'design-1' },
        sourceFileId: 'file-1',
        sourceOutputId: null,
        formats: [],
      } as DesignExportedFormatsResponse);
      useLaunchStore.getState().setDesignFormatReadiness('post-1', true);
    });
    const view = render(composer());
    await screen.findByText('Post Type');
    expect(
      useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
    ).toBe(false);

    act(() => {
      useLaunchStore
        .getState()
        .setDesignManualSelection('post-1:file-1', channel.id, 'output-1');
    });
    h.internalPlugs = [];
    view.rerender(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(
      false
    );
  });

  it('prunes a mount selection when its attachment is removed before initial capture', async () => {
    h.internalPlugs = null;
    act(() => {
      useLaunchStore.getState().setGlobalValue([
        {
          id: 'post-1',
          key: 'post-1-key',
          content: '<p>Loaded caption</p>',
          delay: 0,
          media: [{ id: 'file-1', path: '/file-1.png' }],
        },
      ]);
      useLaunchStore.getState().setDesignAttachment('post-1:file-1', {
        design: { id: 'design-1' },
        sourceFileId: 'file-1',
        sourceOutputId: null,
        formats: [],
      } as DesignExportedFormatsResponse);
      useLaunchStore
        .getState()
        .setDesignManualSelection('post-1:file-1', channel.id, 'output-1');
      useLaunchStore.getState().setDesignFormatReadiness('post-1', true);
    });
    const view = render(composer());
    await screen.findByText('Post Type');
    expect(
      useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
    ).toBe(false);

    act(() => {
      useLaunchStore.getState().setDesignAttachment('post-1:file-1', null);
    });
    h.internalPlugs = [];
    view.rerender(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(
      true
    );
  });

  it('folds retried plug defaults after an unrelated edit is reverted', async () => {
    h.internalPlugs = null;
    h.internalPlugsError = new Error('request failed');
    const view = render(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    act(() => {
      useLaunchStore.getState().setGlobalValue([
        {
          id: 'post-1',
          key: 'post-1-key',
          content: '<p>Temporary edit</p>',
          delay: 0,
          media: [],
        },
      ]);
    });

    h.internalPlugsError = null;
    h.internalPlugs = [{ identifier: 'retry-after-edit-plug' }];
    view.rerender(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(false)
    );
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    act(() => {
      useLaunchStore.getState().setGlobalValue([
        {
          id: 'post-1',
          key: 'post-1-key',
          content: '<p>Loaded caption</p>',
          delay: 0,
          media: [],
        },
      ]);
    });

    const event = new Event('beforeunload', { cancelable: true });
    expect(window.dispatchEvent(event)).toBe(true);
  });

  it('stays clean when catalog revalidation removes an attachment and its selection', async () => {
    act(() => {
      useLaunchStore.getState().setDesignAttachment('post-1:file-1', {
        design: { id: 'design-1' },
      } as DesignExportedFormatsResponse);
      useLaunchStore
        .getState()
        .setDesignManualSelection('post-1:file-1', channel.id, 'output-1');
    });
    render(composer());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    act(() => {
      useLaunchStore.getState().setDesignAttachment('post-1:file-1', null);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const event = new Event('beforeunload', { cancelable: true });
    expect(window.dispatchEvent(event)).toBe(true);
  });

  it('keeps recovery tracking when a channel is added and later removed', async () => {
    h.internalPlugs = null;
    h.internalPlugsError = new Error('request failed');
    h.secondInternalPlugs = [];
    const view = render(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    h.internalPlugsError = null;
    h.internalPlugs = [{ identifier: 'retry-during-channel-add' }];
    view.rerender(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(false)
    );
    act(() => {
      useLaunchStore
        .getState()
        .addOrRemoveSelectedIntegration(secondChannel, { __type: 'facebook' });
    });
    await waitFor(() => {
      const selected = useLaunchStore.getState().selectedIntegrations;
      expect(selected).toHaveLength(2);
      expect(selected[0].ref?.current.isSettingsReady()).toBe(true);
      expect(selected[1].ref?.current.isSettingsReady()).toBe(true);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    act(() => {
      useLaunchStore
        .getState()
        .addOrRemoveSelectedIntegration(secondChannel, { __type: 'facebook' });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const event = new Event('beforeunload', { cancelable: true });
    expect(window.dispatchEvent(event)).toBe(true);
  });

  it('uses one pre-recovery snapshot across two plug data changes', async () => {
    h.internalPlugs = null;
    h.internalPlugsError = new Error('request failed');
    const view = render(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    h.holdReady = true;
    h.internalPlugsError = null;
    h.internalPlugs = [{ identifier: 'first-change' }];
    view.rerender(composer());
    await waitFor(() => {
      const provider = useLaunchStore.getState().selectedIntegrations[0].ref?.current;
      expect(provider.isSettingsReady()).toBe(false);
      expect(provider.getValues().settings['plug--first-change--delay']).toBe(
        '0'
      );
    });

    h.internalPlugs = [
      { identifier: 'first-change' },
      { identifier: 'second-change' },
    ];
    view.rerender(composer());
    await waitFor(() =>
      expect(
        h.form.getValues()['plug--second-change--delay']
      ).toBe('0')
    );
    h.holdReady = false;
    view.rerender(composer());
    await waitFor(() => {
      const provider = useLaunchStore.getState().selectedIntegrations[0].ref?.current;
      expect(provider.isSettingsReady()).toBe(true);
      expect(
        provider.getValues().settings['plug--second-change--delay']
      ).toBe('0');
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const event = new Event('beforeunload', { cancelable: true });
    expect(window.dispatchEvent(event)).toBe(true);
  });

  it('drops a user-edited plug from the baseline when revalidation removes it', async () => {
    h.internalPlugs = [
      { identifier: 'edit-remove' },
      { identifier: 'remaining' },
    ];
    const view = render(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    const delay = document.querySelector(
      'select[name="plug--edit-remove--delay"]'
    )!;
    fireEvent.change(delay, { target: { value: '3600000' } });
    await waitFor(() =>
      expect(
        window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
      ).toBe(false)
    );

    h.internalPlugs = [{ identifier: 'remaining' }];
    view.rerender(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    await expectSettled(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.getValues()
          .settings['plug--edit-remove--delay']
      ).toBeUndefined()
    );
    await expectSettled(() =>
      expect(
        window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
      ).toBe(true)
    );
  });

  it('preserves an edit to a remaining plug when another plug is removed', async () => {
    h.internalPlugs = [{ identifier: 'stay' }, { identifier: 'gone' }];
    const view = render(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    fireEvent.change(
      document.querySelector('select[name="plug--stay--delay"]')!,
      { target: { value: '3600000' } }
    );
    await waitFor(() =>
      expect(
        window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
      ).toBe(false)
    );

    h.internalPlugs = [{ identifier: 'stay' }];
    view.rerender(composer());
    await waitFor(() =>
      expect(h.form.getValues()['plug--gone--delay']).toBeUndefined()
    );
    const provider = useLaunchStore.getState().selectedIntegrations[0].ref?.current;
    expect(provider.getValues().settings['plug--stay--delay']).toBe('3600000');
    await expectSettled(() =>
      expect(
        window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
      ).toBe(false)
    );
  });

  it('keeps saved plug configuration that the first catalog response omits', async () => {
    h.internalPlugs = [{ identifier: 'available' }];
    useLaunchStore.getState().setSelectedIntegrations([
      {
        selectedIntegrations: channel,
        settings: {
          __type: 'facebook',
          'plug--saved--delay': '3600000',
        },
      },
    ]);
    render(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(
      useLaunchStore.getState().selectedIntegrations[0].ref?.current.getValues()
        .settings['plug--saved--delay']
    ).toBe('3600000');
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(
      true
    );
  });

  it('keeps a saved plug when a later catalog response omits it', async () => {
    h.internalPlugs = [{ identifier: 'saved' }];
    useLaunchStore.getState().setSelectedIntegrations([
      {
        selectedIntegrations: channel,
        settings: {
          __type: 'facebook',
          'plug--saved--delay': '3600000',
        },
      },
    ]);
    const view = render(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    h.internalPlugs = [];
    view.rerender(composer());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    expect(
      useLaunchStore.getState().selectedIntegrations[0].ref?.current.getValues()
        .settings['plug--saved--delay']
    ).toBe('3600000');
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(
      true
    );
  });

  it('keeps a saved plug removal dirty and omits it from submitted settings', async () => {
    h.internalPlugs = [{ identifier: 'saved' }];
    useLaunchStore.getState().setSelectedIntegrations([
      {
        selectedIntegrations: channel,
        settings: {
          __type: 'facebook',
          'plug--saved--delay': '3600000',
        },
      },
    ]);
    useLaunchStore.getState().setCurrent(channel.id);
    const view = render(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    h.internalPlugs = [];
    view.rerender(composer());
    fireEvent.click(await screen.findByRole('button', { name: 'Remove from post' }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(
      false
    );
    const provider = useLaunchStore.getState().selectedIntegrations[0].ref?.current;
    expect(provider.getValues().settings).not.toHaveProperty('plug--saved--delay');
  });

  it('keeps a saved plug removal dirty after an unrelated catalog omission', async () => {
    h.internalPlugs = [{ identifier: 'other' }, { identifier: 'third' }];
    useLaunchStore.getState().setSelectedIntegrations([
      {
        selectedIntegrations: channel,
        settings: {
          __type: 'facebook',
          'plug--saved--delay': '3600000',
        },
      },
    ]);
    useLaunchStore.getState().setCurrent(channel.id);
    const view = render(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    h.internalPlugs = [];
    view.rerender(composer());
    fireEvent.click(await screen.findByRole('button', { name: 'Remove from post' }));
    h.internalPlugs = [{ identifier: 'other' }];
    view.rerender(composer());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(
      false
    );
  });

  it('keeps a deliberately removed saved plug dirty when the catalog returns it', async () => {
    h.internalPlugs = [{ identifier: 'saved' }];
    useLaunchStore.getState().setSelectedIntegrations([
      {
        selectedIntegrations: channel,
        settings: {
          __type: 'facebook',
          'plug--saved--delay': '3600000',
        },
      },
    ]);
    useLaunchStore.getState().setCurrent(channel.id);
    const view = render(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    h.internalPlugs = [];
    view.rerender(composer());
    fireEvent.click(await screen.findByRole('button', { name: 'Remove from post' }));
    h.internalPlugs = [{ identifier: 'saved', delay: '0' }];
    view.rerender(composer());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(
      false
    );
    expect(
      useLaunchStore.getState().selectedIntegrations[0].ref?.current.getValues()
        .settings['plug--saved--delay']
    ).toBe('0');
  });

  it('keeps a removed saved plug removed when the catalog returns and omits it again', async () => {
    h.internalPlugs = [{ identifier: 'saved' }];
    useLaunchStore.getState().setSelectedIntegrations([
      {
        selectedIntegrations: channel,
        settings: {
          __type: 'facebook',
          'plug--saved--delay': '3600000',
        },
      },
    ]);
    useLaunchStore.getState().setCurrent(channel.id);
    const view = render(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    h.internalPlugs = [];
    view.rerender(composer());
    fireEvent.click(await screen.findByRole('button', { name: 'Remove from post' }));
    h.internalPlugs = [{ identifier: 'saved', delay: '0' }];
    view.rerender(composer());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    h.internalPlugs = [];
    view.rerender(composer());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(
      false
    );
    expect(
      useLaunchStore.getState().selectedIntegrations[0].ref?.current.getValues()
        .settings
    ).not.toHaveProperty('plug--saved--delay');
    expect(screen.queryByRole('button', { name: 'Remove from post' })).toBeNull();
  });

  it('keeps a returned plug removed after tabbing through it', async () => {
    h.internalPlugs = [{ identifier: 'saved', delay: '3600000' }];
    useLaunchStore.getState().setSelectedIntegrations([
      {
        selectedIntegrations: channel,
        settings: {
          __type: 'facebook',
          'plug--saved--active': true,
          'plug--saved--delay': '3600000',
        },
      },
    ]);
    useLaunchStore.getState().setCurrent(channel.id);
    const view = render(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    h.internalPlugs = [];
    view.rerender(composer());
    fireEvent.click(await screen.findByRole('button', { name: 'Remove from post' }));
    h.internalPlugs = [{ identifier: 'saved', delay: '0' }];
    view.rerender(composer());
    await screen.findByRole('button', { name: 'Toggle saved' });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    fireEvent.keyDown(
      document.querySelector('select[name="plug--saved--delay"]')!,
      { key: 'Tab' }
    );
    h.internalPlugs = [];
    view.rerender(composer());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    const settings =
      useLaunchStore.getState().selectedIntegrations[0].ref?.current.getValues()
        .settings;
    expect(settings).not.toHaveProperty('plug--saved--active');
    expect(settings).not.toHaveProperty('plug--saved--delay');
    expect(screen.queryByRole('button', { name: 'Remove from post' })).toBeNull();
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(
      false
    );
  });

  it('keeps a returned plug removed after a click that changes nothing', async () => {
    h.internalPlugs = [{ identifier: 'saved', delay: '3600000' }];
    useLaunchStore.getState().setSelectedIntegrations([
      {
        selectedIntegrations: channel,
        settings: {
          __type: 'facebook',
          'plug--saved--active': true,
          'plug--saved--delay': '3600000',
        },
      },
    ]);
    useLaunchStore.getState().setCurrent(channel.id);
    const view = render(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    h.internalPlugs = [];
    view.rerender(composer());
    fireEvent.click(await screen.findByRole('button', { name: 'Remove from post' }));
    h.internalPlugs = [{ identifier: 'saved', delay: '0' }];
    view.rerender(composer());
    await screen.findByRole('button', { name: 'Toggle saved' });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    fireEvent.click(document.querySelector('select[name="plug--saved--delay"]')!);
    h.internalPlugs = [];
    view.rerender(composer());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    const settings =
      useLaunchStore.getState().selectedIntegrations[0].ref?.current.getValues()
        .settings;
    expect(settings).not.toHaveProperty('plug--saved--active');
    expect(settings).not.toHaveProperty('plug--saved--delay');
    expect(screen.queryByRole('button', { name: 'Remove from post' })).toBeNull();
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(
      false
    );
  });

  it('restores every saved field when a returned plug is edited', async () => {
    h.internalPlugs = [{ identifier: 'saved', delay: '3600000' }];
    useLaunchStore.getState().setSelectedIntegrations([
      {
        selectedIntegrations: channel,
        settings: {
          __type: 'facebook',
          'plug--saved--active': true,
          'plug--saved--delay': '3600000',
          'plug--saved--integrations': [],
        },
      },
    ]);
    useLaunchStore.getState().setCurrent(channel.id);
    const view = render(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    h.internalPlugs = [];
    view.rerender(composer());
    fireEvent.click(await screen.findByRole('button', { name: 'Remove from post' }));
    h.internalPlugs = [{ identifier: 'saved' }];
    view.rerender(composer());
    await screen.findByRole('button', { name: 'Toggle saved' });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    fireEvent.change(
      document.querySelector('select[name="plug--saved--delay"]')!,
      { target: { value: '0' } }
    );
    await waitFor(() => {
      const settings =
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.getValues()
          .settings;
      expect(settings['plug--saved--active']).toBe(true);
      expect(settings['plug--saved--delay']).toBe('0');
    });

    h.internalPlugs = [{ identifier: 'saved' }];
    view.rerender(composer());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    h.internalPlugs = [];
    view.rerender(composer());
    expect(await screen.findByRole('button', { name: 'Remove from post' })).toBeTruthy();
    const settings =
      useLaunchStore.getState().selectedIntegrations[0].ref?.current.getValues()
        .settings;
    expect(settings['plug--saved--active']).toBe(true);
    expect(settings['plug--saved--delay']).toBe('3600000');
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(
      true
    );
  });

  it('treats a returned saved plug as restored after the user edits it', async () => {
    h.internalPlugs = [{ identifier: 'saved', delay: '3600000' }];
    useLaunchStore.getState().setSelectedIntegrations([
      {
        selectedIntegrations: channel,
        settings: {
          __type: 'facebook',
          'plug--saved--active': true,
          'plug--saved--delay': '3600000',
          'plug--saved--integrations': [],
        },
      },
    ]);
    useLaunchStore.getState().setCurrent(channel.id);
    const view = render(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );

    h.internalPlugs = [];
    view.rerender(composer());
    fireEvent.click(await screen.findByRole('button', { name: 'Remove from post' }));
    h.internalPlugs = [{ identifier: 'saved', delay: '0' }];
    view.rerender(composer());
    const toggle = await screen.findByRole('button', { name: 'Toggle saved' });
    // Edit only once the returned plug has settled, as a user would; an edit
    // before readiness is recorded against the returned default instead.
    await expectSettled(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    fireEvent.click(toggle);
    fireEvent.change(
      document.querySelector('select[name="plug--saved--delay"]')!,
      { target: { value: '3600000' } }
    );
    await expectSettled(() =>
      expect(
        window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
      ).toBe(true)
    );

    h.internalPlugs = [{ identifier: 'saved' }];
    view.rerender(composer());
    await expectSettled(() =>
      expect(
        window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
      ).toBe(true)
    );

    h.internalPlugs = [];
    view.rerender(composer());
    expect(await screen.findByRole('button', { name: 'Remove from post' })).toBeTruthy();
    const settings =
      useLaunchStore.getState().selectedIntegrations[0].ref?.current.getValues()
        .settings;
    expect(settings['plug--saved--active']).toBe(true);
    expect(settings['plug--saved--delay']).toBe('3600000');
    await expectSettled(() =>
      expect(
        window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
      ).toBe(true)
    );
  });

  it('restores the saved value when revalidation removes an edited saved plug', async () => {
    h.internalPlugs = [{ identifier: 'saved' }];
    useLaunchStore.getState().setSelectedIntegrations([
      {
        selectedIntegrations: channel,
        settings: {
          __type: 'facebook',
          'plug--saved--delay': '3600000',
        },
      },
    ]);
    const view = render(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    fireEvent.change(
      document.querySelector('select[name="plug--saved--delay"]')!,
      { target: { value: '0' } }
    );
    await waitFor(() =>
      expect(
        window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
      ).toBe(false)
    );

    h.internalPlugs = [];
    view.rerender(composer());
    await expectSettled(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.getValues()
          .settings['plug--saved--delay']
      ).toBe('3600000')
    );
    await expectSettled(() =>
      expect(
        window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
      ).toBe(true)
    );
  });

  it('refolds an untouched baseline when revalidation empties the plug list', async () => {
    h.internalPlugs = [{ identifier: 'remove-clean' }];
    const view = render(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    h.internalPlugs = [];
    view.rerender(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.getValues()
          .settings['plug--remove-clean--delay']
      ).toBeUndefined()
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(
      true
    );
  });

  it('drops a recovered early-edited plug when the next response removes it', async () => {
    const view = render(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    h.holdReady = true;
    h.internalPlugs = [{ identifier: 'early-remove' }];
    view.rerender(composer());
    await waitFor(() =>
      expect(
        document.querySelector('select[name="plug--early-remove--delay"]')
      ).not.toBeNull()
    );
    fireEvent.change(
      document.querySelector('select[name="plug--early-remove--delay"]')!,
      { target: { value: '3600000' } }
    );
    h.internalPlugs = [];
    view.rerender(composer());
    await waitFor(() =>
      expect(h.form.getValues()['plug--early-remove--delay']).toBeUndefined()
    );
    h.holdReady = false;
    view.rerender(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const provider = useLaunchStore.getState().selectedIntegrations[0].ref?.current;
    expect(provider.getValues().settings['plug--early-remove--delay']).toBeUndefined();
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(
      true
    );
  });

  it('keeps a recovered empty plug value and stays clean', async () => {
    const view = render(composer());
    await waitFor(() =>
      expect(
        useLaunchStore.getState().selectedIntegrations[0].ref?.current.isSettingsReady()
      ).toBe(true)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    act(() => {
      h.form.setValue('plug--normalized-plug--delay', '');
    });

    h.internalPlugs = [{ identifier: 'normalized-plug' }];
    view.rerender(composer());
    await waitFor(() => {
      const provider = useLaunchStore.getState().selectedIntegrations[0].ref?.current;
      expect(provider.isSettingsReady()).toBe(true);
      expect(
        provider.getValues().settings['plug--normalized-plug--delay']
      ).toBe('');
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const event = new Event('beforeunload', { cancelable: true });
    expect(window.dispatchEvent(event)).toBe(true);
  });

});
