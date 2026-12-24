import 'reflect-metadata';
import React from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import dayjs from 'dayjs';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import { ExistingDataContextProvider } from '@postmill-ai/frontend/components/launches/helpers/use.existing.data';
import { PostComment } from '@postmill-ai/frontend/components/composer/providers/post-comment.enum';
import { useFieldArray, useFormContext } from 'react-hook-form';
import { Canonical } from '@postmill-ai/react/form/canonical';
import { useMarkUserEdit } from '@postmill-ai/react/form/user-edit-context';
import { createPortal } from 'react-dom';
import { sameNormalizedValue, withProvider } from './high.order.provider';
import XProvider from './x/x.provider';
import RedditProvider from './reddit/reddit.provider';
import LemmyProvider from './lemmy/lemmy.provider';
import WarpcastProvider from './warpcast/warpcast.provider';

vi.mock('@postmill-ai/frontend/components/composer/finisher/thread.finisher', () => ({
  ThreadFinisher: (): null => null,
}));
import { Input } from '@postmill-ai/react/form/input';
import { DribbbleDto } from '@postmill-ai/nestjs-libraries/dtos/posts/providers-settings/dribbble.dto';
import { IsBoolean } from 'class-validator';
import { designAttachmentKey } from '@postmill-ai/frontend/components/composer/design-format-matching';
import { shouldRetryReadError } from '@postmill-ai/frontend/components/shared/swr-read-retry';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  swr: vi.fn(),
  openModal: vi.fn(),
  mutate: vi.fn(),
  programmaticWrite: vi.fn(),
  secondaryProgrammaticWrite: vi.fn(),
  unregisterTitle: vi.fn(),
  deleteDialog: vi.fn(),
  postSelector: vi.fn(),
}));

vi.mock('@postmill-ai/react/helpers/delete.dialog', () => ({
  deleteDialog: mocks.deleteDialog,
}));

vi.mock('@postmill-ai/frontend/components/layout/set.timezone', async () => {
  const dayjs = (await import('dayjs')).default;
  return { newDayjs: () => dayjs() };
});

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));

vi.mock('swr', () => ({
  default: (key: string, fetcher: unknown, options: unknown) =>
    mocks.swr(key, fetcher, options),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () =>
    (key: string, fallback: string, params?: Record<string, string | number>) =>
      Object.entries(params || {}).reduce(
        (text, [name, value]) =>
          text.replaceAll(`{{${name}}}`, String(value)),
        fallback || key
      ),
}));

vi.mock('@copilotkit/react-textarea', () => ({
  CopilotTextarea: (props: any) => <textarea {...props} />,
}));


vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({
    hasPermission: () => true,
  }),
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useModals: () => ({
    openModal: mocks.openModal,
    closeAll: vi.fn(),
  }),
}));

vi.mock(
  '@postmill-ai/frontend/components/launches/general.preview.component',
  async () => {
    const ReactActual = await import('react');
    const { IntegrationContext } = await import(
      '@postmill-ai/frontend/components/launches/helpers/use.integration'
    );
    return {
      GeneralPreviewComponent: () => {
        const { date, postState } = ReactActual.useContext(IntegrationContext);
        return (
          <div
            data-testid="preview"
            data-date={date.toISOString()}
            data-post-state={postState}
          />
        );
      },
    };
  }
);

vi.mock('@postmill-ai/frontend/components/launches/internal.channels', () => ({
  InternalChannels: ({
    plugs,
    onReady,
    omittedSavedPlugs = [],
    onRemoveSavedPlug,
  }: any) => (
    <>
      <button data-testid="internal-channels-ready" onClick={onReady} />
      {plugs.map((plug: any) => (
        <div key={plug.identifier} data-testid={`plug-${plug.identifier}`} />
      ))}
      {omittedSavedPlugs.map((plug: any) => (
        <div key={plug.identifier} data-testid={`omitted-plug-${plug.identifier}`}>
          <button onClick={() => onRemoveSavedPlug(plug.identifier)}>
            Remove from post
          </button>
        </div>
      ))}
    </>
  ),
}));

vi.mock('@postmill-ai/react/helpers/safe.image', () => ({
  default: (): null => null,
}));

const channel = {
  id: 'channel-1',
  identifier: 'x',
  name: 'Test channel',
  picture: null,
  additionalSettings: '[]',
  editor: 'normal',
} as any;

const threadsChannel = {
  ...channel,
  id: 'threads-channel-1',
  identifier: 'threads',
  name: 'Threads channel',
} as any;

const autoPlug = {
  title: 'Auto plug post',
  description: 'Plug a follow-up post',
  runEveryMilliseconds: 21600000,
  methodName: 'autoPlugPost',
  fields: [
    {
      name: 'likesAmount',
      type: 'number',
      placeholder: 'Amount of likes',
      description: 'The amount of likes to trigger the plug',
      validation: '/^\\d+$/',
    },
    {
      name: 'post',
      type: 'richtext',
      placeholder: 'Post to plug',
      description: 'Message content to plug',
      validation: '/^[\\s\\S]{3,}$/g',
    },
  ],
};

const TestProvider = withProvider({
  postComment: PostComment.ALL,
  minimumCharacters: [],
  SettingsComponent: null,
  maximumCharacters: 100,
});

const RequiredSettings = () => {
  const { register } = useFormContext();
  return <Input label="Title" {...register('title')} />;
};

const RequiredProvider = withProvider({
  postComment: PostComment.ALL,
  minimumCharacters: [],
  SettingsComponent: RequiredSettings,
  dto: DribbbleDto,
  maximumCharacters: 100,
});

class DefaultedSettingsDto {
  @IsBoolean()
  commentsEnabled!: boolean;

  @IsBoolean()
  duetEnabled!: boolean;
}

const DefaultedSettings = () => {
  const { register } = useFormContext();
  return (
    <>
      <input
        aria-label="Comments enabled"
        type="checkbox"
        {...register('commentsEnabled', { value: true })}
      />
      <input
        aria-label="Duet enabled"
        type="checkbox"
        {...register('duetEnabled', { value: false })}
      />
    </>
  );
};

const DefaultedProvider = withProvider({
  postComment: PostComment.ALL,
  minimumCharacters: [],
  SettingsComponent: DefaultedSettings,
  dto: DefaultedSettingsDto,
  maximumCharacters: 100,
});

const ProgrammaticSettings = () => {
  const { setValue } = useFormContext();
  mocks.programmaticWrite.mockImplementation(() =>
    setValue(
      'poll',
      { options: ['A'], duration: 24 },
      { shouldDirty: true }
    )
  );
  return (
    <button
      data-testid="user-poll-write"
      onClick={() => mocks.programmaticWrite()}
    />
  );
};

const ProgrammaticProvider = withProvider({
  postComment: PostComment.ALL,
  minimumCharacters: [],
  SettingsComponent: ProgrammaticSettings,
  maximumCharacters: 100,
});

const AttributionScopeSettings = () => {
  const { register, setValue, unregister } = useFormContext();
  const [writeEffectDefault, setWriteEffectDefault] = React.useState(false);
  mocks.programmaticWrite.mockImplementation(() =>
    setValue('post_type', 'story', { shouldDirty: true })
  );
  mocks.secondaryProgrammaticWrite.mockImplementation(() =>
    setValue('title', 'Initialized title', { shouldDirty: true })
  );
  mocks.unregisterTitle.mockImplementation(() => unregister('title'));
  React.useEffect(() => {
    if (writeEffectDefault) {
      setValue('title', 'Effect default', { shouldDirty: true });
    }
  }, [setValue, writeEffectDefault]);
  return (
    <>
      <button
        data-testid="unregistered-interaction"
        name="notRegistered"
        data-deferred-write
      />
      <button data-testid="nameless-interaction" />
      <button data-testid="deferred-interaction" data-deferred-write />
      <button
        data-testid="effect-default-interaction"
        onClick={() => {
          setValue('post_type', 'story', { shouldDirty: true });
          setWriteEffectDefault(true);
        }}
      />
      <span data-testid="static-interaction">Static text</span>
      <input data-testid="local-search" name="search" />
      <button
        data-testid="register-during-interaction"
        name="post_type"
        onClick={() => register('post_type')}
      />
      <input aria-label="Scope title" {...register('title')} />
    </>
  );
};

