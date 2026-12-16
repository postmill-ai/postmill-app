import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { ChannelFilterSelect } from './channel-filter-select';
import { Integrations } from './calendar.context';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback || key,
}));

vi.mock('@postmill-ai/react/helpers/safe.image', () => ({
  default: ({ src, alt, className, width, height }: any) => (
    // eslint-disable-next-line @next/next/no-img-element -- test mock
    <img src={src} alt={alt} className={className} width={width} height={height} />
  ),
}));

vi.mock('@postmill-ai/react/helpers/image.with.fallback', () => ({
  default: ({ src, alt, className, style, width, height }: any) => (
    // eslint-disable-next-line @next/next/no-img-element -- test mock
    <img src={src} alt={alt} className={className} style={style} width={width} height={height} />
  ),
}));

const makeIntegrations = (count: number): Integrations[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `int-${i}`,
    name: `Channel ${i + 1}`,
    providerName: i < 2 ? 'X' : i < 4 ? 'LinkedIn' : 'Facebook',
    identifier: i < 2 ? 'twitter' : i < 4 ? 'linkedin' : 'facebook',
    picture: '/pic.png',
    inBetweenSteps: false,
    disabled: false,
    editor: 'normal',
    display: 'Channel',
    type: 'social',
  })) as Integrations[];

const renderSelect = (
  count: number,
  selectedIds: string[] = [],
  onToggle = vi.fn()
) => {
  render(
    <ChannelFilterSelect
      integrations={makeIntegrations(count)}
      selectedIds={selectedIds}
      onToggle={onToggle}
    />
  );
  return onToggle;
};

describe('ChannelFilterSelect icon-row mode', () => {
  afterEach(() => {
    cleanup();
  });

  it('renders every channel as a native button with its platform-first label as the accessible name and tooltip', () => {
    renderSelect(4);

    const buttons = screen.getAllByRole('button');
    expect(buttons).toHaveLength(4);
    for (const button of buttons) {
      expect(button.tagName).toBe('BUTTON');
      expect(button.getAttribute('type')).toBe('button');
    }
    const first = screen.getByRole('button', { name: 'X · Channel 1' });
    expect(first.getAttribute('data-tooltip-content')).toBe('X · Channel 1');
    const last = screen.getByRole('button', { name: 'LinkedIn · Channel 4' });
    expect(last).toBeTruthy();
    expect(last.getAttribute('data-tooltip-content')).toBe('LinkedIn · Channel 4');
  });

  it('exposes the selected state through aria-pressed', () => {
    renderSelect(4, ['int-1', 'int-2']);

    expect(
      screen.getByRole('button', { name: 'X · Channel 1' }).getAttribute('aria-pressed')
    ).toBe('false');
    expect(
      screen.getByRole('button', { name: 'X · Channel 2' }).getAttribute('aria-pressed')
    ).toBe('true');
    expect(
      screen.getByRole('button', { name: 'LinkedIn · Channel 3' }).getAttribute('aria-pressed')
    ).toBe('true');
  });

  it('is keyboard focusable and shows a visible focus ring', () => {
    renderSelect(4);

    const button = screen.getByRole('button', { name: 'X · Channel 2' });
    button.focus();

    expect(document.activeElement).toBe(button);
    expect(button.className).toContain('focus-visible:ring-2');
  });

  it('toggles a channel when activated', () => {
    const onToggle = renderSelect(4);

    fireEvent.click(screen.getByRole('button', { name: 'LinkedIn · Channel 3' }));

    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onToggle).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'int-2', name: 'Channel 3' })
    );
  });
});
