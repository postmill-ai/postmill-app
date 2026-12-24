import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  storageSet: vi.fn(),
  navigateAfterAuth: vi.fn(),
}));

vi.mock('@postmill-ai/helpers/utils/custom.fetch', () => ({
  useFetch: () => mocks.fetch,
}));
vi.mock('@postmill-ai/frontend/lib/safe-storage', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  storageSet: mocks.storageSet,
}));
vi.mock('swr', () => ({
  default: () => ({ data: { providers: [] as never[] }, error: undefined as undefined }),
}));
vi.mock('next/dynamic', () => ({
  default: () => (): null => null,
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: any) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock('@postmill-ai/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
vi.mock('@postmill-ai/frontend/components/auth/sso-popup', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  navigateAfterAuth: mocks.navigateAfterAuth,
}));
// Plain DTO stand-ins: the real ones pull @prisma/client into jsdom.
vi.mock('@postmill-ai/nestjs-libraries/dtos/auth/login.user.dto', () => ({
  LoginUserDto: class LoginUserDto {},
}));
vi.mock('@hookform/resolvers/class-validator', () => ({
  classValidatorResolver: () => async (values: any) => ({ values, errors: {} }),
}));

import Auth from './page';

const renderLoginPage = async (searchParams: Record<string, unknown>) =>
  renderToStaticMarkup(
    await Auth({
      searchParams: Promise.resolve(searchParams) as any,
    })
  );

beforeEach(() => {
  mocks.fetch.mockReset();
  mocks.fetch.mockResolvedValue({ ok: true });
  mocks.storageSet.mockReset();
});

afterEach(() => {
  mocks.navigateAfterAuth.mockReset();
});

describe('login page search parameters', () => {
  it('keeps a single safe returnUrl in the native POST form', async () => {
    const html = await renderLoginPage({
      returnUrl: '/oauth/authorize?client_id=x',
    });

    expect(html).toContain(
      'name="returnUrl" value="/oauth/authorize?client_id=x"'
    );
  });

  it('ignores repeated query values and renders the form without a hidden returnUrl', async () => {
    const html = await renderLoginPage({
      returnUrl: ['/a', '/b'],
      error: ['credentials', 'unavailable'],
    });

    expect(html).toContain('action="/auth/native/login"');
    expect(html).not.toContain('name="returnUrl"');
    expect(html).not.toContain('role="alert"');
  });
});