const AttributionScopeProvider = withProvider({
  postComment: PostComment.ALL,
  minimumCharacters: [],
  SettingsComponent: AttributionScopeSettings,
  maximumCharacters: 100,
});

const PortalInteractionSettings = () => {
  const { register, setValue } = useFormContext();
  const [host, setHost] = React.useState<HTMLElement | null>(null);
  mocks.programmaticWrite.mockImplementation(() =>
    setValue('post_type', 'story', { shouldDirty: true })
  );
  mocks.secondaryProgrammaticWrite.mockImplementation(() =>
    setValue('title', 'Initialized title', { shouldDirty: true })
  );
  register('post_type');
  React.useEffect(() => {
    const wrapper = document.createElement('div');
    wrapper.setAttribute('name', 'post_type');
    const element = document.createElement('div');
    wrapper.appendChild(element);
    document.body.appendChild(wrapper);
    setHost(element);
    return () => wrapper.remove();
  }, []);
  return host
    ? createPortal(
        <>
          <input aria-label="Portal title" {...register('title')} />
          <div ref={(node) => node?.setAttribute('name', 'post_type')}>
            <span aria-label="Portal option">Story</span>
          </div>
          <span aria-label="Portal nameless">Nameless</span>
        </>,
        host
      )
    : null;
};

const PortalInteractionProvider = withProvider({
  postComment: PostComment.ALL,
  minimumCharacters: [],
  SettingsComponent: PortalInteractionSettings,
  maximumCharacters: 100,
});

const DeferredSettings = () => {
  const { register, setValue } = useFormContext();
  const [writeFromEffect, setWriteFromEffect] = React.useState(false);
  mocks.secondaryProgrammaticWrite.mockImplementation(() =>
    setValue('title', 'Initialized title', { shouldDirty: true })
  );
  const writeStory = () =>
    setValue('post_type', 'story', { shouldDirty: true });
  React.useEffect(() => {
    if (!writeFromEffect) return;
    setValue('post_type', 'story', { shouldDirty: true });
  }, [setValue, writeFromEffect]);
  const labelInteraction = {
    onClick: async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      writeStory();
    },
  };
  return (
    <>
      <button
        data-testid="awaited-write"
        onClick={async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          writeStory();
        }}
      />
      <button
        data-testid="effect-write"
        onClick={() => setWriteFromEffect(true)}
      />
      <div
        {...labelInteraction}
        role="button"
        tabIndex={0}
        data-testid="label-write"
      />
      <div
        role="option"
        aria-selected={false}
        tabIndex={0}
        data-testid="option-write"
        onClick={writeStory}
        onKeyDown={(event) => {
          if (event.key === 'Enter') writeStory();
        }}
      />
      <input aria-label="Deferred title" {...register('title')} />
    </>
  );
};

const DeferredProvider = withProvider({
  postComment: PostComment.ALL,
  minimumCharacters: [],
  SettingsComponent: DeferredSettings,
  maximumCharacters: 100,
});

const ModalGatedSettings = () => {
  const { control, register, setValue } = useFormContext();
  const markUserEdit = useMarkUserEdit();
  const { fields, remove } = useFieldArray({ control, name: 'subreddit' });
  mocks.secondaryProgrammaticWrite.mockImplementation(() =>
    setValue('canonical', 'auto-init', { shouldDirty: true })
  );
  return (
    <>
      {fields.map((field, index) => (
        <input
          key={field.id}
          aria-label={`Subreddit ${index}`}
          {...register(`subreddit.${index}.name`)}
        />
      ))}
      <button
        data-testid="delayed-delete"
        onClick={async () => {
          await new Promise((resolve) => setTimeout(resolve, 2100));
          markUserEdit('subreddit');
          remove(0);
          mocks.secondaryProgrammaticWrite();
        }}
      />
      <div data-testid="canonical-picker">
        <Canonical
          label="Canonical URL"
          name="canonical"
          date={dayjs()}
          postSelector={async () => {
            await new Promise((resolve) => setTimeout(resolve, 2100));
            return 'post-123';
          }}
        />
      </div>
    </>
  );
};

const ModalGatedProvider = withProvider({
  postComment: PostComment.ALL,
  minimumCharacters: [],
  SettingsComponent: ModalGatedSettings,
  maximumCharacters: 100,
});

const NestedInteractionSettings = () => {
  const { register, setValue } = useFormContext();
  mocks.programmaticWrite.mockImplementation(() =>
    setValue('post_type', 'story', { shouldDirty: true })
  );
  return <input aria-label="Nested setting" {...register('subreddit.0.value')} />;
};

const NestedInteractionProvider = withProvider({
  postComment: PostComment.ALL,
  minimumCharacters: [],
  SettingsComponent: NestedInteractionSettings,
  maximumCharacters: 100,
});

const ParentPathSettings = () => {
  const { register, setValue } = useFormContext();
  const field = register('subreddit');
  return (
    <input
      aria-label="Parent path setting"
      name={field.name}
      ref={field.ref}
      onChange={(event) =>
        setValue('subreddit.0.value', event.target.value, {
          shouldDirty: true,
        })
      }
    />
  );
};

const ParentPathProvider = withProvider({
  postComment: PostComment.ALL,
  minimumCharacters: [],
  SettingsComponent: ParentPathSettings,
  maximumCharacters: 100,
});

const PlugRevertSettings = () => {
  const { register } = useFormContext();
  return (
    <select
      aria-label="Plug delay"
      {...register('plug--example--delay')}
    >
      <option value="0">Immediately</option>
      <option value="3600000">1 hour</option>
    </select>
  );
};

const PlugRevertProvider = withProvider({
  postComment: PostComment.ALL,
  minimumCharacters: [],
  SettingsComponent: PlugRevertSettings,
  maximumCharacters: 100,
});

const SyntheticSettings = () => {
  const { register } = useFormContext();
  const field = register('tags');
  return (
    <>
      <button
        data-testid="synthetic-write"
        onClick={() =>
          field.onChange({ target: { name: 'tags', value: ['new-tag'] } })
        }
      />
      <button
        data-testid="synthetic-keydown"
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            field.onChange({ target: { name: 'tags', value: ['keyboard-tag'] } });
          }
        }}
      />
    </>
  );
};

const SyntheticProvider = withProvider({
  postComment: PostComment.ALL,
  minimumCharacters: [],
  SettingsComponent: SyntheticSettings,
  maximumCharacters: 100,
});

const TestSettings = () => {
  const { register } = useFormContext();
  return <input aria-label="Title" {...register('title')} />;
};

const TestProviderWithSettings = withProvider({
  postComment: PostComment.ALL,
  minimumCharacters: [],
  SettingsComponent: TestSettings,
  maximumCharacters: 100,
});

const CanonicalSettings = () => (
  <Canonical
    label="Canonical URL"
    name="canonical"
    date={dayjs()}
    postSelector={mocks.postSelector}
  />
);

const CanonicalProvider = withProvider({
  postComment: PostComment.ALL,
  minimumCharacters: [],
  SettingsComponent: CanonicalSettings,
  maximumCharacters: 100,
});

const ThreadsTestProvider = withProvider({
  postComment: PostComment.POST,
  minimumCharacters: [],
  SettingsComponent: () => <div>Threads settings</div>,
  maximumCharacters: 500,
});

const selectChannel = (integration = channel) => {
  useLaunchStore.getState().addOrRemoveSelectedIntegration(integration, {});
};

const renderProviderBeforeReadiness = (
  Provider: React.ElementType,
  integration: typeof channel,
  settings: Record<string, unknown>
) => {
  useLaunchStore.getState().reset();
  useLaunchStore.getState().setAllIntegrations([integration]);
  useLaunchStore.getState().setDummy(false);
  useLaunchStore.getState().addOrRemoveSelectedIntegration(integration, settings);
  useLaunchStore.getState().setCurrent(integration.id);
  const ref = useLaunchStore.getState().selectedIntegrations[0].ref;
  const settingsRoot = document.createElement('div');
  settingsRoot.id = 'social-settings';
  document.body.appendChild(settingsRoot);
  const plugData = { internalPlugs: [{ identifier: 'pending-plug' }] };
  mocks.swr.mockImplementation(() => ({
    data: plugData,
    isLoading: false,
  }));
  render(<Provider id={integration.id} ref={ref} />);
  return ref;
};

