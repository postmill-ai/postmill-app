import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

const cookieGet = vi.hoisted(() => vi.fn());

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: cookieGet }),
}));

vi.mock('next/script', () => ({ default: (): null => null }));

vi.mock('next-plausible', () => ({
  default: ({ children }: { children?: ReactNode }) => children,
}));

vi.mock('@postmill-ai/frontend/components/layout/sentry.component', () => ({
  SentryComponent: ({ children }: { children?: ReactNode }) => children,
}));

vi.mock('@postmill-ai/frontend/components/layout/layout.context', () => ({
  default: ({ children }: { children?: ReactNode }) => children,
}));

vi.mock('@postmill-ai/frontend/components/new-layout/jakarta-sans', () => ({
  jakartaSans: { className: 'font' },
}));

vi.mock('@postmill-ai/react/helpers/variable.context', () => ({
  VariableContextComponent: ({ children }: { children?: ReactNode }) =>
    children,
}));

vi.mock('@postmill-ai/frontend/app/payments.vars', () => ({
  paymentsVariables: () => ({
    payments: {},
    billingEnabled: false,
    billingContactEmail: '',
  }),
}));

vi.mock('@postmill-ai/react/helpers/posthog', () => ({
  PHProvider: ({ children }: { children?: ReactNode }) => children,
}));

vi.mock('@postmill-ai/helpers/utils/utm.saver', () => ({ default: (): null => null }));

vi.mock('@postmill-ai/frontend/components/layout/dubAnalytics', () => ({
  DubAnalytics: (): null => null,
}));

vi.mock('@postmill-ai/frontend/components/layout/facebook.component', () => ({
  FacebookComponent: (): null => null,
}));

vi.mock('@postmill-ai/frontend/components/layout/gtm.component', () => ({
  GoogleTagManagerComponent: (): null => null,
}));

vi.mock('@postmill-ai/frontend/components/layout/html.component', () => ({
  HtmlComponent: (): null => null,
}));

vi.mock('@postmill-ai/frontend/components/layout/set.timezone', () => ({
  default: (): null => null,
}));

vi.mock('@postmill-ai/frontend/components/new-layout/change.dir.client', () => ({
  ChangeDirClient: (): null => null,
}));

vi.mock('@postmill-ai/frontend/components/layout/chunk-error-recovery', () => ({
  ChunkErrorRecovery: (): null => null,
}));

import { cookieName } from '@postmill-ai/react/translation/i18n.config';
import AppLayout from './layout';

describe('authenticated app document', () => {
  beforeEach(() => {
    cookieGet.mockReset();
  });

  const renderDocument = async () =>
    renderToStaticMarkup(await AppLayout({ children: <div>content</div> }));

  const htmlTag = (html: string) => html.match(/<html\b[^>]*>/)?.[0] ?? '';

  it('uses the selected language cookie for the document language', async () => {
    cookieGet.mockImplementation((name: string) =>
      name === cookieName ? { value: 'fr' } : undefined
    );

    const tag = htmlTag(await renderDocument());

    expect(tag).toContain('lang="fr"');
    expect(tag).toContain('dir="ltr"');
  });

  it('renders right-to-left direction for Arabic', async () => {
    cookieGet.mockImplementation((name: string) =>
      name === cookieName ? { value: 'ar' } : undefined
    );

    const tag = htmlTag(await renderDocument());

    expect(tag).toContain('lang="ar"');
    expect(tag).toContain('dir="rtl"');
  });

  it('normalizes a regional cookie value to the supported base language', async () => {
    cookieGet.mockImplementation((name: string) =>
      name === cookieName ? { value: 'fr-CA' } : undefined
    );

    const tag = htmlTag(await renderDocument());

    expect(tag).toContain('lang="fr"');
    expect(tag).toContain('dir="ltr"');
  });

  it('falls back to English when the cookie is missing or unsupported', async () => {
    cookieGet.mockReturnValue(undefined);

    let tag = htmlTag(await renderDocument());
    expect(tag).toContain('lang="en"');
    expect(tag).toContain('dir="ltr"');

    cookieGet.mockImplementation((name: string) =>
      name === cookieName ? { value: 'he' } : undefined
    );

    tag = htmlTag(await renderDocument());
    expect(tag).toContain('lang="en"');
    expect(tag).toContain('dir="ltr"');
  });
});
