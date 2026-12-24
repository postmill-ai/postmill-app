import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLaunchStore } from '@postmill-ai/frontend/components/composer/store';
import { Component as ModalComponent } from '../layout/new-modal';
import { InformationComponent } from './information.component';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

vi.mock('@postmill-ai/react/helpers/safe.image', () => ({
  default: (): null => null,
}));

const channel = (
  id: string,
  identifier: string,
  providerName: string | undefined,
  name: string,
  limit: number,
  stripLinks = false
) => ({
  id,
  identifier,
  providerName,
  name,
  limit,
  stripLinks,
  additionalSettings: '[]',
  editor: 'normal',
});

const facebook = channel(
  'facebook-1',
  'facebook',
  'Facebook',
  'Company page',
  63206
);
const instagram = channel(
  'instagram-1',
  'instagram',
  'Instagram',
  'Business account',
  2200
);
const x = channel('x-1', 'x', 'X', 'Postmill account', 280, true);

const renderCounter = ({
  channels = [facebook],
  current = 'global',
  totalChars = 0,
  totalAllowedChars = channels[0]?.limit || 0,
  isPicture = false,
  text,
  chars = Object.fromEntries(channels.map((item) => [item.id, item.limit])),
}: {
  channels?: ReturnType<typeof channel>[];
  current?: string;
  totalChars?: number;
  totalAllowedChars?: number;
  isPicture?: boolean;
  text?: string;
  chars?: Record<string, number>;
} = {}) => {
  const store = useLaunchStore.getState();
  store.setAllIntegrations(channels as any);
  channels.forEach((item) =>
    store.addOrRemoveSelectedIntegration(item as any, {})
  );
  store.setCurrent(current);

  return render(
    <InformationComponent
      chars={chars}
      totalChars={totalChars}
      totalAllowedChars={totalAllowedChars}
      isPicture={isPicture}
      text={text}
    />
  );
};

const counterState = () => screen.getByTestId('character-information');