const renderDeferredProvider = () => {
  const deferredChannel = {
    ...channel,
    id: 'deferred-channel',
    identifier: 'deferred-test',
  };
  useLaunchStore.getState().reset();
  useLaunchStore.getState().setAllIntegrations([deferredChannel]);
  useLaunchStore.getState().setDummy(false);
  useLaunchStore.getState().addOrRemoveSelectedIntegration(deferredChannel, {
    post_type: 'post',
  });
  const ref = useLaunchStore.getState().selectedIntegrations[0].ref;
  const settingsRoot = document.createElement('div');
  settingsRoot.id = 'social-settings';
  document.body.appendChild(settingsRoot);
  const plugData = { internalPlugs: [{ identifier: 'pending-plug' }] };
  mocks.swr.mockImplementation(() => ({
    data: plugData,
    isLoading: false,
  }));
  render(<DeferredProvider id={deferredChannel.id} ref={ref} />);
  return ref;
};

const renderModalGatedProvider = () => {
  const modalChannel = {
    ...channel,
    id: 'modal-gated-channel',
    identifier: 'modal-gated-test',
  };
  useLaunchStore.getState().reset();
  useLaunchStore.getState().setAllIntegrations([modalChannel]);
  useLaunchStore.getState().setDummy(false);
  useLaunchStore.getState().addOrRemoveSelectedIntegration(modalChannel, {
    subreddit: [{ name: 'initial' }],
    canonical: '',
  });
  const ref = useLaunchStore.getState().selectedIntegrations[0].ref;
  const settingsRoot = document.createElement('div');
  settingsRoot.id = 'social-settings';
  document.body.appendChild(settingsRoot);
  const plugData = { internalPlugs: [{ identifier: 'pending-plug' }] };
  mocks.swr.mockImplementation(() => ({
    data: plugData,
    isLoading: false,
  }));
  render(<ModalGatedProvider id={modalChannel.id} ref={ref} />);
  return ref;
};

const renderAttributionScopeProvider = (
  namedOuterWrapper = false,
  portal = false
) => {
  const scopedChannel = {
    ...channel,
    id: 'attribution-scope-channel',
    identifier: 'attribution-scope-test',
  };
  useLaunchStore.getState().reset();
  useLaunchStore.getState().setAllIntegrations([scopedChannel]);
  useLaunchStore.getState().setDummy(false);
  useLaunchStore.getState().addOrRemoveSelectedIntegration(scopedChannel, {
    post_type: 'post',
    title: '',
  });
  const ref = useLaunchStore.getState().selectedIntegrations[0].ref;
  const settingsRoot = document.createElement('div');
  settingsRoot.id = 'social-settings';
  if (namedOuterWrapper) {
    const outer = document.createElement('div');
    outer.setAttribute('name', 'title');
    outer.dataset.testid = 'named-outer';
    outer.appendChild(settingsRoot);
    document.body.appendChild(outer);
  } else {
    document.body.appendChild(settingsRoot);
  }
  mocks.swr.mockImplementation(() => ({
    data: { internalPlugs: [] },
    isLoading: false,
  }));
  render(
    portal ? (
      <PortalInteractionProvider id={scopedChannel.id} ref={ref} />
    ) : (
      <AttributionScopeProvider id={scopedChannel.id} ref={ref} />
    )
  );
  return ref;
};

const renderSavedOmissionProvider = (getPlugs: () => any[]) => {
  const savedChannel = {
    ...channel,
    id: 'saved-omission-channel',
    identifier: 'saved-omission-test',
  };
  useLaunchStore.getState().reset();
  useLaunchStore.getState().setAllIntegrations([savedChannel]);
  useLaunchStore.getState().setDummy(false);
  useLaunchStore.getState().addOrRemoveSelectedIntegration(savedChannel, {
    post_type: 'post',
    title: '',
    'plug--saved--active': true,
    'plug--saved--delay': '3600000',
  });
  useLaunchStore.getState().setCurrent(savedChannel.id);
  const ref = useLaunchStore.getState().selectedIntegrations[0].ref;
  const settingsRoot = document.createElement('div');
  settingsRoot.id = 'social-settings';
  document.body.appendChild(settingsRoot);
  mocks.swr.mockImplementation(() => ({
    data: { internalPlugs: getPlugs() },
    isLoading: false,
  }));
  const view = render(
    <AttributionScopeProvider id={savedChannel.id} ref={ref} />
  );
  return { ref, view };
};

const renderThreadsSettings = (savedPlugs: any[] = []) => {
  useLaunchStore.getState().reset();
  useLaunchStore.getState().setAllIntegrations([threadsChannel]);
  useLaunchStore.getState().setDummy(false);
  selectChannel(threadsChannel);
  useLaunchStore.getState().setCurrent(threadsChannel.id);

  const settingsRoot = document.createElement('div');
  settingsRoot.id = 'social-settings';
  document.body.appendChild(settingsRoot);

  mocks.swr.mockImplementation((key: string) => ({
    data:
      key === '/integrations/plug/list'
        ? {
            plugs: [
              {
                identifier: 'threads',
                name: 'Threads',
                plugs: [autoPlug],
              },
            ],
          }
        : key === `plugs-${threadsChannel.id}`
          ? savedPlugs
          : { internalPlugs: [] },
    isLoading: false,
    mutate: mocks.mutate,
  }));

  return render(<ThreadsTestProvider id={threadsChannel.id} />);
};

describe('sameNormalizedValue', () => {
  it('compares saved arrays and objects by value rather than identity', () => {
    expect(sameNormalizedValue(['one', 'two'], ['one', 'two'])).toBe(true);
    expect(sameNormalizedValue({ ids: ['one'] }, { ids: ['one'] })).toBe(true);
    expect(sameNormalizedValue(['one'], ['two'])).toBe(false);
  });

  it('treats empty strings, null, and empty arrays as undefined', () => {
    const values: unknown[] = ['', null, []];
    for (const value of values) {
      expect(sameNormalizedValue(value, undefined)).toBe(true);
      expect(sameNormalizedValue(undefined, value)).toBe(true);
    }
  });
});

