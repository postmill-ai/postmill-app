import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => vi.fn(),
}));
vi.mock('swr', () => ({
  default: () => ({ data: { providers: [] }, error: undefined }),
}));
vi.mock('next/dynamic', () => ({
  default: () => () => null,
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));

import { Login } from './login';

describe('Login', () => {
  it('renders a native POST form before hydration', () => {
    const html = renderToString(<Login />);
    const form = new DOMParser()
      .parseFromString(html, 'text/html')
      .querySelector('form');

    expect(form?.getAttribute('method')).toBe('post');
    expect(form?.getAttribute('action')).toBe('/auth/native/login');
  });

  it('renders the error relayed by the native form fallback', () => {
    const html = renderToString(<Login initialError="credentials" />);
    const document = new DOMParser().parseFromString(html, 'text/html');
    const alert = document.querySelector('[role="alert"]');

    expect(alert?.textContent).toContain('Invalid email or password.');
  });

  it('ignores an error value it does not know', () => {
    const html = renderToString(
      <Login initialError="Your account has been suspended, call this number" />,
    );
    const document = new DOMParser().parseFromString(html, 'text/html');

    expect(document.querySelector('[role="alert"]')).toBeNull();
  });
});