describe('InformationComponent character counters', () => {
  beforeEach(() => {
    useLaunchStore.getState().reset();
  });

  afterEach(() => {
    cleanup();
    useLaunchStore.getState().reset();
  });

  it('keeps an empty single-channel counter neutral and retains its explanation', () => {
    renderCounter({ current: facebook.id });

    const counter = screen.getByText('Facebook: 0 / 63,206');
    expect(counter.getAttribute('data-over-limit')).toBe('false');
    expect(counterState().className).not.toContain('bg-[#FF3F3F]');
    expect(
      screen.getByText(
        'Your post should have at least one character or one image.'
      )
    ).toBeTruthy();
  });

  it('opens single-channel details with the disclosure button and closes with Escape', () => {
    renderCounter({ current: facebook.id });

    const trigger = screen.getByRole('button', { name: 'Details' });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(trigger);

    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('character-details').className).toContain('flex');
    expect(
      screen.getByText(
        'Your post should have at least one character or one image.'
      )
    ).toBeTruthy();

    fireEvent.keyDown(document, { key: 'Escape' });

    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
  });

  it('closes only the details popover on the first Escape and the modal on the second', () => {
    useLaunchStore.setState({
      current: facebook.id,
      integrations: [facebook] as any,
      selectedIntegrations: [{ integration: facebook } as any],
    });
    const closeModal = vi.fn();
    render(
      <ModalComponent
        closeModal={closeModal}
        zIndex={200}
        isLast={true}
        modal={{
          id: 'composer',
          title: 'Composer',
          children: (
            <InformationComponent
              chars={{ [facebook.id]: facebook.limit }}
              totalChars={0}
              totalAllowedChars={facebook.limit}
              isPicture={false}
            />
          ),
        }}
      />
    );

    const trigger = screen.getByRole('button', { name: 'Details' });
    fireEvent.click(trigger);
    fireEvent.keyDown(trigger, { key: 'Escape', code: 'Escape' });

    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
    expect(screen.getByRole('dialog', { name: 'Composer' })).toBeTruthy();
    expect(closeModal).not.toHaveBeenCalled();

    fireEvent.keyDown(trigger, { key: 'Escape', code: 'Escape' });
    expect(closeModal).toHaveBeenCalledTimes(1);
    expect(closeModal).toHaveBeenCalledWith('composer');
  });

  it('keeps global empty counters neutral and labels every selected platform', () => {
    renderCounter({ channels: [facebook, instagram] });

    expect(screen.getByText('Facebook 0 / 63,206')).toBeTruthy();
    expect(screen.getByText('Instagram 0 / 2,200')).toBeTruthy();
    expect(counterState().className).not.toContain('bg-[#FF3F3F]');
    expect(
      screen.getByText(
        'Your post should have at least one character or one image.'
      )
    ).toBeTruthy();
  });

  it('shows a labelled under-limit counter with formatted numbers', () => {
    renderCounter({
      channels: [x],
      current: x.id,
      totalChars: 48,
      totalAllowedChars: 280,
    });

    expect(screen.getByText('X: 48 / 280')).toBeTruthy();
    expect(counterState().className).not.toContain('bg-[#FF3F3F]');
  });

  it('turns an over-limit single-channel counter red', () => {
    renderCounter({
      channels: [x],
      current: x.id,
      totalChars: 281,
      totalAllowedChars: 280,
    });

    const counter = screen.getByText('X: 281 / 280');
    expect(counter.getAttribute('data-over-limit')).toBe('true');
    expect(counterState().className).toContain('bg-[#FF3F3F]');
  });

  it('marks only the over-limit channel in global mode', () => {
    renderCounter({ channels: [facebook, instagram], totalChars: 2201 });

    const facebookCounter = screen.getByText('Facebook 2,201 / 63,206');
    const instagramCounter = screen.getByText('Instagram 2,201 / 2,200');
    expect(facebookCounter.getAttribute('data-over-limit')).toBe('false');
    expect(facebookCounter.className).not.toContain('text-dangerText');
    expect(instagramCounter.getAttribute('data-over-limit')).toBe('true');
    expect(instagramCounter.className).toContain('text-dangerText');
    expect(counterState().className).not.toContain('bg-[#FF3F3F]');
  });

  it('uses shared platform names for Instagram variants, not account names or identifiers', () => {
    const standalone = channel(
      'instagram-2',
      'instagram-standalone',
      ' Instagram ',
      'Standalone account',
      2200
    );
    renderCounter({ channels: [instagram, standalone] });

    const counters = screen.getAllByText('Instagram 0 / 2,200');
    expect(counters).toHaveLength(2);
    counters.forEach((counter) => {
      expect(counter.textContent).not.toContain('account');
      expect(counter.textContent).not.toContain('instagram-standalone');
    });
  });

  it('uses a display label instead of a raw identifier for legacy channels', () => {
    const legacyX = { ...x, providerName: undefined as undefined };
    renderCounter({
      channels: [legacyX],
      current: legacyX.id,
      totalChars: 48,
      totalAllowedChars: 280,
    });

    expect(screen.getByText('X: 48 / 280')).toBeTruthy();
    expect(screen.queryByText('x: 48 / 280')).toBeNull();
  });

  it('compacts eight channels to the tightest counters and opens the complete list', () => {
    const channels = [5000, 4000, 3000, 2000, 1000, 500, 250, 100].map(
      (limit, index) =>
        channel(
          `channel-${index + 1}`,
          `channel-${index + 1}`,
          `Platform ${index + 1}`,
          `Account ${index + 1}`,
          limit
        )
    );
    renderCounter({ channels, totalChars: 300 });

    const inlineCounters = screen.getAllByTestId('character-counter');
    expect(inlineCounters).toHaveLength(2);
    expect(inlineCounters[0].textContent).toBe('Platform 8 300 / 100');
    expect(inlineCounters[1].textContent).toBe('Platform 7 300 / 250');
    expect(inlineCounters.every((item) => item.dataset.overLimit === 'true')).toBe(
      true
    );

    const trigger = screen.getByRole('button', { name: 'More channels' });
    expect(trigger.textContent).toBe('+6');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(trigger);

    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('character-details').className).toContain('flex');
    channels.forEach((item) => {
      expect(
        screen.getByText(`${item.providerName} (${item.name}):`)
      ).toBeTruthy();
    });

    fireEvent.keyDown(document, { key: 'Escape' });

    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
  });

  it('keeps the link-stripping warning red', () => {
    renderCounter({
      channels: [x],
      current: x.id,
      totalChars: 19,
      totalAllowedChars: 280,
      text: 'https://example.com',
    });

    expect(counterState().className).toContain('bg-[#FF3F3F]');
    expect(screen.getByText(/Links will be removed from/)).toBeTruthy();
  });

  it('does not show the empty-content explanation when media is attached', () => {
    renderCounter({ current: facebook.id, isPicture: true });

    expect(
      screen.queryByText(
        'Your post should have at least one character or one image.'
      )
    ).toBeNull();
  });
});

describe('InformationComponent validity tooltip', () => {
  beforeEach(() => {
    useLaunchStore.getState().reset();
  });

  afterEach(() => {
    cleanup();
    useLaunchStore.getState().reset();
  });

  it('reports when the post is ready', () => {
    renderCounter({
      channels: [x],
      current: x.id,
      totalChars: 20,
      totalAllowedChars: 280,
    });

    const status = screen.getByRole('img', { name: 'Ready to post' });
    expect(status.getAttribute('data-tooltip-id')).toBe('tooltip');
    expect(status.getAttribute('data-tooltip-content')).toBe('Ready to post');
  });

  it('reports empty content as the blocking reason', () => {
    renderCounter({ current: facebook.id });

    expect(
      screen.getByRole('img', {
        name: 'Your post should have at least one character or one image.',
      })
    ).toBeTruthy();
  });

  it('names channels over their character limit', () => {
    renderCounter({ channels: [x], totalChars: 281 });

    expect(
      screen.getByRole('img', {
        name: 'post is too long, please fix it: Postmill account',
      })
    ).toBeTruthy();
  });

  it('reports link stripping with the affected account', () => {
    renderCounter({
      channels: [x],
      current: x.id,
      totalChars: 19,
      totalAllowedChars: 280,
      text: 'https://example.com',
    });

    expect(
      screen.getByRole('img', {
        name: 'Links will be removed from: Postmill account',
      })
    ).toBeTruthy();
  });
});