describe('withProvider selection lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.fetch.mockResolvedValue({ ok: true });
    mocks.swr.mockImplementation(() => ({
      data: { internalPlugs: [] },
      isLoading: false,
      mutate: mocks.mutate,
    }));
    useLaunchStore.getState().reset();
    useLaunchStore.getState().setAllIntegrations([channel, threadsChannel]);
    useLaunchStore.getState().setDummy(true);
    selectChannel();
  });

  afterEach(() => {
    cleanup();
    document.querySelector('#social-settings')?.remove();
    document.querySelector('[data-testid="named-outer"]')?.remove();
    useLaunchStore.getState().reset();
  });

  it('unmounts cleanly when its channel is removed and can be selected again', () => {
    const { container } = render(<TestProvider id={channel.id} />);
    expect(container.firstChild).not.toBeNull();

    act(() => selectChannel());
    expect(container.firstChild).toBeNull();

    act(() => selectChannel());
    expect(container.firstChild).not.toBeNull();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('tags internal-plugs failures and retries only transient statuses', async () => {
    render(<TestProvider id={channel.id} />);
    const [, fetcher, options] = mocks.swr.mock.calls.find(
      ([key]) => key === `internal-${channel.identifier}`
    )!;
    const response = {
      internalPlugs: [] as Array<{ identifier: string }>,
    };
    mocks.fetch
      .mockResolvedValueOnce({ ok: false, status: 403 })
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce({ ok: true, json: async () => response });

    expect(options).toEqual({ shouldRetryOnError: shouldRetryReadError });
    const refusal = await fetcher().catch((error: unknown) => error);
    expect(refusal).toMatchObject({ status: 403 });
    expect(options.shouldRetryOnError(refusal)).toBe(false);
    const transient = await fetcher().catch((error: unknown) => error);
    expect(transient).toMatchObject({ status: 503 });
    expect(options.shouldRetryOnError(transient)).toBe(true);
    await expect(fetcher()).resolves.toBe(response);
  });

  it('keeps cached plug data ready when revalidation reports an error', async () => {
    useLaunchStore.getState().setDummy(false);
    const settingsRoot = document.createElement('div');
    settingsRoot.id = 'social-settings';
    document.body.appendChild(settingsRoot);
    const ref = useLaunchStore.getState().selectedIntegrations[0].ref;
    const data = { internalPlugs: [{ identifier: 'cached-plug' }] };
    let swrState: any = { data, error: null, isLoading: false };
    mocks.swr.mockImplementation(() => swrState);
    const view = render(<TestProvider id={channel.id} ref={ref} />);

    fireEvent.click(await screen.findByTestId('internal-channels-ready'));
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));

    swrState = { ...swrState, error: new Error('revalidation failed') };
    view.rerender(<TestProvider id={channel.id} ref={ref} />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(ref?.current.isSettingsReady()).toBe(true);
  });

  it('does not treat programmatic shouldDirty initialization as a user edit', async () => {
    const pollChannel = {
      ...channel,
      id: 'poll-channel',
      identifier: 'poll-test',
    };
    useLaunchStore.getState().reset();
    useLaunchStore.getState().setAllIntegrations([pollChannel]);
    useLaunchStore.getState().setDummy(false);
    useLaunchStore
      .getState()
      .addOrRemoveSelectedIntegration(pollChannel, { poll: { options: ['A'] } });
    const ref = useLaunchStore.getState().selectedIntegrations[0].ref;
    const settingsRoot = document.createElement('div');
    settingsRoot.id = 'social-settings';
    document.body.appendChild(settingsRoot);
    const plugData = { internalPlugs: [{ identifier: 'pending-plug' }] };
    mocks.swr.mockImplementation(() => ({
      data: plugData,
      isLoading: false,
    }));
    render(<ProgrammaticProvider id={pollChannel.id} ref={ref} />);

    await screen.findByTestId('user-poll-write');
    act(() => mocks.programmaticWrite());
    fireEvent.click(await screen.findByTestId('internal-channels-ready'));
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));

    expect(ref?.current.getBaselineSettings().poll).toEqual({
      options: ['A'],
      duration: 24,
    });
  });

  it('tracks a user poll setValue write before readiness', async () => {
    const pollChannel = {
      ...channel,
      id: 'poll-channel',
      identifier: 'poll-test',
    };
    useLaunchStore.getState().reset();
    useLaunchStore.getState().setAllIntegrations([pollChannel]);
    useLaunchStore.getState().setDummy(false);
    useLaunchStore
      .getState()
      .addOrRemoveSelectedIntegration(pollChannel, { poll: { options: ['A'] } });
    const ref = useLaunchStore.getState().selectedIntegrations[0].ref;
    const settingsRoot = document.createElement('div');
    settingsRoot.id = 'social-settings';
    document.body.appendChild(settingsRoot);
    const plugData = { internalPlugs: [{ identifier: 'pending-plug' }] };
    mocks.swr.mockImplementation(() => ({ data: plugData, isLoading: false }));
    render(<ProgrammaticProvider id={pollChannel.id} ref={ref} />);

    fireEvent.click(await screen.findByTestId('user-poll-write'));
    fireEvent.click(await screen.findByTestId('internal-channels-ready'));
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));

    expect(ref?.current.getBaselineSettings().poll).toEqual({ options: ['A'] });
  });

  it('tracks an awaited user write before readiness', async () => {
    const ref = renderDeferredProvider();
    fireEvent.click(await screen.findByTestId('awaited-write'));
    await waitFor(() =>
      expect(ref?.current.getValues().settings.post_type).toBe('story')
    );
    fireEvent.click(await screen.findByTestId('internal-channels-ready'));
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));

    expect(ref?.current.getBaselineSettings().post_type).toBe('post');
  });

  it('tracks a modal-confirmed delete after the interaction window before readiness', async () => {
    const ref = renderModalGatedProvider();
    fireEvent.click(await screen.findByTestId('delayed-delete'));
    await waitFor(
      () => expect(ref?.current.getValues().settings.subreddit).toEqual([]),
      { timeout: 3000 }
    );
    fireEvent.click(await screen.findByTestId('internal-channels-ready'));
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));

    expect(ref?.current.getBaselineSettings().subreddit).toEqual([
      { name: 'initial' },
    ]);
    expect(ref?.current.getBaselineSettings().canonical).toBe('auto-init');
  });

  it('tracks a delayed Canonical pick after the interaction window before readiness', async () => {
    const ref = renderModalGatedProvider();
    fireEvent.click(
      (await screen.findByTestId('canonical-picker')).querySelector('svg')!
    );
    await waitFor(
      () => expect(ref?.current.getValues().settings.canonical).toBe('post-123'),
      { timeout: 3000 }
    );
    fireEvent.click(await screen.findByTestId('internal-channels-ready'));
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));

    expect(ref?.current.getBaselineSettings().canonical).toBe('');
  });

  it('tracks a post-click effect write before readiness', async () => {
    const ref = renderDeferredProvider();
    const effectWrite = await screen.findByTestId('effect-write');
    await act(async () => {
      fireEvent.click(effectWrite);
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(ref?.current.getValues().settings.post_type).toBe('story')
    );
    fireEvent.click(await screen.findByTestId('internal-channels-ready'));
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));

    expect(ref?.current.getBaselineSettings().post_type).toBe('post');
  });

  it('tracks a deferred write from a label-style div control', async () => {
    const ref = renderDeferredProvider();
    fireEvent.click(await screen.findByTestId('label-write'));
    await waitFor(() =>
      expect(ref?.current.getValues().settings.post_type).toBe('story')
    );
    fireEvent.click(await screen.findByTestId('internal-channels-ready'));
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));

    expect(ref?.current.getBaselineSettings().post_type).toBe('post');
  });

  it('tracks a write from a listbox option control', async () => {
    const ref = renderDeferredProvider();
    fireEvent.click(await screen.findByTestId('option-write'));
    await waitFor(() =>
      expect(ref?.current.getValues().settings.post_type).toBe('story')
    );
    fireEvent.click(await screen.findByTestId('internal-channels-ready'));
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));

    expect(ref?.current.getBaselineSettings().post_type).toBe('post');
  });

  it('keeps a nameless deferred interaction open alongside a later named edit', async () => {
    const ref = renderDeferredProvider();
    fireEvent.click(await screen.findByTestId('awaited-write'));
    fireEvent.change(await screen.findByLabelText('Deferred title'), {
      target: { value: 'Edited title' },
    });
    await waitFor(() =>
      expect(ref?.current.getValues().settings.post_type).toBe('story')
    );
    fireEvent.click(await screen.findByTestId('internal-channels-ready'));
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));

    const baseline = ref?.current.getBaselineSettings();
    expect(baseline.post_type).toBe('post');
    expect(baseline.title).toBe('');
  });

  it('expires a click that writes nothing before a later programmatic update', async () => {
    const pollChannel = {
      ...channel,
      id: 'poll-channel',
      identifier: 'poll-test',
    };
    useLaunchStore.getState().reset();
    useLaunchStore.getState().setAllIntegrations([pollChannel]);
    useLaunchStore.getState().setDummy(false);
    useLaunchStore
      .getState()
      .addOrRemoveSelectedIntegration(pollChannel, { poll: { options: ['A'] } });
    const ref = useLaunchStore.getState().selectedIntegrations[0].ref;
    const settingsRoot = document.createElement('div');
    settingsRoot.id = 'social-settings';
    document.body.appendChild(settingsRoot);
    const plugData = { internalPlugs: [{ identifier: 'pending-plug' }] };
    mocks.swr.mockImplementation(() => ({
      data: plugData,
      isLoading: false,
    }));
    render(<ProgrammaticProvider id={pollChannel.id} ref={ref} />);

    await screen.findByTestId('user-poll-write');
    fireEvent.click(document.querySelector('section[data-id="poll-channel"]')!);
    await act(async () => {
      await Promise.resolve();
    });
    act(() => mocks.programmaticWrite());
    fireEvent.click(await screen.findByTestId('internal-channels-ready'));
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));

    expect(ref?.current.getBaselineSettings().poll).toEqual({
      options: ['A'],
      duration: 24,
    });
  });

  it('claims at most one write for an unregistered interaction name', async () => {
    const ref = renderAttributionScopeProvider();
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));
    fireEvent.click(await screen.findByTestId('unregistered-interaction'));
    await act(async () => {
      mocks.programmaticWrite();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    act(() => mocks.secondaryProgrammaticWrite());

    const baseline = ref?.current.getBaselineSettings();
    expect(baseline.post_type).toBe('post');
    expect(baseline.title).toBe('Initialized title');
  });

  it('holds an unregistered interaction back for a registered field write', async () => {
    const ref = renderAttributionScopeProvider();
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));
    fireEvent.click(await screen.findByTestId('unregistered-interaction'));
    fireEvent.change(await screen.findByLabelText('Scope title'), {
      target: { value: 'Edited title' },
    });
    act(() => mocks.programmaticWrite());

    const baseline = ref?.current.getBaselineSettings();
    expect(baseline.post_type).toBe('post');
    expect(baseline.title).toBe('');
  });

  it('treats a nameless control inside a named outer wrapper as nameless', async () => {
    const ref = renderAttributionScopeProvider(true);
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));
    fireEvent.click(await screen.findByTestId('nameless-interaction'));
    await act(async () => {
      mocks.programmaticWrite();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    act(() => mocks.secondaryProgrammaticWrite());

    const baseline = ref?.current.getBaselineSettings();
    expect(baseline.post_type).toBe('post');
    expect(baseline.title).toBe('Initialized title');
  });

  it.each([
    ['an unregistered and a nameless interaction', ['unregistered-interaction', 'deferred-interaction']],
    ['two nameless interactions', ['deferred-interaction', 'deferred-interaction']],
  ])('preserves a later write after %s', async (_label, interactions) => {
    const ref = renderAttributionScopeProvider();
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));
    for (const interaction of interactions) {
      fireEvent.click(await screen.findByTestId(interaction));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    await act(async () => {
      mocks.programmaticWrite();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    act(() => mocks.secondaryProgrammaticWrite());

    const baseline = ref?.current.getBaselineSettings();
    expect(baseline.post_type).toBe('post');
    expect(baseline.title).toBe('');
  });

  it('keeps one one-shot interaction open for synchronous writes from one action', async () => {
    const ref = renderAttributionScopeProvider();
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));
    fireEvent.click(await screen.findByTestId('unregistered-interaction'));
    act(() => {
      mocks.programmaticWrite();
      mocks.secondaryProgrammaticWrite();
    });

    const baseline = ref?.current.getBaselineSettings();
    expect(baseline.post_type).toBe('post');
    expect(baseline.title).toBe('');
  });

  it('keeps a registered target name when a nested portal escapes DOM containment', async () => {
    const ref = renderAttributionScopeProvider(false, true);
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));
    const input = await screen.findByLabelText('Portal title');
    expect(
      document.querySelector('section[data-id="attribution-scope-channel"]')?.contains(input)
    ).toBe(false);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    act(() => mocks.programmaticWrite());

    expect(ref?.current.getBaselineSettings().post_type).toBe('story');
  });

  it('coalesces capture events across browser microtask checkpoints', async () => {
    const ref = renderAttributionScopeProvider();
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));
    const control = await screen.findByTestId('nameless-interaction');
    fireEvent.keyDown(control, { key: 'Enter' });
    await Promise.resolve();
    fireEvent.click(control);
    await Promise.resolve();
    fireEvent.input(control);
    await act(async () => {
      mocks.programmaticWrite();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    act(() => mocks.secondaryProgrammaticWrite());

    const baseline = ref?.current.getBaselineSettings();
    expect(baseline.post_type).toBe('post');
    expect(baseline.title).toBe('Initialized title');
  });

  it('keeps a registered named ancestor inside a nested portal', async () => {
    const ref = renderAttributionScopeProvider(false, true);
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));
    const option = await screen.findByLabelText('Portal option');
    expect(
      document.querySelector('section[data-id="attribution-scope-channel"]')?.contains(option)
    ).toBe(false);
    fireEvent.click(option);
    act(() => mocks.secondaryProgrammaticWrite());

    expect(ref?.current.getBaselineSettings().title).toBe('Initialized title');
  });

  it('expires no-op interactions at their task boundary', async () => {
    const ref = renderAttributionScopeProvider();
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));
    fireEvent.keyDown(await screen.findByTestId('nameless-interaction'), {
      key: 'Tab',
    });
    fireEvent.click(await screen.findByTestId('static-interaction'));
    fireEvent.input(await screen.findByTestId('local-search'), {
      target: { value: 'local only' },
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    act(() => {
      mocks.programmaticWrite();
      mocks.secondaryProgrammaticWrite();
    });

    expect(ref?.current.getBaselineSettings()).toMatchObject({
      post_type: 'story',
      title: 'Initialized title',
    });
  });

  it('does not attribute a passive effect default after a claimed write', async () => {
    const ref = renderAttributionScopeProvider();
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));
    fireEvent.click(await screen.findByTestId('effect-default-interaction'));
    await waitFor(() =>
      expect(ref?.current.getValues().settings.title).toBe('Effect default')
    );

    expect(ref?.current.getBaselineSettings()).toMatchObject({
      post_type: 'post',
      title: 'Effect default',
    });
  });

  it('does not merge a rapid repeat into an interaction that already claimed a write', async () => {
    const ref = renderDeferredProvider();
    const control = await screen.findByTestId('awaited-write');
    fireEvent.click(control);
    act(() => mocks.programmaticWrite());
    fireEvent.click(control);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    act(() => mocks.secondaryProgrammaticWrite());

    expect(ref?.current.getBaselineSettings()).toMatchObject({
      post_type: 'post',
      title: '',
    });
  });

  it('does not inherit a registered name from a portal host ancestor', async () => {
    const ref = renderAttributionScopeProvider(false, true);
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));
    fireEvent.click(await screen.findByLabelText('Portal nameless'));
    act(() => mocks.secondaryProgrammaticWrite());

    expect(ref?.current.getBaselineSettings().title).toBe('');
  });

  it('rechecks a field that registers during the interaction before a deferred write', async () => {
    const ref = renderAttributionScopeProvider();
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));
    fireEvent.click(await screen.findByTestId('register-during-interaction'));
    fireEvent.change(await screen.findByLabelText('Scope title'), {
      target: { value: 'Edited title' },
    });
    act(() => mocks.programmaticWrite());

    expect(ref?.current.getBaselineSettings()).toMatchObject({
      post_type: 'post',
      title: '',
    });
  });

  it('keeps registration status from interaction creation after unregister', async () => {
    const ref = renderAttributionScopeProvider();
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));
    fireEvent.keyDown(await screen.findByLabelText('Scope title'), {
      key: 'ArrowDown',
    });
    act(() => {
      mocks.unregisterTitle();
      mocks.programmaticWrite();
    });

    expect(ref?.current.getBaselineSettings().post_type).toBe('story');
  });

  it('restores the normal plug UI if the catalog returns a removed saved plug', async () => {
    let catalog: any[] = [];
    const { ref, view } = renderSavedOmissionProvider(() => catalog);
    await screen.findByTestId('omitted-plug-saved');
    expect(
      ref?.current.getValues().settings['plug--saved--delay']
    ).toBe('3600000');

    fireEvent.click(screen.getByRole('button', { name: 'Remove from post' }));
    await waitFor(() => {
      expect(screen.queryByTestId('omitted-plug-saved')).toBeNull();
      expect(
        ref?.current.getValues().settings['plug--saved--delay']
      ).toBeUndefined();
    });

    catalog = [
      {
        identifier: 'saved',
        title: 'Saved automation',
        description: 'Returned',
        pickIntegration: [],
        fields: [],
      },
    ];
    view.rerender(
      <AttributionScopeProvider id="saved-omission-channel" ref={ref} />
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(screen.queryByTestId('omitted-plug-saved')).toBeNull();
    expect(screen.queryByTestId('plug-saved')).not.toBeNull();
    expect(
      ref?.current.getValues().settings['plug--saved--delay']
    ).toBeUndefined();
  });

  it('clears pending edit keys when recovery settles without a fold', async () => {
    const pollChannel = {
      ...channel,
      id: 'poll-channel',
      identifier: 'poll-test',
    };
    useLaunchStore.getState().reset();
    useLaunchStore.getState().setAllIntegrations([pollChannel]);
    useLaunchStore.getState().setDummy(false);
    useLaunchStore
      .getState()
      .addOrRemoveSelectedIntegration(pollChannel, { poll: { options: ['A'] } });
    const ref = useLaunchStore.getState().selectedIntegrations[0].ref;
    const settingsRoot = document.createElement('div');
    settingsRoot.id = 'social-settings';
    document.body.appendChild(settingsRoot);
    const plugData = { internalPlugs: [{ identifier: 'pending-plug' }] };
    mocks.swr.mockImplementation(() => ({ data: plugData, isLoading: false }));
    render(<ProgrammaticProvider id={pollChannel.id} ref={ref} />);

    fireEvent.click(await screen.findByTestId('user-poll-write'));
    fireEvent.click(await screen.findByTestId('internal-channels-ready'));
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));
    ref?.current.finishRecovery();

    expect(ref?.current.getBaselineSettings().poll).toEqual({
      options: ['A'],
      duration: 24,
    });
  });

  it('tracks a synthetic onChange widget before readiness', async () => {
    const syntheticChannel = {
      ...channel,
      id: 'synthetic-channel',
      identifier: 'synthetic-test',
    };
    useLaunchStore.getState().reset();
    useLaunchStore.getState().setAllIntegrations([syntheticChannel]);
    useLaunchStore.getState().setDummy(false);
    useLaunchStore
      .getState()
      .addOrRemoveSelectedIntegration(syntheticChannel, { tags: ['saved-tag'] });
    const ref = useLaunchStore.getState().selectedIntegrations[0].ref;
    const settingsRoot = document.createElement('div');
    settingsRoot.id = 'social-settings';
    document.body.appendChild(settingsRoot);
    const plugData = { internalPlugs: [{ identifier: 'pending-plug' }] };
    mocks.swr.mockImplementation(() => ({ data: plugData, isLoading: false }));
    render(<SyntheticProvider id={syntheticChannel.id} ref={ref} />);

    fireEvent.click(await screen.findByTestId('synthetic-write'));
    fireEvent.click(await screen.findByTestId('internal-channels-ready'));
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));

    expect(ref?.current.getBaselineSettings().tags).toEqual(['saved-tag']);
  });

  it('tracks a keyboard-committed synthetic widget before readiness', async () => {
    const syntheticChannel = {
      ...channel,
      id: 'synthetic-channel',
      identifier: 'synthetic-test',
    };
    useLaunchStore.getState().reset();
    useLaunchStore.getState().setAllIntegrations([syntheticChannel]);
    useLaunchStore.getState().setDummy(false);
    useLaunchStore
      .getState()
      .addOrRemoveSelectedIntegration(syntheticChannel, { tags: ['saved-tag'] });
    const ref = useLaunchStore.getState().selectedIntegrations[0].ref;
    const settingsRoot = document.createElement('div');
    settingsRoot.id = 'social-settings';
    document.body.appendChild(settingsRoot);
    const plugData = { internalPlugs: [{ identifier: 'pending-plug' }] };
    mocks.swr.mockImplementation(() => ({ data: plugData, isLoading: false }));
    render(<SyntheticProvider id={syntheticChannel.id} ref={ref} />);

    fireEvent.keyDown(await screen.findByTestId('synthetic-keydown'), {
      key: 'Enter',
    });
    fireEvent.click(await screen.findByTestId('internal-channels-ready'));
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));

    expect(ref?.current.getBaselineSettings().tags).toEqual(['saved-tag']);
  });

  it('does not attribute an unrelated write to a registered nested input', async () => {
    const nestedChannel = {
      ...channel,
      id: 'nested-interaction-channel',
      identifier: 'nested-interaction-test',
    };
    useLaunchStore.getState().reset();
    useLaunchStore.getState().setAllIntegrations([nestedChannel]);
    useLaunchStore.getState().setDummy(false);
    useLaunchStore.getState().addOrRemoveSelectedIntegration(nestedChannel, {
      subreddit: [{ value: 'Saved value' }],
      post_type: 'post',
    });
    const ref = useLaunchStore.getState().selectedIntegrations[0].ref;
    const settingsRoot = document.createElement('div');
    settingsRoot.id = 'social-settings';
    document.body.appendChild(settingsRoot);
    const plugData = { internalPlugs: [{ identifier: 'pending-plug' }] };
    mocks.swr.mockImplementation(() => ({ data: plugData, isLoading: false }));
    render(<NestedInteractionProvider id={nestedChannel.id} ref={ref} />);

    fireEvent.keyDown(await screen.findByLabelText('Nested setting'), {
      key: 'ArrowDown',
    });
    act(() => mocks.programmaticWrite());
    fireEvent.click(await screen.findByTestId('internal-channels-ready'));
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));

    expect(ref?.current.getBaselineSettings().post_type).toBe('story');
  });

  it('tracks a registered parent widget that writes a child path', async () => {
    const parentChannel = {
      ...channel,
      id: 'parent-path-channel',
      identifier: 'parent-path-test',
    };
    useLaunchStore.getState().reset();
    useLaunchStore.getState().setAllIntegrations([parentChannel]);
    useLaunchStore.getState().setDummy(false);
    useLaunchStore.getState().addOrRemoveSelectedIntegration(parentChannel, {
      subreddit: [{ value: 'Saved value' }],
    });
    const ref = useLaunchStore.getState().selectedIntegrations[0].ref;
    const settingsRoot = document.createElement('div');
    settingsRoot.id = 'social-settings';
    document.body.appendChild(settingsRoot);
    const plugData = { internalPlugs: [{ identifier: 'pending-plug' }] };
    mocks.swr.mockImplementation(() => ({
      data: plugData,
      isLoading: false,
    }));
    render(<ParentPathProvider id={parentChannel.id} ref={ref} />);

    fireEvent.change(await screen.findByLabelText('Parent path setting'), {
      target: { value: 'Edited value' },
    });
    fireEvent.click(await screen.findByTestId('internal-channels-ready'));
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));

    expect(ref?.current.getBaselineSettings().subreddit[0].value).toBe(
      'Saved value'
    );
  });

  it('reads the pre-edit value of a child-registered plug field on revert', async () => {
    const plugChannel = {
      ...channel,
      id: 'plug-revert-channel',
      identifier: 'plug-revert-test',
    };
    useLaunchStore.getState().reset();
    useLaunchStore.getState().setAllIntegrations([plugChannel]);
    useLaunchStore.getState().setDummy(false);
    useLaunchStore
      .getState()
      .addOrRemoveSelectedIntegration(plugChannel, {});
    const ref = useLaunchStore.getState().selectedIntegrations[0].ref;
    const settingsRoot = document.createElement('div');
    settingsRoot.id = 'social-settings';
    document.body.appendChild(settingsRoot);
    const plugData = { internalPlugs: [{ identifier: 'pending-plug' }] };
    mocks.swr.mockImplementation(() => ({
      data: plugData,
      isLoading: false,
    }));
    render(<PlugRevertProvider id={plugChannel.id} ref={ref} />);

    const delay = await screen.findByLabelText('Plug delay');
    fireEvent.change(delay, { target: { value: '3600000' } });
    fireEvent.change(delay, { target: { value: '0' } });
    fireEvent.click(await screen.findByTestId('internal-channels-ready'));
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));

    expect(ref?.current.getBaselineSettings()['plug--example--delay']).toBe('0');
  });

  it('tracks the Reddit title input before readiness', async () => {
    const redditChannel = {
      ...channel,
      id: 'reddit-channel',
      identifier: 'reddit',
    };
    const savedSubreddit = {
      subreddit: [
        {
          value: {
            id: 'subreddit-1',
            subreddit: 'selfhosted',
            title: 'Saved title',
            type: 'self',
            allow: ['self'],
            flairs: [] as unknown[],
            url: '',
            media: [] as unknown[],
          },
        },
      ],
    };
    const ref = renderProviderBeforeReadiness(
      RedditProvider,
      redditChannel,
      savedSubreddit
    );

    fireEvent.change(await screen.findByDisplayValue('Saved title'), {
      target: { value: 'Edited title' },
    });
    fireEvent.click(await screen.findByTestId('internal-channels-ready'));
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));

    expect(ref?.current.getBaselineSettings().subreddit[0].value.title).toBe(
      'Saved title'
    );
  });

  it('keeps a delayed Reddit subreddit removal out of the baseline', async () => {
    const redditChannel = {
      ...channel,
      id: 'reddit-remove-channel',
      identifier: 'reddit',
    };
    const ref = renderProviderBeforeReadiness(RedditProvider, redditChannel, {
      subreddit: [
        {
          value: {
            id: 'subreddit-1',
            subreddit: 'selfhosted',
            title: 'First title',
            type: 'self',
            allow: ['self'],
            flairs: [],
            url: '',
            media: [],
          },
        },
        {
          value: {
            id: 'subreddit-2',
            subreddit: 'postmill',
            title: 'Second title',
            type: 'self',
            allow: ['self'],
            flairs: [],
            url: '',
            media: [],
          },
        },
      ],
    });
    let confirmDelete!: (confirmed: boolean) => void;
    mocks.deleteDialog.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          confirmDelete = resolve;
        })
    );

    fireEvent.click(
      (await screen.findAllByRole('button', { name: 'Remove Subreddit' }))[1]
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      confirmDelete(true);
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(
        screen.getAllByRole('button', { name: 'Remove Subreddit' })
      ).toHaveLength(1)
    );
    fireEvent.click(await screen.findByTestId('internal-channels-ready'));
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));

    expect(ref?.current.getBaselineSettings().subreddit).toHaveLength(2);
  });

  it('keeps a delayed Canonical post selection out of the baseline', async () => {
    const canonicalChannel = {
      ...channel,
      id: 'canonical-channel',
      identifier: 'canonical-test',
    };
    const ref = renderProviderBeforeReadiness(
      CanonicalProvider,
      canonicalChannel,
      { canonical: '' }
    );
    let selectPost!: (url: string) => void;
    mocks.postSelector.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          selectPost = resolve;
        })
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Select post' }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      selectPost('https://example.com/selected-post');
      await Promise.resolve();
    });
    await screen.findByDisplayValue('https://example.com/selected-post');
    fireEvent.click(await screen.findByTestId('internal-channels-ready'));
    await waitFor(() => expect(ref?.current.isSettingsReady()).toBe(true));

    expect(ref?.current.getBaselineSettings().canonical).toBe('');
  });

  it.each([
    { name: 'Lemmy', Provider: LemmyProvider, label: 'Remove Community' },
    { name: 'Warpcast', Provider: WarpcastProvider, label: 'Remove channel' },
  ])('keeps the $name remove control semantic', async ({ Provider, label }) => {
    const integration = {
      ...channel,
      id: `${label}-channel`,
      identifier: label === 'Remove Community' ? 'lemmy' : 'warpcast',
    };
    renderProviderBeforeReadiness(Provider, integration, {
      subreddit: [
        {
          value: {
            id: 'community-1',
            subreddit: 'selfhosted',
            title: 'Saved title',
            name: '',
            url: '',
            body: '',
            media: [],
          },
        },
      ],
    });

    expect(await screen.findByRole('button', { name: label })).toHaveProperty(
      'type',
      'button'
    );
  });

  it('focuses the requested provider settings field', () => {
    vi.useFakeTimers();
    const settingsRoot = document.createElement('div');
    settingsRoot.id = 'social-settings';
    document.body.appendChild(settingsRoot);
    const ref = useLaunchStore.getState().selectedIntegrations[0].ref;
    render(<TestProviderWithSettings id={channel.id} ref={ref} />);

    act(() => ref?.current.fix('title'));
    act(() => vi.runAllTimers());

    expect(document.activeElement).toBe(document.querySelector('input[aria-label="Title"]'));
    settingsRoot.remove();
    vi.useRealTimers();
  });

  it('shows fresh plug controls and carries the inline threshold into setup', () => {
    renderThreadsSettings();

    const threshold = screen.getByLabelText(
      'The amount of likes to trigger the plug'
    ) as HTMLInputElement;
    const activate = screen.getByRole('switch', { name: 'Auto plug post' });
    expect(threshold.value).toBe('');

    fireEvent.change(threshold, { target: { value: '25' } });
    fireEvent.click(activate);

    expect(mocks.openModal).toHaveBeenCalledTimes(1);
    const modal = mocks.openModal.mock.calls[0][0];
    expect(modal.children.props.draft).toMatchObject({ likesAmount: '25' });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('keeps saved plug values and uses the existing activation endpoint', async () => {
    renderThreadsSettings([
      {
        id: 'saved-plug-1',
        activated: false,
        plugFunction: 'autoPlugPost',
        data: JSON.stringify([
          { name: 'likesAmount', value: '10' },
          { name: 'post', value: 'Saved follow-up' },
        ]),
      },
    ]);

    const threshold = screen.getByLabelText(
      'The amount of likes to trigger the plug'
    ) as HTMLInputElement;
    expect(threshold.value).toBe('10');

    fireEvent.click(screen.getByRole('switch', { name: 'Auto plug post' }));

    await waitFor(() =>
      expect(mocks.fetch).toHaveBeenCalledWith(
        '/integrations/plugs/saved-plug-1/activate',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({ status: true }),
        })
      )
    );
    expect(mocks.openModal).not.toHaveBeenCalled();
    expect(mocks.mutate).toHaveBeenCalled();
  });


  it('provides the existing post state and current composer date to the preview', () => {
    const initialDate = dayjs('2026-11-20T10:00:00');
    act(() => {
      useLaunchStore.getState().setCurrent(channel.id);
      useLaunchStore.getState().setDate(initialDate);
      useLaunchStore.getState().setGlobalValue([
        { id: 'post-1', key: 'post-1-key', content: 'Main post', delay: 0, media: [] },
      ]);
    });

    const { getByTestId } = render(
      <ExistingDataContextProvider
        value={{
          integration: channel.id,
          posts: [{ id: 'post-1', state: 'DRAFT' }],
          settings: {},
        }}
      >
        <TestProvider id={channel.id} />
      </ExistingDataContextProvider>
    );

    expect(getByTestId('preview').getAttribute('data-post-state')).toBe('DRAFT');
    expect(getByTestId('preview').getAttribute('data-date')).toBe(
      initialDate.toISOString()
    );

    const nextDate = dayjs('2026-11-21T16:05:00');
    act(() => useLaunchStore.getState().setDate(nextDate));
    expect(getByTestId('preview').getAttribute('data-date')).toBe(
      nextDate.toISOString()
    );
  });

  it('writes first comments through the real provider form and sanitized settings', () => {
    const ref = React.createRef<any>();
    render(<TestProvider ref={ref} id={channel.id} />);

    act(() => ref.current.setFirstComment('#launch #product'));

    expect(ref.current.getFirstComment()).toBe('#launch #product');
    expect(ref.current.getValues().settings.firstComment).toBe('#launch #product');
  });

  it.each([
    { state: 'invalid', secondOption: '' },
    { state: 'valid', secondOption: 'No' },
  ])(
    'stops re-rendering after $state poll validation settles',
    async ({ secondOption }) => {
      act(() => useLaunchStore.getState().setCurrent(channel.id));
      const ref = React.createRef<any>();
      let commits = 0;
      render(
        <React.Profiler
          id="poll-settings"
          onRender={() => {
            commits++;
          }}
        >
          <div id="social-settings" />
          <XProvider ref={ref} id={channel.id} />
        </React.Profiler>
      );

      fireEvent.click(screen.getByRole('checkbox', { name: 'Add Poll' }));
      fireEvent.change(screen.getByRole('textbox', { name: 'Poll option 1' }), {
        target: { value: 'Yes' },
      });
      fireEvent.change(screen.getByRole('textbox', { name: 'Poll option 2' }), {
        target: { value: secondOption },
      });

      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
      });
      const settledCommits = commits;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 500));
      });
      expect(commits).toBe(settledCommits);
    }
  );

  it('marks the provider invalid when a visible poll option is cleared below the minimum', async () => {
    act(() => useLaunchStore.getState().setCurrent(channel.id));
    const ref = React.createRef<any>();
    render(
      <>
        <div id="social-settings" />
        <XProvider ref={ref} id={channel.id} />
      </>
    );

    fireEvent.click(screen.getByRole('checkbox', { name: 'Add Poll' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Poll option 1' }), {
      target: { value: 'Yes' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: 'Poll option 2' }), {
      target: { value: 'No' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: 'Poll option 2' }), {
      target: { value: '' },
    });

    await waitFor(() =>
      expect(
        useLaunchStore.getState().providerValidation[channel.id]?.valid
      ).toBe(false)
    );
    expect((await ref.current.isValid()).valid).toBe(false);
    expect(ref.current.getValues().settings.poll).toEqual({
      options: ['Yes'],
      duration: 24,
    });
    expect(screen.getByRole('alert').textContent).toBe(
      'Add at least 2 poll options.'
    );
  });
});

