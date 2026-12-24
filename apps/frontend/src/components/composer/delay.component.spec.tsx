import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import dayjs from 'dayjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Component as ModalComponent } from '../layout/new-modal';
import { DelayComponent } from './delay.component';
import { getUnsupportedScheduledCommentPlatforms } from './scheduled-comments';
import { useLaunchStore } from './store';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT:
    () =>
    (
      _key: string,
      fallback: string,
      params?: Record<string, string | number>,
    ) =>
      Object.entries(params || {}).reduce(
        (text, [key, value]) => text.replaceAll(`{{${key}}}`, String(value)),
        fallback,
      ),
}));

vi.mock(
  '@postmill-ai/frontend/components/launches/helpers/isuscitizen.utils',
  () => ({
    isUSCitizen: () => true,
  }),
);

vi.mock('@postmill-ai/frontend/components/layout/set.timezone', async () => {
  const { default: dayjs } = await import('dayjs');
  return { newDayjs: (value?: string) => dayjs(value) };
});

const values = (delays: number[]) =>
  delays.map((delay, index) => ({
    id: `post-${index}`,
    key: `post-${index}`,
    content: index === 0 ? 'Post' : `Comment ${index}`,
    delay,
    media: [],
  }));

const openDelay = (label = 'Delay comment') => {
  fireEvent.click(screen.getByRole('button', { name: label }));
};

