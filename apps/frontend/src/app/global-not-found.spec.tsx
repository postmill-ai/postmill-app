import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

const cookieGet = vi.hoisted(() => vi.fn());
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: cookieGet }),
}));
vi.mock('@postmill-ai/frontend/components/new-layout/jakarta-sans', () => ({
  jakartaSans: { className: 'app-font' },
}));

import { cookieName } from '@postmill-ai/react/translation/i18n.config';
import GlobalNotFound from './global-not-found';

describe('global 404 document', () => {
  beforeEach(() => {
    cookieGet.mockReset();
  });

  it('renders the document language (axe: html-has-lang)', async () => {
    cookieGet.mockImplementation((name: string) =>
      name === cookieName ? { value: 'he' } : undefined,
    );

    const html = renderToStaticMarkup(await GlobalNotFound());

    expect(html).toContain('<html lang="he">');
  });

  it('falls back to the app default language and dark theme', async () => {
    const html = renderToStaticMarkup(await GlobalNotFound());

    expect(html).toContain('<html lang="en">');
    expect(html).toContain('dark');
    expect(html).toContain('Page not found');
  });

  it('honours the light theme cookie', async () => {
    cookieGet.mockImplementation((name: string) =>
      name === 'mode' ? { value: 'light' } : undefined,
    );

    const html = renderToStaticMarkup(await GlobalNotFound());

    expect(html).toContain('class="light');
  });

  it('uses the app font, since no layout runs for this page', async () => {
    cookieGet.mockReturnValue(undefined);
    const html = renderToStaticMarkup(await GlobalNotFound());
    expect(html).toMatch(/<body class="[^"]*\bapp-font\b/);
  });
});