describe('withProvider inline settings and validation', () => {
  const dribbble = {
    ...channel,
    id: 'dribbble-1',
    identifier: 'dribbble',
    providerName: 'Dribbble',
    name: 'Design account',
  };

  beforeEach(() => {
    useLaunchStore.getState().reset();
    useLaunchStore.getState().setAllIntegrations([dribbble]);
    useLaunchStore.getState().setDummy(true);
    useLaunchStore.getState().addOrRemoveSelectedIntegration(dribbble, {});
    useLaunchStore.getState().setGlobalValue([
      { id: 'post-1', key: 'post-1-key', content: '<p>Shared text</p>', delay: 0, media: [] },
    ]);
    useLaunchStore.getState().setCurrent(dribbble.id);
  });

  afterEach(() => {
    cleanup();
    useLaunchStore.getState().reset();
  });

  it('shows the missing title before submit and clears validation after editing', async () => {
    const { container } = render(
      <>
        <div id="social-content">
          <div id="social-settings" />
        </div>
        <RequiredProvider id={dribbble.id} />
      </>
    );

    expect(
      await screen.findByRole('heading', { name: 'Dribbble details' })
    ).toBeTruthy();
    expect(await screen.findByText('Title is required')).toBeTruthy();
    expect(screen.queryByText('Design account Settings')).toBeNull();
    expect(container.querySelector('#social-settings style')).toBeNull();
    await waitFor(() =>
      expect(
        useLaunchStore.getState().providerValidation[dribbble.id]?.valid
      ).toBe(false)
    );

    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'A shot title' },
    });
    await waitFor(() =>
      expect(
        useLaunchStore.getState().providerValidation[dribbble.id]
      ).toEqual({ valid: true, errors: [] })
    );
    expect(screen.queryByText('Title is required')).toBeNull();
  });

  it('publishes a missing title while All is selected, before opening the form', async () => {
    useLaunchStore.getState().setCurrent('global');
    render(
      <>
        <div id="social-settings" />
        <RequiredProvider id={dribbble.id} />
      </>
    );

    expect(screen.queryByRole('textbox')).toBeNull();
    await waitFor(() =>
      expect(
        useLaunchStore.getState().providerValidation[dribbble.id]
      ).toEqual({ valid: false, errors: ['Title is required'] })
    );
  });

  it('validates registered defaults before the channel tab is opened and after it closes', async () => {
    const defaulted = {
      ...channel,
      id: 'defaulted-1',
      identifier: 'tiktok',
      providerName: 'TikTok',
    };
    useLaunchStore.getState().reset();
    useLaunchStore.getState().setDummy(true);
    useLaunchStore.getState().addOrRemoveSelectedIntegration(defaulted, {});
    useLaunchStore.getState().setCurrent('global');
    const providerRef = React.createRef<any>();
    render(
      <>
        <div id="social-settings" />
        <DefaultedProvider ref={providerRef} id={defaulted.id} />
      </>
    );

    await waitFor(() =>
      expect(
        useLaunchStore.getState().providerValidation[defaulted.id]
      ).toEqual({ valid: true, errors: [] })
    );
    const section = document.querySelector<HTMLElement>(
      'section[data-id="defaulted-1"]'
    );
    expect(section?.hidden).toBe(true);
    expect(
      screen.getByRole('checkbox', { name: 'Comments enabled', hidden: true })
    ).toBeDefined();
    expect((await providerRef.current.isValid()).valid).toBe(true);
    expect((await providerRef.current.isValid()).settings).toMatchObject({
      commentsEnabled: true,
      duetEnabled: false,
    });

    act(() => useLaunchStore.getState().setCurrent(defaulted.id));
    expect(section?.hidden).toBe(false);
    act(() => useLaunchStore.getState().setCurrent('global'));
    expect(section?.hidden).toBe(true);
    expect((await providerRef.current.isValid()).valid).toBe(true);
    expect(
      useLaunchStore.getState().providerValidation[defaulted.id]
    ).toEqual({ valid: true, errors: [] });
  });

  it('keeps settings values when switching between the channel and All', async () => {
    render(
      <>
        <div id="social-settings" />
        <RequiredProvider id={dribbble.id} />
      </>
    );
    const title = await screen.findByRole('textbox');
    fireEvent.change(title, { target: { value: 'Preserved title' } });

    act(() => useLaunchStore.getState().setCurrent('global'));
    expect(screen.queryByRole('textbox')).toBeNull();
    act(() => useLaunchStore.getState().setCurrent(dribbble.id));
    expect(screen.getByRole('textbox')).toHaveProperty(
      'value',
      'Preserved title'
    );
  });
});


