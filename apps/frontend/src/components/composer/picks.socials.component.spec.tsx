import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  render,
  screen,
  fireEvent,
  cleanup,
  waitFor,
} from '@testing-library/react';
import { PicksSocialsComponent } from './picks.socials.component';
import { useLaunchStore } from './store';

const decisionOpen = vi.hoisted(() => vi.fn());

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useDecisionModal: () => ({ open: decisionOpen }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (key: string, fallback?: string, params: Record<string, string> = {}) =>
      Object.entries(params).reduce(
        (text, [name, value]) => text.replaceAll(`{{${name}}}`, value),
        fallback || key,
      ),
}));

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

vi.mock('@postmill-ai/react/helpers/image.with.fallback', () => ({
  default: ({ src, alt, className, style, width, height }: any) => (
    // eslint-disable-next-line @next/next/no-img-element -- test mock
    <img
      src={src}
      alt={alt}
      className={className}
      style={style}
      width={width}
      height={height}
    />
  ),
}));

const platformName = (index: number) =>
  index < 2 ? 'X' : index < 4 ? 'LinkedIn Page' : 'Facebook';

const makeIntegrations = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    id: `int-${i}`,
    name: `Channel ${i + 1}`,
    identifier: i < 2 ? 'twitter' : i < 4 ? 'linkedin' : 'facebook',
    providerName: platformName(i),
    picture: '/pic.png',
    inBetweenSteps: false,
    disabled: false,
    editor: 'normal' as const,
    display: 'Channel',
    type: 'social',
  }));

const selectChannel = (index: number) => {
  const integration = makeIntegrations(8)[index];
  useLaunchStore.setState({
    selectedIntegrations: [{ integration, settings: {} }],
  });
  return integration;
};

