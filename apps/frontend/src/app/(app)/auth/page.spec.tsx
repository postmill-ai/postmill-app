import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

const mocks = vi.hoisted(() => ({
  hasCookie: vi.fn(),
  internalFetch: vi.fn(),
}));

vi.mock('next/headers', () => ({
  cookies: async () => ({ has: mocks.hasCookie }),
}));
vi.mock('@postmill-ai/helpers/utils/internal.fetch', () => ({
  internalFetch: (...args: unknown[]) => mocks.internalFetch(...args),
}));
vi.mock('@postmill-ai/react/translation/get.translation.service.backend', () => ({
  getT: async () => (key: string, fallback: string) => fallback || key,
}));
vi.mock('@postmill-ai/frontend/components/auth/register', () => ({
  Register: () => <div>register-form</div>,
}));
vi.mock('@postmill-ai/frontend/components/auth/login.with.oidc', () => ({
  LoginWithOidc: () => <div>oidc-login</div>,
}));

import Auth from './page';

const savedEnv = { ...process.env };

const renderPage = async (searchParams: { provider: string } = { provider: '' }) =>
  renderToStaticMarkup(
    await Auth({ searchParams: Promise.resolve(searchParams) })
  );

beforeEach(() => {
  vi.clearAllMocks();
  mocks.internalFetch.mockResolvedValue({
    json: async () => ({ register: false }),
  });
});

afterEach(() => {
  process.env = { ...savedEnv };
});

describe('auth page with registration disabled', () => {
  beforeEach(() => {
    process.env.DISABLE_REGISTRATION = 'true';
  });

  it('shows the sign-up form when an invite cookie is present', async () => {
    mocks.hasCookie.mockImplementation((name: string) => name === 'org');

    const html = await renderPage();

    expect(html).toContain('register-form');
    expect(html).not.toContain('Registration is disabled');
    expect(mocks.internalFetch).not.toHaveBeenCalled();
  });

  it('shows the disabled message without an invite', async () => {
    mocks.hasCookie.mockReturnValue(false);

    const html = await renderPage();

    expect(html).toContain('Registration is disabled');
    expect(html).not.toContain('register-form');
  });

  it('still allows provider callbacks through without an invite', async () => {
    mocks.hasCookie.mockReturnValue(false);

    const html = await renderPage({ provider: 'GITHUB' });

    expect(html).toContain('register-form');
    expect(html).not.toContain('Registration is disabled');
  });
});

describe('auth page with registration enabled', () => {
  it('shows the sign-up form without asking the backend', async () => {
    delete process.env.DISABLE_REGISTRATION;
    mocks.hasCookie.mockReturnValue(false);

    const html = await renderPage();

    expect(html).toContain('register-form');
    expect(mocks.internalFetch).not.toHaveBeenCalled();
  });
});
