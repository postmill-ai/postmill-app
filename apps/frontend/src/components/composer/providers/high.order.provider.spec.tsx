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
import { useFormContext } from 'react-hook-form';
import { withProvider } from './high.order.provider';
import { designAttachmentKey } from '@postmill-ai/frontend/components/composer/design-format-matching';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  swr: vi.fn(),
  openModal: vi.fn(),
  mutate: vi.fn(),
}));

vi.mock('@postmill-ai/frontend/components/layout/set.timezone', async () => {
  const dayjs = (await import('dayjs')).default;
  return { newDayjs: () => dayjs() };
});

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));

vi.mock('swr', () => ({
  default: (key: string) => mocks.swr(key),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string) => fallback || key,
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
  InternalChannels: () => null,
}));

vi.mock('@postmill-ai/react/helpers/safe.image', () => ({
  default: () => null,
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

const ThreadsTestProvider = withProvider({
  postComment: PostComment.POST,
  minimumCharacters: [],
  SettingsComponent: () => <div>Threads settings</div>,
  maximumCharacters: 500,
});

const selectChannel = (integration = channel) => {
  useLaunchStore.getState().addOrRemoveSelectedIntegration(integration, {});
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
    const activate = screen.getByRole('button', { name: 'Activate plug' });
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

    fireEvent.click(screen.getByRole('button', { name: 'Activate plug' }));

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
        { id: 'post-1', content: 'Main post', delay: 0, media: [] },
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
      { id: 'value-1', content: '<p>Same caption</p>', delay: 0, media: [{ id: 'file-ig', path: '/ig.png' }] },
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
      { id: 'value-1', content: '<p>Same caption</p>', delay: 0, media: [{ id: 'file-ig', path: '/ig.png' }] },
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
