import 'reflect-metadata';
import React from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import dayjs from 'dayjs';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import { ExistingDataContextProvider } from '@postmill-ai/frontend/components/launches/helpers/use.existing.data';
import { PostComment } from '@postmill-ai/frontend/components/composer/providers/post-comment.enum';
import { withProvider } from './high.order.provider';
import { designAttachmentKey } from '@postmill-ai/frontend/components/composer/design-format-matching';

const fetchMock = vi.fn();

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

vi.mock('swr', () => ({
  default: () => ({ data: { internalPlugs: [] }, isLoading: false }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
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

vi.mock('@postmill-ai/frontend/components/composer/providers/channel.global.plugs', () => ({
  ChannelGlobalPlugs: () => null,
}));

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

const TestProvider = withProvider({
  postComment: PostComment.ALL,
  minimumCharacters: [],
  SettingsComponent: null,
  maximumCharacters: 100,
});

const selectChannel = () => {
  useLaunchStore.getState().addOrRemoveSelectedIntegration(channel, {});
};

describe('withProvider selection lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useLaunchStore.getState().reset();
    useLaunchStore.getState().setAllIntegrations([channel]);
    useLaunchStore.getState().setDummy(true);
    selectChannel();
  });

  afterEach(() => {
    cleanup();
    useLaunchStore.getState().reset();
  });

  it('unmounts cleanly when its channel is removed and can be selected again', () => {
    const { container } = render(<TestProvider id={channel.id} />);
    expect(container.firstChild).not.toBeNull();

    act(() => selectChannel());
    expect(container.firstChild).toBeNull();

    act(() => selectChannel());
    expect(container.firstChild).not.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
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
