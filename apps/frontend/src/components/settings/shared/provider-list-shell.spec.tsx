import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import React, { type ComponentProps } from 'react';

const { mockI18next } = vi.hoisted(() => ({
  mockI18next: { resolvedLanguage: 'en' as string | undefined },
}));

vi.mock('@postmill-ai/react/translation/i18next', () => ({ default: mockI18next }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string, vars?: Record<string, unknown>) =>
    vars
      ? fallback.replace(/\{\{(\w+)\}\}/g, (_match, name) => String(vars[name] ?? ''))
      : fallback,
}));

// Pin the runtime west of UTC: date-only catalog values arrive as UTC midnight
// and used to render as the previous day in US timezones.
process.env.TZ = 'America/New_York';

import ProviderListShell, {
  type ProviderConfigItem,
} from './provider-list-shell';

const renderShell = (provider: Partial<ProviderConfigItem> = {}) =>
  render(
    <ProviderListShell
      providers={[
        {
          id: 's3',
          identifier: 's3',
          name: 'AWS S3',
          enabled: true,
          version: 'v1',
          versionStatus: 'deprecated',
          sunsetAt: '2027-01-01T00:00:00.000Z',
          ...provider,
        },
      ]}
      onConfigure={() => undefined}
      onRemove={() => undefined}
      title="Storage"
      ProviderIconComponent={() => <span aria-hidden="true" />}
    />,
  );

describe('ProviderListShell deprecation banner', () => {
  beforeEach(() => {
    mockI18next.resolvedLanguage = 'en';
  });

  it.each(['2027-01-01', '2027-01-01T00:00:00.000Z'])(
    'renders %s as its calendar date west of UTC',
    (sunsetAt) => {
      renderShell({ sunsetAt });

      expect(
        screen.getByText(/will be retired on January 1, 2027/),
      ).toBeDefined();
    },
  );

  it("formats the sunset date in the app's language", () => {
    mockI18next.resolvedLanguage = 'fr';

    renderShell();

    expect(screen.getByText(/1 janvier 2027/)).toBeDefined();
  });
});

const ProviderIcon: React.FC<{
  identifier: string;
  name: string;
  size?: number;
}> = ({ name }) => <span data-testid={`icon-${name}`} />;

const configuredProvider: ProviderConfigItem = {
  id: 'openai',
  identifier: 'openai',
  name: 'OpenAI',
  enabled: true,
  isActive: true,
  isConfigured: true,
};

function renderKeyboardShell(
  overrides: Partial<ComponentProps<typeof ProviderListShell>> = {},
) {
  const props = {
    providers: [configuredProvider],
    onConfigure: vi.fn(),
    onRemove: vi.fn(),
    title: 'AI Providers',
    ProviderIconComponent: ProviderIcon,
    ...overrides,
  };
  const utils = render(<ProviderListShell {...props} />);
  return { ...utils, props };
}

describe('ProviderListShell row keyboard access', () => {
  beforeEach(() => {
    mockI18next.resolvedLanguage = 'en';
  });

  it('renders the clickable row as a native button with an accessible name', () => {
    const onRowClick = vi.fn();
    renderKeyboardShell({ onRowClick });

    const rowAction = screen.getByRole('button', {
      name: 'Configure OpenAI',
    }) as HTMLButtonElement;

    // Native button semantics are what make Enter/Space open the row; it is a
    // keyboard tab stop, unlike the pointer-only row container.
    expect(rowAction.tagName).toBe('BUTTON');
    expect(rowAction.type).toBe('button');
    expect(rowAction.tabIndex).toBe(0);

    fireEvent.click(rowAction);
    expect(onRowClick).toHaveBeenCalledTimes(1);
    expect(onRowClick).toHaveBeenCalledWith(
      expect.objectContaining({ identifier: 'openai' }),
    );
  });

  it('still opens the row from a click on inert row content', () => {
    const onRowClick = vi.fn();
    renderKeyboardShell({ onRowClick });

    fireEvent.click(screen.getByText('OpenAI'));

    expect(onRowClick).toHaveBeenCalledTimes(1);
  });

  it('does not add a row action when the row is not clickable', () => {
    renderKeyboardShell();

    expect(screen.queryByRole('button', { name: 'Configure OpenAI' })).toBeNull();
  });

  it('omits the row action for rows opted out via isRowClickable', () => {
    const onRowClick = vi.fn();
    renderKeyboardShell({ onRowClick, isRowClickable: () => false });

    expect(screen.queryByRole('button', { name: 'Configure OpenAI' })).toBeNull();

    fireEvent.click(screen.getByText('OpenAI'));
    expect(onRowClick).not.toHaveBeenCalled();
  });

  it('keeps the provider-name button opening information instead of the row', () => {
    const onRowClick = vi.fn();
    const onProviderNameClick = vi.fn();
    renderKeyboardShell({ onRowClick, onProviderNameClick });

    fireEvent.click(screen.getByRole('button', { name: 'OpenAI' }));

    expect(onProviderNameClick).toHaveBeenCalledTimes(1);
    expect(onRowClick).not.toHaveBeenCalled();
  });

  it('keeps the row action buttons independent of the row activation', () => {
    const onRowClick = vi.fn();
    const onConfigure = vi.fn();
    renderKeyboardShell({ onRowClick, onConfigure });

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));

    expect(onConfigure).toHaveBeenCalledTimes(1);
    expect(onRowClick).not.toHaveBeenCalled();
  });

  it('does not open the row when the On/Off toggle is used', () => {
    const onRowClick = vi.fn();
    const onToggle = vi.fn();
    renderKeyboardShell({ onRowClick, onToggle });

    fireEvent.click(screen.getByText('On'));

    expect(onRowClick).not.toHaveBeenCalled();
  });

  it('offers the row action for providers that are not configured yet', () => {
    const onRowClick = vi.fn();
    renderKeyboardShell({
      providers: [
        { ...configuredProvider, isConfigured: false, isActive: false, enabled: false },
      ],
      onRowClick,
    });

    const rowAction = screen.getByRole('button', {
      name: 'Configure OpenAI',
    });
    fireEvent.click(rowAction);

    expect(onRowClick).toHaveBeenCalledTimes(1);
  });
});