describe('PicksSocialsComponent', () => {
  beforeEach(() => {
    decisionOpen.mockReset().mockResolvedValue(false);
    useLaunchStore.setState({
      integrations: makeIntegrations(8),
      selectedIntegrations: [],
      locked: false,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('renders icon row when there are 4 or fewer selectable integrations', () => {
    useLaunchStore.setState({ integrations: makeIntegrations(4) });
    render(<PicksSocialsComponent toolTip />);
    expect(screen.getAllByRole('button', { name: / · Channel / })).toHaveLength(
      4,
    );
    expect(
      screen.queryByRole('button', { name: /select channels/i }),
    ).toBeNull();
  });

  it('renders dropdown trigger when there are more than 4 selectable integrations', () => {
    render(<PicksSocialsComponent />);
    expect(
      screen.getByRole('button', { name: /select channels/i }),
    ).toBeDefined();
  });

  it('opens dropdown and filters by search', () => {
    render(<PicksSocialsComponent />);
    fireEvent.click(screen.getByRole('button', { name: /select channels/i }));
    expect(screen.getByRole('listbox')).toBeDefined();
    expect(screen.getAllByRole('option')).toHaveLength(8);

    fireEvent.change(screen.getByPlaceholderText(/search channels/i), {
      target: { value: 'Channel 1' },
    });
    expect(screen.getAllByRole('option')).toHaveLength(1);
  });

  it('shows platform display names in rows and group headers and searches them', () => {
    render(<PicksSocialsComponent />);
    fireEvent.click(screen.getByRole('button', { name: /select channels/i }));
    expect(screen.getAllByText('Facebook').length).toBeGreaterThan(1);
    expect(screen.getAllByText('Channel 5').length).toBeGreaterThan(0);

    fireEvent.change(screen.getByPlaceholderText(/search channels/i), {
      target: { value: 'LinkedIn' },
    });
    expect(screen.getAllByRole('option')).toHaveLength(2);
  });

  it('filters by platform name without showing raw group identifiers', () => {
    render(<PicksSocialsComponent />);
    fireEvent.click(screen.getByRole('button', { name: /select channels/i }));

    fireEvent.change(screen.getByPlaceholderText(/search channels/i), {
      target: { value: 'LinkedIn Page' },
    });

    expect(screen.getAllByRole('option')).toHaveLength(2);
    expect(screen.getAllByText('LinkedIn Page').length).toBeGreaterThan(0);
    expect(screen.queryByText('linkedin')).toBeNull();
  });

  it('adds an unselected channel without confirmation', () => {
    render(<PicksSocialsComponent />);
    fireEvent.click(screen.getByRole('button', { name: /select channels/i }));
    fireEvent.click(screen.getAllByRole('option')[0]);
    expect(decisionOpen).not.toHaveBeenCalled();
    expect(
      useLaunchStore.getState().selectedIntegrations[0].integration.id,
    ).toBe('int-4');
  });

  it('keeps a selected channel when dropdown removal is cancelled', async () => {
    selectChannel(4);
    render(<PicksSocialsComponent />);
    fireEvent.click(screen.getByRole('button', { name: /1 channel/i }));
    fireEvent.click(screen.getAllByRole('option')[0]);

    await waitFor(() => expect(decisionOpen).toHaveBeenCalled());
    expect(decisionOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Remove Facebook from this post?',
        approveLabel: 'Remove from post',
        approveDanger: true,
      }),
    );
    expect(useLaunchStore.getState().selectedIntegrations).toHaveLength(1);
  });

  it('removes a selected dropdown channel after confirmation', async () => {
    selectChannel(4);
    decisionOpen.mockResolvedValue(true);
    render(<PicksSocialsComponent />);
    fireEvent.click(screen.getByRole('button', { name: /1 channel/i }));
    fireEvent.click(screen.getAllByRole('option')[0]);

    await waitFor(() =>
      expect(useLaunchStore.getState().selectedIntegrations).toHaveLength(0),
    );
  });

  it('uses the same confirmation in the small-channel icon row', async () => {
    const integrations = makeIntegrations(4);
    useLaunchStore.setState({
      integrations,
      selectedIntegrations: [{ integration: integrations[0], settings: {} }],
    });
    render(<PicksSocialsComponent toolTip />);
    fireEvent.click(screen.getByRole('button', { name: 'X · Channel 1' }));

    await waitFor(() => expect(decisionOpen).toHaveBeenCalled());
    expect(useLaunchStore.getState().selectedIntegrations).toHaveLength(1);
  });

  it('supports a controlled triggerless panel below the channel tiles', () => {
    const onOpenChange = vi.fn();
    render(
      <PicksSocialsComponent
        open
        onOpenChange={onOpenChange}
        hideTrigger
        forcePanel
      />,
    );
    expect(
      screen.queryByRole('button', { name: /select channels/i }),
    ).toBeNull();
    expect(screen.getByRole('listbox')).toBeDefined();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('closes dropdown on Escape', () => {
    render(<PicksSocialsComponent />);
    fireEvent.click(screen.getByRole('button', { name: /select channels/i }));
    expect(screen.queryByRole('listbox')).toBeDefined();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('closes dropdown on outside click', () => {
    render(<PicksSocialsComponent />);
    fireEvent.click(screen.getByRole('button', { name: /select channels/i }));
    expect(screen.queryByRole('listbox')).toBeDefined();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('exposes aria-expanded on the dropdown trigger', () => {
    render(<PicksSocialsComponent />);
    const trigger = screen.getByRole('button', { name: /select channels/i });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
  });

  it('does not remove a channel while locked', async () => {
    selectChannel(4);
    useLaunchStore.setState({ locked: true });
    render(<PicksSocialsComponent />);
    fireEvent.click(screen.getByRole('button', { name: /1 channel/i }));
    fireEvent.click(screen.getAllByRole('option')[0]);
    await Promise.resolve();
    expect(decisionOpen).not.toHaveBeenCalled();
    expect(useLaunchStore.getState().selectedIntegrations).toHaveLength(1);
  });

  it('allowedIdentifiers limits the icon-row list to matching identifiers', () => {
    useLaunchStore.setState({ integrations: makeIntegrations(4) });
    render(<PicksSocialsComponent allowedIdentifiers={['twitter']} />);
    expect(screen.getAllByRole('button', { name: /^X · / })).toHaveLength(2);
  });

  it('allowedIdentifiers limits dropdown options to matching identifiers', () => {
    useLaunchStore.setState({ integrations: makeIntegrations(10) });
    render(<PicksSocialsComponent allowedIdentifiers={['facebook']} />);
    fireEvent.click(screen.getByRole('button', { name: /select channels/i }));
    expect(screen.getAllByRole('option')).toHaveLength(6);
  });

  it('hides selected channels that fall outside allowedIdentifiers', () => {
    const integrations = makeIntegrations(6);
    useLaunchStore.setState({
      integrations,
      selectedIntegrations: [
        { integration: integrations[0], settings: {} },
        { integration: integrations[2], settings: {} },
      ],
    });
    render(<PicksSocialsComponent allowedIdentifiers={['linkedin']} />);
    expect(
      screen.queryByRole('button', { name: /select channels/i }),
    ).toBeNull();
  });
});
