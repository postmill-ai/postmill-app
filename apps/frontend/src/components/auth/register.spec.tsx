import React from 'react';
import { renderToString } from 'react-dom/server';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  push: vi.fn(),
  fireEvents: vi.fn(),
  track: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
}));
vi.mock('@postmill-ai/frontend/components/auth/login', () => ({
  useAuthProviders: () => ({ data: { providers: [] as never[] }, error: undefined as undefined }),
  providerComponents: {},
}));
vi.mock('@postmill-ai/helpers/utils/use.fire.events', () => ({
  useFireEvents: () => mocks.fireEvents,
}));
vi.mock('@postmill-ai/react/helpers/use.track', () => ({
  useTrack: () => mocks.track,
}));
vi.mock('react-use-cookie', () => ({ default: (): undefined[] => [undefined] }));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string, params?: { error?: string }) =>
    fallback.replace('{{error}}', String(params?.error)),
}));
vi.mock('i18next', () => ({
  default: {
    resolvedLanguage: 'en',
    use() {
      return this;
    },
  },
}));

import { RegisterAfter } from './register';

describe('RegisterAfter', () => {
  beforeEach(() => {
    mocks.fetch.mockReset();
    mocks.push.mockReset();
    mocks.fireEvents.mockReset();
    mocks.track.mockReset();
    mocks.fetch.mockResolvedValue({
      status: 200,
      headers: { get: (): null => null },
    });
    mocks.track.mockResolvedValue(undefined);
  });

  it('renders a native POST form before hydration', () => {
    const html = renderToString(<RegisterAfter token="" provider="LOCAL" />);
    const form = new DOMParser()
      .parseFromString(html, 'text/html')
      .querySelector('form');

    expect(form?.getAttribute('method')).toBe('post');
    expect(form?.getAttribute('action')).toBe('/auth/native/register');
  });

  it('renders the error relayed by the native form fallback', () => {
    const html = renderToString(
      <RegisterAfter token="" provider="LOCAL" initialError="registration" />,
    );
    const document = new DOMParser().parseFromString(html, 'text/html');
    const alert = document.querySelector('[role="alert"]');

    expect(alert?.textContent).toContain("We couldn't create your account.");
  });

  it('ignores an error value it does not know', () => {
    const html = renderToString(
      <RegisterAfter
        token=""
        provider="LOCAL"
        initialError="Email already exists"
      />,
    );
    const document = new DOMParser().parseFromString(html, 'text/html');

    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  it('uses a safe native POST fallback and submits registration through the API', async () => {
    const { container } = render(<RegisterAfter token="" provider="LOCAL" />);
    expect(container.querySelector('form')?.getAttribute('method')).toBe(
      'post',
    );

    fireEvent.change(screen.getByPlaceholderText('Email address'), {
      target: { value: 'person@example.test' },
    });
    fireEvent.change(screen.getByPlaceholderText('Password'), {
      target: { value: 'local-password' },
    });
    fireEvent.change(screen.getByPlaceholderText('Name'), {
      target: { value: 'Local Person' },
    });
    fireEvent.change(screen.getByPlaceholderText('Company'), {
      target: { value: 'Local Org' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));

    await waitFor(() =>
      expect(mocks.fetch).toHaveBeenCalledWith(
        '/auth/register',
        expect.objectContaining({ method: 'POST' }),
      ),
    );
    const body = JSON.parse(mocks.fetch.mock.calls[0][1].body);
    expect(body).toMatchObject({
      email: 'person@example.test',
      password: 'local-password',
      name: 'Local Person',
      company: 'Local Org',
      provider: 'LOCAL',
    });
    expect(
      container.querySelector('form')?.getAttribute('action') || '',
    ).not.toContain('password');
    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/auth/login'));
  });

  it('allows retry after a network failure', async () => {
    mocks.fetch.mockRejectedValue(new Error('offline'));
    render(<RegisterAfter token="" provider="LOCAL" />);

    fireEvent.change(screen.getByPlaceholderText('Email address'), {
      target: { value: 'person@example.test' },
    });
    fireEvent.change(screen.getByPlaceholderText('Password'), {
      target: { value: 'local-password' },
    });
    fireEvent.change(screen.getByPlaceholderText('Name'), {
      target: { value: 'Local Person' },
    });
    fireEvent.change(screen.getByPlaceholderText('Company'), {
      target: { value: 'Local Org' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));

    await screen.findByText(/General error: Error: offline/);
    expect(
      screen.getByRole('button', { name: 'Create account' }).getAttribute('aria-busy')
    ).not.toBe('true');
  });
});