describe('withProvider Designer format media', () => {
  const catalog = {
    design: { id: 'design-1', name: 'Launch' },
    sourceFileId: 'file-ig',
    sourceOutputId: 'ig',
    formats: [
      {
        outputId: 'ig', formatId: 'ig-portrait', name: 'IG', width: 1080, height: 1350,
        provider: 'instagram', category: 'social', file: { id: 'file-ig', path: '/ig.png' },
      },
      {
        outputId: 'fb', formatId: 'fb-post', name: 'Facebook', width: 1200, height: 630,
        provider: 'facebook', category: 'social', file: { id: 'file-fb', path: '/fb.png' },
      },
      {
        outputId: 'story', formatId: 'ig-story', name: 'Story', width: 1080, height: 1920,
        provider: 'instagram', category: 'story', file: { id: 'file-story', path: '/story.png' },
      },
    ],
  } as const;

  beforeEach(() => {
    useLaunchStore.getState().reset();
    useLaunchStore.getState().setDummy(true);
  });

  afterEach(() => {
    cleanup();
    useLaunchStore.getState().reset();
  });

  it('returns per-channel media with the same caption and no internal text fork', () => {
    const instagram = { ...channel, id: 'ig', identifier: 'instagram' };
    const facebook = { ...channel, id: 'fb', identifier: 'facebook' };
    useLaunchStore.getState().setAllIntegrations([instagram, facebook]);
    useLaunchStore.getState().addOrRemoveSelectedIntegration(instagram, { post_type: 'post' });
    useLaunchStore.getState().addOrRemoveSelectedIntegration(facebook, { post_type: 'post' });
    useLaunchStore.getState().setGlobalValue([
      { id: 'value-1', key: 'value-key-1', content: '<p>Same caption</p>', delay: 0, media: [{ id: 'file-ig', path: '/ig.png' }] },
    ]);
    const attachmentKey = designAttachmentKey('value-1', 'file-ig');
    useLaunchStore.getState().setDesignAttachment(attachmentKey, catalog as any);
    const igRef = React.createRef<any>();
    const fbRef = React.createRef<any>();

    render(<><TestProvider ref={igRef} id="ig" /><TestProvider ref={fbRef} id="fb" /></>);

    expect(igRef.current.getValues().values[0]).toMatchObject({
      content: '<p>Same caption</p>', media: [{ id: 'file-ig' }],
    });
    expect(fbRef.current.getValues().values[0]).toMatchObject({
      content: '<p>Same caption</p>', media: [{ id: 'file-fb' }],
    });
    expect(useLaunchStore.getState().internal).toEqual([]);

    act(() => useLaunchStore.getState().setDesignManualSelection(attachmentKey, 'ig', 'story'));
    expect(igRef.current.getValues().values[0].media[0].id).toBe('file-story');

    act(() => useLaunchStore.getState().addRemoveInternal('ig'));
    act(() => useLaunchStore.getState().setInternalValueMedia('ig', 0, [{ id: 'hand-picked', path: '/hand.png' }]));
    act(() => useLaunchStore.getState().setDesignManualSelection(attachmentKey, 'ig', 'ig'));
    expect(igRef.current.getValues().values[0].media).toEqual([{ id: 'hand-picked', path: '/hand.png' }]);
  });

  it('uses the provider form post_type to select Story media', () => {
    const instagram = { ...channel, id: 'ig', identifier: 'instagram' };
    useLaunchStore.getState().setAllIntegrations([instagram]);
    useLaunchStore.getState().addOrRemoveSelectedIntegration(instagram, { post_type: 'story' });
    useLaunchStore.getState().setGlobalValue([
      { id: 'value-1', key: 'value-key-1', content: '<p>Same caption</p>', delay: 0, media: [{ id: 'file-ig', path: '/ig.png' }] },
    ]);
    useLaunchStore.getState().setDesignAttachment(
      designAttachmentKey('value-1', 'file-ig'),
      catalog as any,
    );
    const igRef = React.createRef<any>();

    render(<TestProvider ref={igRef} id="ig" />);

    expect(igRef.current.getValues().values[0].media[0].id).toBe('file-story');
    expect(useLaunchStore.getState().internal).toEqual([]);
  });
});
