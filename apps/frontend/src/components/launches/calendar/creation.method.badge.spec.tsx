import React from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (key: string, fallback?: string) => fallback || key,
}));

import { CreationMethodBadge } from '../creation.method.badge';

describe('CreationMethodBadge', () => {
  it('labels imported posts in plain language', () => {
    render(<CreationMethodBadge creationMethod="IMPORT" />);

    const badge = screen.getByText('Imported');
    expect(badge.getAttribute('data-tooltip-content')).toBe(
      'Imported from the connected channel',
    );
    expect(badge.className).toContain('bg-btnPrimary');
  });
});
