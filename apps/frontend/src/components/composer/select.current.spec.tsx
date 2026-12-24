import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  render,
  screen,
  fireEvent,
  cleanup,
  waitFor,
  within,
} from '@testing-library/react';
import { SelectCurrent } from './select.current';
import { useLaunchStore } from './store';
import type { Integrations } from '@postmill-ai/frontend/components/launches/calendar.context';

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

const integration: Integrations = {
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
  changeProfilePicture: false,
  additionalSettings: '',
  changeNickName: false,
  time: [],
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
  });

  it('supports arrow-key navigation between channel tabs', () => {
    render(<SelectCurrent onEditChannels={vi.fn()} />);
    const global = screen.getByRole('tab', { name: 'Global (all channels)' });
    const channel = screen.getByRole('tab', {
      name: 'Instagram · Postmill AI',
    });

    expect(global.tabIndex).toBe(0);
    expect(channel.tabIndex).toBe(-1);

    fireEvent.keyDown(global, { key: 'ArrowRight' });

    expect(useLaunchStore.getState().current).toBe('instagram-1');
    expect(document.activeElement).toBe(channel);
    expect(channel.tabIndex).toBe(0);
    expect(global.tabIndex).toBe(-1);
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

  it('shows validation and customization indicators independently', () => {
    const invalidIntegration = {
      ...integration,
      id: 'dribbble-1',
      identifier: 'dribbble',
      providerName: 'Dribbble',
      name: 'Design account',
    };
    const secondInvalidIntegration = {
      ...invalidIntegration,
      id: 'dribbble-2',
      name: 'Second design account',
    };
    useLaunchStore.setState({
      integrations: [invalidIntegration, secondInvalidIntegration],
      selectedIntegrations: [
        { integration: invalidIntegration, settings: {} },
        { integration: secondInvalidIntegration, settings: {} },
      ],
      internal: [
        { integration: invalidIntegration, integrationValue: [] },
      ],
      providerValidation: {
        'dribbble-1': { valid: false, errors: ['Title is required'] },
        'dribbble-2': { valid: false, errors: ['Title is required'] },
      },
    });
    const { container } = render(
      <SelectCurrent onEditChannels={vi.fn()} />,
    );

    const tab = screen.getByRole('tab', {
      name: 'Dribbble · Design account · Title is required',
    });
    expect(tab.getAttribute('data-tooltip-content')).toBe(
      'Dribbble · Design account · Title is required',
    );
    expect(
      screen.getByRole('tab', {
        name: 'Dribbble · Second design account · Title is required',
      }),
    ).toBeDefined();
    const invalidIndicator = container.querySelector(
      '[data-validation-indicator="dribbble-1"]',
    );
    expect(invalidIndicator).not.toBeNull();
    // The tab track clips both axes at its edge. Keep the 10px validation dot
    // fully inside the tile instead of hanging 3px over the bottom/start.
    expect(invalidIndicator?.className).toContain('bottom-0');
    expect(invalidIndicator?.className).toContain('inset-s-0');
    expect(invalidIndicator?.className).not.toContain('-bottom-[3px]');
    expect(invalidIndicator?.className).not.toContain('inset-s-[-3px]');

    const globalIndicator = container.querySelector(
      '[data-tooltip-content="No longer in global mode"]',
    );
    expect(globalIndicator).not.toBeNull();
    expect(globalIndicator?.className).toContain('top-0');
    expect(globalIndicator?.className).toContain('inset-e-0');
    expect(globalIndicator?.className).not.toContain('-top-[3px]');
    expect(globalIndicator?.className).not.toContain('inset-e-[-3px]');

    fireEvent.click(tab);
    expect(useLaunchStore.getState().current).toBe('dribbble-1');
  });

  it('marks an invalid channel folded into the More channels menu', () => {
    const integrations = Array.from({ length: 9 }, (_, index) => ({
      ...integration,
      id: `facebook-${index + 1}`,
      name: `Account ${index + 1}`,
      identifier: 'facebook',
      providerName: 'Facebook',
    }));
    const invalid = integrations[8];
    useLaunchStore.setState({
      integrations,
      selectedIntegrations: integrations.map((item) => ({
        integration: item,
        settings: {},
      })),
      current: 'global',
      internal: [],
      providerValidation: {
        [invalid.id]: { valid: false, errors: ['Title is required'] },
      },
    });
    render(<SelectCurrent onEditChannels={vi.fn()} />);

    fireEvent.click(
      screen.getAllByRole('button', { name: 'More channels' })[0],
    );

    const entry = within(screen.getByRole('menu')).getByRole('menuitem', {
      name: 'Facebook · Account 9 · Title is required',
    });
    expect(entry.textContent).toContain('Facebook · Account 9');
    expect(
      entry.querySelector(`[data-validation-indicator="${invalid.id}"]`),
    ).not.toBeNull();
  });

  it('gives the channel remove badge room inside the clipped tab track', () => {
    render(<SelectCurrent onEditChannels={vi.fn()} />);

    const track = document.querySelector('[data-slot="tabs-track"]');
    expect(track?.className).toContain('py-[10px]');
    expect(track?.className).toContain('-my-[10px]');

    const badge = screen.getByRole('button', {
      name: 'Remove from this post',
    });
    // The badge is 16x16 and starts 5px above the tile. Its focus ring adds a
    // 2px offset and 2px outline, so it reaches 9px above the tile — inside
    // the 10px track padding. It also starts 4px in from the inline edge so
    // the ring stays inside the horizontally scrolling track. Without those
    // offsets the track clips the circle and the ring, leaving less than the
    // required 16x16 hit area visible.
    expect(badge.className).toContain('h-[16px]');
    expect(badge.className).toContain('w-[16px]');
    expect(badge.className).toContain('-top-[5px]');
    expect(badge.className).toContain('inset-s-[4px]');
    expect(badge.className).toContain('focus-visible:outline-offset-2');
  });

  it('keeps the locked presentation', () => {
    useLaunchStore.setState({ locked: true });
    const { container } = render(
      <SelectCurrent onEditChannels={vi.fn()} />,
    );
    expect(container.firstChild).toHaveProperty(
      'className',
      expect.stringContaining('pointer-events-none'),
    );
  });
});
