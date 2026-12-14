import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { SETTINGS_DEFAULT_PATH } from '@postmill-ai/frontend/components/settings/settings-paths';

const mockReplace = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mockReplace }),
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback: string) => fallback,
}));

import { SettingsGate } from './settings-gate';

describe('SettingsGate', () => {
  beforeEach(() => {
    mockReplace.mockReset();
  });

  it('renders children when access is allowed', () => {
    render(
      <SettingsGate allow>
        <div>Gated content</div>
      </SettingsGate>
    );
    expect(screen.getByText('Gated content')).toBeTruthy();
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('renders nothing while access is still resolving', () => {
    const { container } = render(
      <SettingsGate allow={undefined}>
        <div>Gated content</div>
      </SettingsGate>
    );
    expect(container.textContent).toBe('');
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('keeps the existing redirect for a resolved denial', () => {
    render(
      <SettingsGate allow={false}>
        <div>Gated content</div>
      </SettingsGate>
    );
    expect(screen.queryByText('Gated content')).toBeNull();
    expect(mockReplace).toHaveBeenCalledWith(SETTINGS_DEFAULT_PATH);
  });

  it('shows a clear retry state instead of a blank area after a permission-fetch failure', () => {
    const onRetry = vi.fn();
    render(
      <SettingsGate allow={undefined} error onRetry={onRetry}>
        <div>Gated content</div>
      </SettingsGate>
    );

    expect(screen.getByText("We couldn't verify your access")).toBeTruthy();
    expect(
      screen.getByText(
        'Your permissions could not be loaded. Check your connection and try again.'
      )
    ).toBeTruthy();
    expect(screen.queryByText('Gated content')).toBeNull();
    expect(mockReplace).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('does not replace resolved content with the error state', () => {
    render(
      <SettingsGate allow error onRetry={vi.fn()}>
        <div>Gated content</div>
      </SettingsGate>
    );
    expect(screen.getByText('Gated content')).toBeTruthy();
    expect(screen.queryByText("We couldn't verify your access")).toBeNull();
  });

  it('shows the failure without an action when no retry handler is supplied', () => {
    render(
      <SettingsGate allow={undefined} error>
        <div>Gated content</div>
      </SettingsGate>
    );
    expect(screen.getByText("We couldn't verify your access")).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });
});
