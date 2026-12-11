import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useParams: () => ({ code: 'activation-code' }),
}));
vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('react-use-cookie', () => ({
  default: () => ['visitor-1'],
}));

import { AfterActivate } from './after.activate';

describe('AfterActivate', () => {
  it('shows a set-password form instead of activating with the stored password', () => {
    const html = renderToString(<AfterActivate />);
    const form = new DOMParser()
      .parseFromString(html, 'text/html')
      .querySelector('form');
    const passwordInputs = html.match(/type="password"/g) ?? [];

    expect(form?.getAttribute('method')).toBe('post');
    expect(passwordInputs).toHaveLength(2);
    expect(html).toContain('Choose a password to activate your account.');
    expect(html).toContain('This replaces any password set before activation.');
    expect(html).not.toContain('This user is already activated');
  });
});