describe('DelayComponent', () => {
  beforeEach(() => {
    useLaunchStore.getState().reset();
    useLaunchStore.setState({
      date: dayjs('2026-12-08T10:00:00'),
      global: values([0, 5]),
    });
  });

  afterEach(() => {
    cleanup();
    useLaunchStore.getState().reset();
  });

  it('tints the trigger only while a delay is active', () => {
    const { rerender } = render(
      <DelayComponent currentIndex={1} currentDelay={5} />,
    );
    const activeTrigger = screen.getByRole('button', {
      name: 'Comment delayed by 5 min',
    });
    expect(activeTrigger.className).toContain('bg-btnPrimary/15');
    expect(activeTrigger.className).not.toContain('bg-transparent');

    rerender(<DelayComponent currentIndex={1} currentDelay={0} />);
    const inactiveTrigger = screen.getByRole('button', {
      name: 'Delay comment',
    });
    expect(inactiveTrigger.className).toContain('bg-transparent');
    expect(inactiveTrigger.className).not.toContain('bg-btnPrimary/15');
  });

  it('shows the active preset, row chip, and estimated posting time', () => {
    render(<DelayComponent currentIndex={1} currentDelay={5} />);

    expect(screen.getByText('5 min after')).toBeDefined();
    openDelay('Comment delayed by 5 min');

    expect(
      screen
        .getByRole('button', { name: 'Right after' })
        .getAttribute('aria-pressed'),
    ).toBe('false');
    expect(
      screen
        .getByRole('button', { name: '5 min' })
        .getAttribute('aria-pressed'),
    ).toBe('true');
    expect(screen.queryByRole('button', { name: '1 min' })).toBeNull();
    expect(screen.queryByRole('button', { name: '10 min' })).toBeNull();
    expect(
      screen.getByText('Posts at about 10:05 AM, 5 min after the post'),
    ).toBeDefined();
  });

  it('includes earlier comment delays in the estimate but not the row chip', () => {
    useLaunchStore.setState({ global: values([0, 5, 15]) });
    render(<DelayComponent currentIndex={2} currentDelay={15} />);

    expect(screen.getByText('15 min after')).toBeDefined();
    openDelay('Comment delayed by 15 min');
    expect(
      screen.getByText('Posts at about 10:20 AM, 20 min after the post'),
    ).toBeDefined();
  });

  it('uses Right after to clear a delay without removing the comment', () => {
    const { rerender } = render(
      <DelayComponent currentIndex={1} currentDelay={5} />,
    );
    openDelay('Comment delayed by 5 min');
    fireEvent.click(screen.getByRole('button', { name: 'Right after' }));

    expect(useLaunchStore.getState().global[1]).toMatchObject({
      id: 'post-1',
      content: 'Comment 1',
      delay: 0,
    });
    rerender(<DelayComponent currentIndex={1} currentDelay={0} />);
    expect(screen.queryByRole('button', { name: '5 min' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Delay comment' })).toBeDefined();
  });

  it('sets a custom delay in hours as stored minutes', () => {
    const { rerender } = render(
      <DelayComponent currentIndex={1} currentDelay={0} />,
    );
    openDelay();
    fireEvent.click(screen.getByRole('button', { name: 'Custom…' }));
    fireEvent.change(screen.getByLabelText('Custom delay'), {
      target: { value: '2' },
    });
    fireEvent.change(screen.getByLabelText('Delay unit'), {
      target: { value: 'hours' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Set delay' }));

    expect(useLaunchStore.getState().global[1].delay).toBe(120);
    rerender(<DelayComponent currentIndex={1} currentDelay={120} />);
    expect(screen.getByText('2 hr after')).toBeDefined();
  });

  it('blocks values over 24 hours and states the limit without saving', () => {
    render(<DelayComponent currentIndex={1} currentDelay={0} />);
    openDelay();
    fireEvent.click(screen.getByRole('button', { name: 'Custom…' }));
    fireEvent.change(screen.getByLabelText('Custom delay'), {
      target: { value: '2000' },
    });

    expect(
      screen.getByText('Maximum delay is 24 hours (1440 minutes).'),
    ).toBeDefined();
    const save = screen.getByRole('button', {
      name: 'Set delay',
    }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(save);

    expect(useLaunchStore.getState().global[1].delay).toBe(5);
    expect(screen.getByRole('button', { name: 'Custom…' })).toBeDefined();
  });

  it('updates per-channel delays when editing a specific channel', () => {
    const integration = { id: 'facebook-1', identifier: 'facebook' } as any;
    useLaunchStore.setState({
      current: integration.id,
      internal: [{ integration, integrationValue: values([0, 0]) }],
    });
    render(<DelayComponent currentIndex={1} currentDelay={0} />);
    openDelay();
    fireEvent.click(screen.getByRole('button', { name: '15 min' }));

    expect(
      useLaunchStore.getState().internal[0].integrationValue[1].delay,
    ).toBe(15);
    expect(useLaunchStore.getState().global[1].delay).toBe(5);
  });

  it('closes only the delay popover on the first Escape and the modal on the second', () => {
    const closeModal = vi.fn();
    render(
      <ModalComponent
        closeModal={closeModal}
        zIndex={200}
        isLast={true}
        modal={{
          id: 'composer',
          title: 'Composer',
          children: <DelayComponent currentIndex={1} currentDelay={0} />,
        }}
      />,
    );

    openDelay();
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Delay comment' }), {
      key: 'Escape',
      code: 'Escape',
    });

    expect(screen.queryByRole('dialog', { name: 'Delay comment' })).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Composer' })).toBeTruthy();
    expect(closeModal).not.toHaveBeenCalled();

    fireEvent.keyDown(screen.getByRole('button', { name: 'Delay comment' }), {
      key: 'Escape',
      code: 'Escape',
    });
    expect(closeModal).toHaveBeenCalledTimes(1);
    expect(closeModal).toHaveBeenCalledWith('composer');
  });
});

describe('getUnsupportedScheduledCommentPlatforms', () => {
  it('names selected platforms without scheduled comments, not supporting channels or duplicates', () => {
    expect(
      getUnsupportedScheduledCommentPlatforms([
        { identifier: 'tiktok' },
        { identifier: 'facebook' },
        { identifier: 'tiktok' },
        { identifier: 'youtube' },
      ]),
    ).toEqual(['TikTok', 'YouTube']);
  });
});
