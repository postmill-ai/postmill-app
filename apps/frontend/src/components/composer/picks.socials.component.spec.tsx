import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import i18next from 'i18next';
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
import type { Integrations } from '@postmill-ai/frontend/components/launches/calendar.context';

const decisionOpen = vi.hoisted(() => vi.fn());
const realTranslator = vi.hoisted(() => ({
  t: null as null | ((key: string, params?: Record<string, unknown>) => string),
}));

vi.mock('@postmill-ai/frontend/components/layout/new-modal', () => ({
  useDecisionModal: () => ({ open: decisionOpen }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (key: string, fallback?: string, params: Record<string, unknown> = {}) => {
      if (realTranslator.t) {
        return realTranslator.t(key, params);
      }
      return Object.entries(params).reduce(
        (text, [name, value]) => text.replaceAll(`{{${name}}}`, String(value)),
        fallback || key,
      );
    },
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

const makeIntegrations = (count: number): Integrations[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `int-${i}`,
    name: `Channel ${i + 1}`,
    identifier: i < 2 ? 'twitter' : i < 4 ? 'linkedin' : 'facebook',
    providerName: i < 2 ? 'X' : i < 4 ? 'LinkedIn Page' : 'Facebook',
    picture: '/pic.png',
    inBetweenSteps: false,
    disabled: false,
    editor: 'normal' as const,
    display: 'Channel',
    type: 'social',
    changeProfilePicture: false,
    additionalSettings: '',
    changeNickName: false,
    time: [],
  }));

const selectChannel = (index: number) => {
  const integration = makeIntegrations(8)[index];
  useLaunchStore.setState({
    selectedIntegrations: [{ integration, settings: {} }],
  });
  return integration;
};

const localeRoot = path.resolve(
  __dirname,
  '../../../../../libraries/react-shared-libraries/src/translation/locales',
);
const readCatalog = (locale: string) =>
  JSON.parse(
    fs.readFileSync(path.join(localeRoot, locale, 'translation.json'), 'utf8'),
  ) as Record<string, string>;

describe('PicksSocialsComponent', () => {
  beforeEach(() => {
    decisionOpen.mockReset().mockResolvedValue(false);
    realTranslator.t = null;
    useLaunchStore.setState({
      integrations: makeIntegrations(8),
      selectedIntegrations: [],
      locked: false,
    });
  });

  afterEach(() => {
    realTranslator.t = null;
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

  it('keeps the Designer dropdown searchable and selection immediate with more than 4 channels', () => {
    render(<PicksSocialsComponent transactional={false} />);
    fireEvent.click(screen.getByRole('button', { name: /select channels/i }));

    expect(screen.getByPlaceholderText(/search channels/i)).toBeDefined();
    expect(screen.getAllByRole('option')).toHaveLength(8);
    for (const name of ['Select all', 'Clear', 'Cancel', 'Done']) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }

    const option = screen.getAllByRole('option')[0];
    fireEvent.click(option);
    expect(option.getAttribute('aria-selected')).toBe('true');
    expect(useLaunchStore.getState().selectedIntegrations).toHaveLength(1);
    expect(
      useLaunchStore.getState().selectedIntegrations[0].integration.id,
    ).toBe('int-4');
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
    expect(useLaunchStore.getState().selectedIntegrations).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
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

    await waitFor(() => expect(decisionOpen).toHaveBeenCalled());
    expect(useLaunchStore.getState().selectedIntegrations).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(useLaunchStore.getState().selectedIntegrations).toHaveLength(0);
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

  it('keeps the draft open when a composer submit control is pressed', () => {
    render(
      <>
        <PicksSocialsComponent />
        <button type="button" data-composer-submit data-testid="composer-submit">
          Schedule post
        </button>
      </>,
    );
    fireEvent.click(screen.getByRole('button', { name: /select channels/i }));
    const option = screen.getAllByRole('option')[0];
    fireEvent.click(option);
    expect(option.getAttribute('aria-selected')).toBe('true');

    fireEvent.mouseDown(screen.getByTestId('composer-submit'));

    // getByRole throws when the picker closed, so deleting the submit
    // exemption in the component makes this case fail.
    const listbox = screen.getByRole('listbox');
    expect(listbox).toBeDefined();
    expect(option.getAttribute('aria-selected')).toBe('true');
    expect(useLaunchStore.getState().selectedIntegrations).toHaveLength(0);
  });

  it('closes on a click elsewhere inside the dialog that hosts it', () => {
    render(
      <div aria-modal="true">
        <button type="button">Elsewhere in host dialog</button>
        <PicksSocialsComponent />
      </div>,
    );
    fireEvent.click(screen.getByRole('button', { name: /select channels/i }));
    expect(screen.queryByRole('listbox')).toBeDefined();
    fireEvent.mouseDown(
      screen.getByRole('button', { name: 'Elsewhere in host dialog' }),
    );
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('stays open when Escape dismisses a dialog on top of it', () => {
    render(
      <>
        <PicksSocialsComponent />
        <div aria-modal="true" data-testid="overlaid-dialog" />
      </>,
    );
    fireEvent.click(screen.getByRole('button', { name: /select channels/i }));
    const option = screen.getAllByRole('option')[0];
    fireEvent.click(option);
    expect(option.getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeDefined();
    expect(option.getAttribute('aria-selected')).toBe('true');
    expect(useLaunchStore.getState().selectedIntegrations).toHaveLength(0);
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

  it('exposes icon-row selection through aria-pressed and toggles on activation', () => {
    const integrations = makeIntegrations(4);
    useLaunchStore.setState({
      integrations,
      selectedIntegrations: [{ integration: integrations[1], settings: {} }],
    });
    render(<PicksSocialsComponent toolTip />);

    expect(
      screen.getByRole('button', { name: 'X · Channel 1' }).getAttribute('aria-pressed')
    ).toBe('false');
    expect(
      screen.getByRole('button', { name: 'X · Channel 2' }).getAttribute('aria-pressed')
    ).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'LinkedIn Page · Channel 3' }));
    expect(
      useLaunchStore.getState().selectedIntegrations.map((s) => s.integration.id),
    ).toEqual(['int-1', 'int-2']);
  });

  it('makes icon-row channels keyboard focusable with a visible focus ring', () => {
    useLaunchStore.setState({ integrations: makeIntegrations(4) });
    render(<PicksSocialsComponent toolTip />);

    const button = screen.getByRole('button', { name: 'X · Channel 2' });
    button.focus();

    expect(document.activeElement).toBe(button);
    expect(button.className).toContain('focus-visible:ring-2');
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

  it('cancels a draft addition without changing the committed selection', () => {
    render(<PicksSocialsComponent />);
    fireEvent.click(screen.getByRole('button', { name: /select channels/i }));
    const option = screen.getAllByRole('option')[0];
    fireEvent.click(option);
    expect(option.getAttribute('aria-selected')).toBe('true');
    expect(useLaunchStore.getState().selectedIntegrations).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(useLaunchStore.getState().selectedIntegrations).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: /select channels/i }));
    expect(screen.getAllByRole('option')[0].getAttribute('aria-selected')).toBe(
      'false',
    );
  });

  it('supports Select all, Clear, and Done without confirming uncommitted removals', () => {
    render(<PicksSocialsComponent />);
    fireEvent.click(screen.getByRole('button', { name: /select channels/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Select all' }));
    expect(
      screen.getAllByRole('option').every(
        (option) => option.getAttribute('aria-selected') === 'true',
      ),
    ).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(decisionOpen).not.toHaveBeenCalled();
    expect(
      screen.getAllByRole('option').every(
        (option) => option.getAttribute('aria-selected') === 'false',
      ),
    ).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Select all' }));
    const done = screen.getByRole('button', { name: 'Done' });
    // The tour engine clicks this marked control when it leaves the channels
    // step, so an open picker is committed instead of left over the editor.
    expect(done.getAttribute('data-tour-commit')).toBe('channels');
    fireEvent.click(done);
    expect(useLaunchStore.getState().selectedIntegrations).toHaveLength(8);
  });

  it('confirms Clear once for all committed channels and applies it on Done', async () => {
    const integrations = makeIntegrations(8);
    useLaunchStore.setState({
      selectedIntegrations: [
        { integration: integrations[0], settings: {} },
        { integration: integrations[4], settings: {} },
      ],
    });
    render(<PicksSocialsComponent />);
    // The mocked translator returns the singular fallback; real plural output is
    // covered by picker-channel-count.spec.ts.
    fireEvent.click(screen.getByRole('button', { name: /2 channel/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(decisionOpen).toHaveBeenCalledTimes(1));
    expect(decisionOpen).toHaveBeenCalledWith({
      title: 'Clear selected channels?',
      description:
        "This post won't go to the 2 selected channels. Your accounts stay connected to Postmill.",
      approveLabel: 'Clear',
      cancelLabel: 'Cancel',
      approveDanger: true,
    });
    expect(useLaunchStore.getState().selectedIntegrations).toHaveLength(2);
    expect(
      screen
        .getAllByRole('option')
        .filter((option) => option.getAttribute('aria-selected') === 'true'),
    ).toHaveLength(2);

    decisionOpen.mockResolvedValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(decisionOpen).toHaveBeenCalledTimes(2));
    expect(
      screen
        .getAllByRole('option')
        .every((option) => option.getAttribute('aria-selected') === 'false'),
    ).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(useLaunchStore.getState().selectedIntegrations).toHaveLength(0);
  });

  it.each([
    {
      locale: 'en',
      expected: ['1 channel', '2 channels', '5 channels', '11 channels'],
    },
    {
      locale: 'ru',
      expected: ['1 канал', '2 канала', '5 каналов', '11 каналов'],
    },
    {
      locale: 'pl',
      expected: ['1 kanał', '2 kanały', '5 kanałów', '11 kanałów'],
    },
    {
      locale: 'ar',
      expected: ['قناة واحدة', 'قناتان', '5 قنوات', '11 قناة'],
    },
  ])(
    'renders the $locale plural forms from the trigger count key',
    async ({ locale, expected }) => {
      const instance = i18next.createInstance();
      await instance.init({
        lng: locale,
        fallbackLng: false,
        defaultNS: 'translation',
        resources: { [locale]: { translation: readCatalog(locale) } },
      });
      realTranslator.t = (key, params) => instance.t(key, params);

      const counts = [1, 2, 5, 11];
      const integrations = makeIntegrations(11);
      useLaunchStore.setState({ integrations });
      counts.forEach((count, index) => {
        useLaunchStore.setState({
          selectedIntegrations: integrations
            .slice(0, count)
            .map((integration) => ({ integration, settings: {} })),
        });
        const { unmount } = render(<PicksSocialsComponent />);
        expect(screen.getByText(expected[index])).toBeDefined();
        unmount();
      });
    },
  );

  it('gives the dropdown trigger a visible keyboard focus ring', () => {
    render(<PicksSocialsComponent />);
    const trigger = screen.getByRole('button', { name: /select channels/i });

    trigger.focus();

    expect(document.activeElement).toBe(trigger);
    expect(trigger.className).toContain('focus-visible:outline-hidden');
    expect(trigger.className).toContain('focus-visible:ring-2');
    expect(trigger.className).toContain(
      'focus-visible:ring-designerAccent/60',
    );
  });

  it('gives every dropdown option a visible keyboard focus ring', () => {
    render(<PicksSocialsComponent />);
    fireEvent.click(screen.getByRole('button', { name: /select channels/i }));

    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(8);
    for (const option of options) {
      option.focus();
      expect(document.activeElement).toBe(option);
      expect(option.className).toContain('focus-visible:outline-hidden');
      expect(option.className).toContain('focus-visible:ring-2');
      expect(option.className).toContain(
        'focus-visible:ring-designerAccent/60',
      );
    }
  });
});
