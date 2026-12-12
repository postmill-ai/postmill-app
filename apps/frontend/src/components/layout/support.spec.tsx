import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Support } from './support';

const mockVariables = { discordUrl: 'https://discord.example.test' };

vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  useVariables: () => mockVariables,
}));

vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? _key,
}));

describe('Support', () => {
  it('uses white text on the solid primary launcher in both themes', () => {
    render(<Support />);

    const launcher = screen
      .getByText('Discord Support')
      .closest('#support-discord') as HTMLElement | null;
    expect(launcher).not.toBeNull();
    expect(launcher?.classList.contains('bg-btnPrimary')).toBe(true);
    expect(launcher?.classList.contains('text-white')).toBe(true);
    expect(launcher?.classList.contains('text-btnText')).toBe(false);
  });

  it('renders nothing when the deployment has no support URL', () => {
    mockVariables.discordUrl = '';
    try {
      const { container } = render(<Support />);
      expect(container.childElementCount).toBe(0);
    } finally {
      mockVariables.discordUrl = 'https://discord.example.test';
    }
  });
});
