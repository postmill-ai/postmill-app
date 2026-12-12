import { render, screen, fireEvent } from '@testing-library/react';
import React from 'react';
import ProviderListShell, { ProviderConfigItem } from './provider-list-shell';

const mockT = vi.fn(
  (_key: string, fallback?: string, vars?: Record<string, string>) =>
    (fallback ?? _key).replace(/\{\{(\w+)\}\}/g, (m, k) => vars?.[k] ?? m),
);

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => mockT,
}));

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

function renderShell(
  overrides: Partial<React.ComponentProps<typeof ProviderListShell>> = {},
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
  it('renders the clickable row as a native button with an accessible name', () => {
    const onRowClick = vi.fn();
    renderShell({ onRowClick });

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
    renderShell({ onRowClick });

    fireEvent.click(screen.getByText('OpenAI'));

    expect(onRowClick).toHaveBeenCalledTimes(1);
  });

  it('does not add a row action when the row is not clickable', () => {
    renderShell();

    expect(screen.queryByRole('button', { name: 'Configure OpenAI' })).toBeNull();
  });

  it('omits the row action for rows opted out via isRowClickable', () => {
    const onRowClick = vi.fn();
    renderShell({ onRowClick, isRowClickable: () => false });

    expect(screen.queryByRole('button', { name: 'Configure OpenAI' })).toBeNull();

    fireEvent.click(screen.getByText('OpenAI'));
    expect(onRowClick).not.toHaveBeenCalled();
  });

  it('keeps the provider-name button opening information instead of the row', () => {
    const onRowClick = vi.fn();
    const onProviderNameClick = vi.fn();
    renderShell({ onRowClick, onProviderNameClick });

    fireEvent.click(screen.getByRole('button', { name: 'OpenAI' }));

    expect(onProviderNameClick).toHaveBeenCalledTimes(1);
    expect(onRowClick).not.toHaveBeenCalled();
  });

  it('keeps the row action buttons independent of the row activation', () => {
    const onRowClick = vi.fn();
    const onConfigure = vi.fn();
    renderShell({ onRowClick, onConfigure });

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));

    expect(onConfigure).toHaveBeenCalledTimes(1);
    expect(onRowClick).not.toHaveBeenCalled();
  });

  it('does not open the row when the On/Off toggle is used', () => {
    const onRowClick = vi.fn();
    const onToggle = vi.fn();
    renderShell({ onRowClick, onToggle });

    fireEvent.click(screen.getByText('On'));

    expect(onRowClick).not.toHaveBeenCalled();
  });

  it('offers the row action for providers that are not configured yet', () => {
    const onRowClick = vi.fn();
    renderShell({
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
