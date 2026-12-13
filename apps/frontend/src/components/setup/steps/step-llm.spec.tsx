import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import React from 'react';

const state = vi.hoisted(() => ({ rows: [] as any[] }));
const mockSetPrimary = vi.hoisted(() => vi.fn());
const mockMutate = vi.hoisted(() => vi.fn());
const mockPanelProps = vi.hoisted(() => ({ current: null as any }));
const mockT = vi.hoisted(() =>
  vi.fn((key: string, fallback?: string) => fallback ?? key),
);

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => mockT,
}));

vi.mock('@postmill-ai/frontend/components/settings/shared/kit/use-provider-surface', () => ({
  useProviderSurface: () => ({
    data: { rows: state.rows },
    setPrimary: mockSetPrimary,
    mutate: mockMutate,
  }),
}));

vi.mock('@postmill-ai/frontend/components/settings/shared/kit/provider-settings-panel', () => ({
  ProviderSettingsPanel: (props: any) => {
    mockPanelProps.current = props;
    return <div data-testid="provider-panel">{props.children}</div>;
  },
}));

import { StepLlm } from './step-llm';

describe('StepLlm', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.rows = [];
    mockPanelProps.current = null;
    mockSetPrimary.mockResolvedValue(true);
  });

  it('shows plain setup help and opts only this panel into the Google recommendation', () => {
    render(<StepLlm />);

    expect(screen.getByRole('heading', { name: 'Turn on AI' })).toBeDefined();
    expect(screen.getByRole('link', { name: 'How do I get a key? (2 min)' }).getAttribute('href')).toBe(
      '#setup-ai-key-guide',
    );
    expect(screen.getByRole('note').textContent).toContain(
      "ChatGPT Plus or Claude Pro chat subscription doesn't include an API key",
    );
    expect(mockPanelProps.current.presentation).toBe('setup');
    expect(mockPanelProps.current.recommendedProviderId).toBe('google');
  });

  it('activates a configured enabled provider once and refreshes the live gate source', async () => {
    state.rows = [
      {
        identifier: 'google',
        version: 'v1',
        isConfigured: true,
        isPrimary: false,
        enabled: true,
      },
    ];
    const onProviderChange = vi.fn();
    const onActiveChange = vi.fn();

    const view = render(
      <StepLlm onProviderChange={onProviderChange} onActiveChange={onActiveChange} />,
    );

    await waitFor(() => expect(mockSetPrimary).toHaveBeenCalledWith('google', 'v1'));
    await waitFor(() => expect(mockMutate).toHaveBeenCalled());
    expect(onProviderChange).toHaveBeenCalledTimes(1);
    expect(onActiveChange).toHaveBeenLastCalledWith(false);

    view.rerender(
      <StepLlm onProviderChange={onProviderChange} onActiveChange={onActiveChange} />,
    );
    expect(mockSetPrimary).toHaveBeenCalledTimes(1);
  });

  it('reports an active provider immediately without activating it again', async () => {
    state.rows = [
      {
        identifier: 'google',
        version: 'v1',
        isConfigured: true,
        isPrimary: true,
        enabled: true,
      },
    ];
    const onActiveChange = vi.fn();

    render(<StepLlm onActiveChange={onActiveChange} />);

    await waitFor(() => expect(onActiveChange).toHaveBeenLastCalledWith(true));
    expect(mockSetPrimary).not.toHaveBeenCalled();
  });
});
