import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  render,
  screen,
  fireEvent,
  cleanup,
  waitFor,
} from '@testing-library/react';
import { SelectCurrent } from './select.current';
import { useLaunchStore } from './store';

const decisionOpen = vi.hoisted(() => vi.fn());

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useDecisionModal: () => ({ open: decisionOpen }),
}));

vi.mock(
  '@postmill-ai/react/translation/get.transation.service.client',
  async () => {
    const { default: i18next } = await import('i18next');
    const { default: en } =
      await import('@postmill-ai/react/translation/locales/en/translation.json');
    const instance = i18next.createInstance();
    await instance.init({
      lng: 'en',
      fallbackLng: 'en',
      defaultNS: 'translation',
      resources: { en: { translation: en } },
    });
    return { useT: () => instance.t.bind(instance) };
  },
);

vi.mock('@postmill-ai/react/helpers/safe.image', () => ({
  default: ({ src, alt, className, width, height }: any) => (
    // eslint-disable-next-line @next/next/no-img-element -- test mock
    <img
      src={src}
      alt={alt}
      className={className}
      width={width}
      height={height}
    />
  ),
}));

const integration = {
  id: 'instagram-1',
  name: 'Postmill AI',
  identifier: 'instagram',
  providerName: 'Instagram',
  picture: '/account.png',
  inBetweenSteps: false,
  disabled: false,
  editor: 'normal' as const,
  display: 'Postmill AI',
  type: 'social',
};

describe('SelectCurrent', () => {
  beforeEach(() => {
    decisionOpen.mockReset().mockResolvedValue(false);
    useLaunchStore.setState({
      integrations: [integration],
      selectedIntegrations: [{ integration, settings: {} }],
      current: 'global',
      internal: [],
      locked: false,
      hide: false,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('puts the platform first and labels every tile control and indicator', () => {
    useLaunchStore.setState({
      internal: [{ integration, integrationValue: [] }],
    });
    render(<SelectCurrent onEditChannels={vi.fn()} />);

    expect(screen.getByText('Post To · 1 channel')).toBeDefined();
    const channelTab = screen.getByRole('tab', {
      name: 'Instagram · Postmill AI',
    });
    expect(channelTab.getAttribute('data-tooltip-content')).toBe(
      'Instagram · Postmill AI',
    );
    expect(screen.getByRole('img', { name: 'Instagram' })).toBeDefined();
    expect(screen.getByRole('img', { name: 'Postmill AI' })).toBeDefined();
    expect(
      screen
        .getByRole('tab', { name: 'Global (all channels)' })
        .getAttribute('data-tooltip-content'),
    ).toBe('All channels');
    expect(
      screen
        .getByRole('button', { name: 'Add channels' })
        .getAttribute('data-tooltip-content'),
    ).toBe('Add channels');
    expect(
      screen
        .getByRole('button', { name: 'Remove from this post' })
        .getAttribute('data-tooltip-content'),
    ).toBe('Remove from this post');
    expect(
      document.querySelector(
        '[data-tooltip-content="No longer in global mode"]',
      ),
    ).not.toBeNull();
  });

  it('opens the picker from both the plus tile and Edit channels', () => {
    const onEditChannels = vi.fn();
    render(<SelectCurrent onEditChannels={onEditChannels} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add channels' }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit channels' }));
    expect(onEditChannels).toHaveBeenCalledTimes(2);
  });

  it('keeps channel tab selection behavior', () => {
    render(<SelectCurrent onEditChannels={vi.fn()} />);
    fireEvent.click(
      screen.getByRole('tab', { name: 'Instagram · Postmill AI' }),
    );
    expect(useLaunchStore.getState().current).toBe('instagram-1');
    expect(useLaunchStore.getState().hide).toBe(true);
  });

  it('shows the exact removal copy and keeps the channel on cancel', async () => {
    render(<SelectCurrent onEditChannels={vi.fn()} />);
    fireEvent.click(
      screen.getByRole('button', { name: 'Remove from this post' }),
    );

    await waitFor(() => expect(decisionOpen).toHaveBeenCalled());
    expect(decisionOpen).toHaveBeenCalledWith({
      title: 'Remove Instagram from this post?',
      description:
        "This post won't go to Instagram (Postmill AI). Your Instagram account stays connected to Postmill.",
      approveLabel: 'Remove from post',
      cancelLabel: 'Cancel',
      approveDanger: true,
    });
    expect(useLaunchStore.getState().selectedIntegrations).toHaveLength(1);
    expect(useLaunchStore.getState().integrations).toHaveLength(1);
  });

  it('does not HTML-escape account names in the confirmation copy', async () => {
    const namedIntegration = { ...integration, name: "Ben & Jerry's" };
    useLaunchStore.setState({
      integrations: [namedIntegration],
      selectedIntegrations: [{ integration: namedIntegration, settings: {} }],
    });
    render(<SelectCurrent onEditChannels={vi.fn()} />);
    fireEvent.click(
      screen.getByRole('button', { name: 'Remove from this post' }),
    );

    await waitFor(() => expect(decisionOpen).toHaveBeenCalled());
    expect(decisionOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Remove Instagram from this post?',
        description:
          "This post won't go to Instagram (Ben & Jerry's). Your Instagram account stays connected to Postmill.",
      }),
    );
  });

  it('removes only the post selection after confirmation', async () => {
    decisionOpen.mockResolvedValue(true);
    useLaunchStore.setState({ current: 'instagram-1' });
    render(<SelectCurrent onEditChannels={vi.fn()} />);
    fireEvent.click(
      screen.getByRole('button', { name: 'Remove from this post' }),
    );

    await waitFor(() =>
      expect(useLaunchStore.getState().selectedIntegrations).toHaveLength(0),
    );
    expect(useLaunchStore.getState().integrations).toHaveLength(1);
    expect(useLaunchStore.getState().current).toBe('global');
  });
});
