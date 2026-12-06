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
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import { PostComment } from '@postmill-ai/frontend/components/composer/providers/post-comment.enum';
import { useFormContext } from 'react-hook-form';
import { withProvider } from './high.order.provider';
import { useFormContext } from 'react-hook-form';
import { Input } from '@postmill-ai/react/form/input';
import { DribbbleDto } from '@postmill-ai/nestjs-libraries/dtos/posts/providers-settings/dribbble.dto';
import { IsBoolean } from 'class-validator';

const fetchMock = vi.fn();

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => fetchMock,
}));

vi.mock('swr', () => ({
  default: () => ({ data: { internalPlugs: [] }, isLoading: false }),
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

vi.mock('@postmill-ai/frontend/components/launches/general.preview.component', () => ({
  GeneralPreviewComponent: () => <div data-testid="preview" />,
}));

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
      { id: 'post-1', content: '<p>Shared text</p>', delay: 0, media: [] },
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
