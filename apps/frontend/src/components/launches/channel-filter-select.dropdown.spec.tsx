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

const FOCUS_RING_CLASSES = [
  'focus-visible:outline-hidden',
  'focus-visible:ring-2',
  'focus-visible:ring-designerAccent/60',
];

describe('ChannelFilterSelect dropdown mode', () => {
  afterEach(() => {
    cleanup();
  });

  it('gives the dropdown trigger a visible keyboard focus ring', () => {
    renderSelect(6);

    const trigger = screen.getByRole('button', { name: /all channels/i });
    trigger.focus();

    expect(document.activeElement).toBe(trigger);
    for (const className of FOCUS_RING_CLASSES) {
      expect(trigger.className).toContain(className);
    }
  });

  it('gives every dropdown option a visible keyboard focus ring', () => {
    renderSelect(6);
    fireEvent.click(screen.getByRole('button', { name: /all channels/i }));

    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(6);
    for (const option of options) {
      option.focus();
      expect(document.activeElement).toBe(option);
      for (const className of FOCUS_RING_CLASSES) {
        expect(option.className).toContain(className);
      }
    }
  });
});
