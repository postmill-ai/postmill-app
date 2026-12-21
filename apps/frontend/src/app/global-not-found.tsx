import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import clsx from 'clsx';
import {
  cookieName,
  fallbackLng,
} from '@postmill-ai/react/translation/i18n.config';
import { getT } from '@postmill-ai/react/translation/get.translation.service.backend';
import { jakartaSans } from '@postmill-ai/frontend/components/new-layout/jakarta-sans';
import './tailwind.css';
import './global.scss';

/**
 * Global 404 document for URLs that match no route at all.
 *
 * The app has several root layouts (one per route group) and no single root
 * layout, so an unmatched URL previously fell back to Next's built-in 404
 * shell — a bare `<html>` with no `lang` (axe: `html-has-lang`). A
 * `global-not-found` file bypasses layouts and must render the whole document,
 * so it carries `<html lang>` (and the theme/language the visitor chose).
 *
 * Styles are imported here because no layout runs for this page.
 */
export const metadata: Metadata = {
  title: 'Postmill',
};

export default async function GlobalNotFound() {
  const cookieStore = await cookies();
  const language = cookieStore.get(cookieName)?.value || fallbackLng;
  const mode = cookieStore.get('mode')?.value || 'dark';
  const t = await getT();

  return (
    <html lang={language}>
      <body
        className={clsx(
          mode === 'dark' ? 'dark' : 'light',
          // No layout runs for this page, so apply the app font here too.
          jakartaSans.className,
          'min-h-screen bg-newBgColor text-textColor',
        )}
      >
        <main className="flex min-h-screen items-center justify-center p-[24px] text-center">
          <div className="flex max-w-[420px] flex-col items-center gap-[12px]">
            <div aria-hidden="true" className="text-[42px]">
              🧭
            </div>
            <h1 className="m-0 text-[18px] font-[600]">
              {t('page_not_found', 'Page not found')}
            </h1>
            <p className="m-0 text-[13px] text-newTableText">
              {t(
                'page_not_found_description',
                "The page you're looking for doesn't exist or has moved.",
              )}
            </p>
            <a
              href="/"
              className="mt-[4px] rounded-[8px] bg-btnPrimary px-[16px] py-[9px] text-[13px] font-[500] text-white transition-opacity hover:opacity-90"
            >
              {t('go_back_home', 'Go back home')}
            </a>
          </div>
        </main>
      </body>
    </html>
  );
}
