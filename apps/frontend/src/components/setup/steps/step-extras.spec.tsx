import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import React from 'react';

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/layout/use-permissions', () => ({
  usePermissions: () => ({ hasPermission: () => true }),
}));
vi.mock('@postmill-ai/frontend/components/settings/media-providers/media-providers.tab', () => ({
  MediaProvidersTab: () => <div data-testid="media-providers" />,
}));
vi.mock('@postmill-ai/frontend/components/settings/content-packs/content-packs.tab', () => ({
  ContentPacksTab: () => <div data-testid="content-packs" />,
}));
vi.mock('@postmill-ai/frontend/components/settings/storage/storage.tab', () => ({
  StorageTab: () => <div data-testid="storage" />,
}));
vi.mock('@postmill-ai/frontend/components/settings/shortlinks/shortlinks.tab', () => ({
  ShortlinksTab: () => <div data-testid="shortlinks" />,
}));
vi.mock('@postmill-ai/frontend/components/settings/vpn/vpn.tab', () => ({
  VpnTab: () => <div data-testid="vpn" />,
}));

import { StepExtras } from './step-extras';

describe('StepExtras', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.sessionStorage.clear();
  });

  it('lazy-mounts optional panels only while expanded', () => {
    render(<StepExtras />);
    expect(screen.queryByTestId('media-providers')).toBeNull();
    expect(screen.queryByTestId('content-packs')).toBeNull();
    expect(screen.queryByTestId('storage')).toBeNull();

    const mediaToggle = screen.getByRole('button', { name: /AI images & video/ });
    expect(mediaToggle.getAttribute('aria-expanded')).toBe('false');
    expect(mediaToggle.getAttribute('aria-controls')).toBeNull();
    fireEvent.click(mediaToggle);
    expect(screen.getByTestId('media-providers')).toBeDefined();
    expect(mediaToggle.getAttribute('aria-expanded')).toBe('true');
    expect(mediaToggle.getAttribute('aria-controls')).toBe(
      'setup-extra-ai-media',
    );
    expect(document.getElementById('setup-extra-ai-media')).not.toBeNull();
    fireEvent.click(mediaToggle);
    expect(screen.queryByTestId('media-providers')).toBeNull();
    expect(mediaToggle.getAttribute('aria-controls')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Content packs/ }));
    expect(screen.getByTestId('content-packs')).toBeDefined();
  });

  it('groups all three advanced panels behind independent collapsible sections', () => {
    render(<StepExtras />);
    fireEvent.click(screen.getByRole('button', { name: /Advanced \(optional\)/ }));
    expect(screen.queryByTestId('storage')).toBeNull();
    expect(screen.queryByTestId('shortlinks')).toBeNull();
    expect(screen.queryByTestId('vpn')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /^Storage/ }));
    fireEvent.click(screen.getByRole('button', { name: /^Short links/ }));
    fireEvent.click(screen.getByRole('button', { name: /^VPN/ }));
    expect(screen.getByTestId('storage')).toBeDefined();
    expect(screen.getByTestId('shortlinks')).toBeDefined();
    expect(screen.getByTestId('vpn')).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: /Advanced \(optional\)/ }));
    expect(screen.queryByTestId('storage')).toBeNull();
    expect(screen.queryByTestId('shortlinks')).toBeNull();
    expect(screen.queryByTestId('vpn')).toBeNull();
  });

  it('restores expanded sections after a remount (OAuth connect round-trip)', () => {
    const first = render(<StepExtras />);
    fireEvent.click(screen.getByRole('button', { name: /AI images & video/ }));
    expect(screen.getByTestId('media-providers')).toBeDefined();
    first.unmount();

    render(<StepExtras />);
    const mediaToggle = screen.getByRole('button', { name: /AI images & video/ });
    expect(mediaToggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('media-providers')).toBeDefined();

    fireEvent.click(mediaToggle);
    expect(screen.queryByTestId('media-providers')).toBeNull();
  });

  it('still expands a section when storage writes are blocked', () => {
    const setItem = vi
      .spyOn(Object.getPrototypeOf(window.sessionStorage), 'setItem')
      .mockImplementation(() => {
        throw new DOMException('blocked', 'SecurityError');
      });
    try {
      render(<StepExtras />);
      const mediaToggle = screen.getByRole('button', { name: /AI images & video/ });
      fireEvent.click(mediaToggle);
      expect(mediaToggle.getAttribute('aria-expanded')).toBe('true');
      expect(screen.getByTestId('media-providers')).toBeDefined();
    } finally {
      setItem.mockRestore();
    }
  });
});
