'use client';

import { FC, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import clsx from 'clsx';
import useSWR from 'swr';
import { useMediaQuery } from '@mantine/hooks';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import { useMenuItem } from '@postmill-ai/frontend/components/layout/top.menu';
import { useUser } from '@postmill-ai/frontend/components/layout/user.context';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { useVariables } from '@postmill-ai/react/helpers/variable.context';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { useHasOpenModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { useModalFocusTrap } from '@postmill-ai/frontend/components/layout/modal-focus';
import { acquireBlurMe } from '@postmill-ai/frontend/components/layout/blur-me';
import { useFullscreen } from '@postmill-ai/frontend/components/media-tools/use-fullscreen';
import { MenuItemRow } from './menu-item-row';
import { CreateMenuItems, useCreateMenuGates } from './create-menu-items';

const NAVIGATION_PATHS = [
  '/dashboard',
  '/posts',
  '/replies',
  '/analytics',
  '/campaigns',
  '/media',
  '/agents',
  '/files',
  '/brands',
];

const tabClass =
  'flex flex-1 min-w-0 flex-col items-center justify-center gap-[3px] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-btnPrimary';
const tabLabelClass = 'text-[10px] font-[600] leading-none';

const MoreIcon = (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <line x1="3" y1="6" x2="21" y2="6" />
    <line x1="3" y1="12" x2="21" y2="12" />
    <line x1="3" y1="18" x2="21" y2="18" />
  </svg>
);

const CreateIcon = (
  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
    <line x1="12" y1="5" x2="12" y2="19" />
    <line x1="5" y1="12" x2="19" y2="12" />
  </svg>
);

const useInboxUnreadCount = (enabled: boolean) => {
  const fetch = useFetch();
  const load = useCallback(
    async (url: string): Promise<{ unreadCount: number }> => {
      const res = await fetch(url);
      if (!res.ok) throw new Error('Failed to load inbox unread count');
      return res.json();
    },
    [fetch]
  );
  return useSWR(enabled ? '/posts/inbox/unread-count' : null, load);
};

// Narrow-window bar: three visible destinations around a fixed Create action,
// with every remaining destination in More. Menu visibility stays centralized.
export const BottomTabBar: FC = () => {
  const { firstMenu, secondMenu } = useMenuItem();
  const { billingEnabled } = useVariables();
  const user = useUser();
  const permissions = usePermissions();
  const t = useT();
  const { canCreateAny } = useCreateMenuGates();
  const pathname = usePathname();
  const hasOpenModals = useHasOpenModals();
  const [sheet, setSheet] = useState<'more' | 'create' | null>(null);
  const { isFullscreen } = useFullscreen();
  // Must stay in lockstep with the `mobile:` Tailwind variant (tailwind.css) that
  // shows this bar. On desktop the bar is only hidden with CSS, so without this
  // gate every desktop page view would fetch a badge it never displays.
  const isNarrow = useMediaQuery('(max-width: 1025px)');

  const visible = (item: { hide?: boolean; requireBilling?: boolean }) =>
    !item.hide && !(item.requireBilling && !billingEnabled);
  const inboxVisible = [...firstMenu, ...secondMenu].some(
    (item) => item.path === '/replies' && visible(item)
  );
  const { data: unread } = useInboxUnreadCount(
    isNarrow &&
      inboxVisible &&
      permissions.isResolved &&
      permissions.hasPermission('comments', 'read') &&
      !hasOpenModals &&
      !isFullscreen
  );
  const unreadCount = unread?.unreadCount ?? 0;

  const [lastPath, setLastPath] = useState(pathname);
  if (pathname !== lastPath) {
    setLastPath(pathname);
    if (sheet) setSheet(null);
  }
  // CSS hides the sheet above the mobile breakpoint, so release its modal state too.
  if (sheet && !isNarrow) setSheet(null);

  useEffect(() => {
    if (!sheet) return;
    const background = Array.from(
      document.querySelectorAll<HTMLElement>('.blurMe')
    );
    const previousInert = background.map((element) => element.inert);
    background.forEach((element) => {
      element.inert = true;
    });
    const releaseBlur = acquireBlurMe();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSheet(null);
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      background.forEach((element, index) => {
        element.inert = previousInert[index];
      });
      releaseBlur();
    };
  }, [sheet]);
  const sheetRef = useModalFocusTrap(!!sheet);

  if (hasOpenModals || isFullscreen) return null;

  // Apply the same Billing -> Lifetime relabel/path swap as the desktop menu.
  // Key off the path, not the label: the label is translated per locale.
  const resolve = (item: any) => {
    const isLifetimeBilling =
      item.path === '/billing' && (user as any)?.isLifetime;
    return {
      ...item,
      path: isLifetimeBilling ? '/billing/lifetime' : item.path,
      name:
        item.path === '/replies'
          ? t('inbox', 'Inbox')
          : isLifetimeBilling
            ? t('lifetime', 'Lifetime')
            : item.name,
    };
  };

  const all = [...firstMenu, ...secondMenu].filter(visible).map(resolve);
  const prioritized = NAVIGATION_PATHS.map((path) =>
    all.find((item) => item.path === path)
  ).filter(Boolean) as any[];
  const primary = [
    ...prioritized,
    ...all.filter((item) => !NAVIGATION_PATHS.includes(item.path)),
  ].slice(0, 3);
  const primaryPaths = new Set(primary.map((item) => item.path));
  const rest = all.filter((item) => !primaryPaths.has(item.path));
  const isActive = (path: string) => path !== '#' && pathname.indexOf(path) === 0;

  const renderNavigationItem = (item: any) => {
    const showBadge = item.path === '/replies' && unreadCount > 0;
    return (
      <Link
        key={item.path}
        href={item.path}
        aria-label={
          showBadge
            ? t('inbox_unread_count', 'Inbox, {{count}} unread', {
                count: unreadCount,
              })
            : item.name
        }
        aria-current={isActive(item.path) ? 'page' : undefined}
        className={clsx(
          tabClass,
          isActive(item.path)
            ? 'text-btnPrimaryAccent'
            : 'text-textItemBlur hover:text-newTextColor'
        )}
      >
        <span className="relative flex h-[22px] w-[22px] items-center justify-center">
          {item.icon}
          {showBadge && (
            <span
              aria-hidden="true"
              className="absolute -end-[12px] -top-[7px] flex h-[16px] min-w-[16px] items-center justify-center rounded-full bg-btnPrimary px-[4px] text-[9px] font-[600] leading-none text-white"
            >
              {unreadCount > 99 ? '99+' : unreadCount}
            </span>
          )}
        </span>
        <span className={clsx(tabLabelClass, 'max-w-full truncate px-[2px]')}>
          {item.name}
        </span>
      </Link>
    );
  };

  return (
    <>
      <nav
        className="hidden mobile:flex fixed bottom-0 inset-x-0 z-200 bg-newBgColorInner border-t border-newTableBorder pb-[env(safe-area-inset-bottom)]"
        aria-label={t('primary', 'Primary')}
        inert={!!sheet}
      >
        <div className="flex h-[60px] flex-1 items-stretch">
          {primary.slice(0, 2).map(renderNavigationItem)}
          {canCreateAny && (
            <button
              type="button"
              onClick={() => setSheet('create')}
              aria-expanded={sheet === 'create'}
              aria-haspopup="dialog"
              aria-controls={sheet === 'create' ? 'bottom-create-sheet' : undefined}
              className={clsx(
                tabClass,
                sheet === 'create'
                  ? 'text-btnPrimaryAccent'
                  : 'text-textItemBlur hover:text-newTextColor'
              )}
            >
              <span className="flex h-[40px] w-[40px] items-center justify-center rounded-full bg-linear-to-br from-btnPrimary to-ai text-white shadow-menu">
                {CreateIcon}
              </span>
              <span className={tabLabelClass}>{t('create', 'Create')}</span>
            </button>
          )}
          {primary[2] && renderNavigationItem(primary[2])}
          <button
            type="button"
            onClick={() => setSheet('more')}
            aria-expanded={sheet === 'more'}
            aria-haspopup="dialog"
            aria-controls={sheet === 'more' ? 'bottom-more-sheet' : undefined}
            className={clsx(
              tabClass,
              sheet === 'more'
                ? 'text-btnPrimaryAccent'
                : 'text-textItemBlur hover:text-newTextColor'
            )}
          >
            <span className="flex h-[22px] w-[22px] items-center justify-center">
              {MoreIcon}
            </span>
            <span className={tabLabelClass}>{t('more', 'More')}</span>
          </button>
        </div>
      </nav>

      {sheet && (
        <div className="mobile:block hidden fixed inset-0 z-210">
          <button
            type="button"
            aria-label={t('close_menu', 'Close menu')}
            className="absolute inset-0 bg-black/50"
            onClick={() => setSheet(null)}
          />
          <div
            ref={sheetRef}
            id={sheet === 'create' ? 'bottom-create-sheet' : 'bottom-more-sheet'}
            role="dialog"
            aria-modal="true"
            aria-label={sheet === 'create' ? t('create', 'Create') : t('more', 'More')}
            tabIndex={-1}
            className="absolute bottom-0 inset-x-0 max-h-[78vh] overflow-y-auto bg-newBgColorInner rounded-t-[16px] p-[12px] pb-[calc(env(safe-area-inset-bottom)+12px)] shadow-[0_-8px_24px_rgba(0,0,0,0.25)]"
          >
            <div className="mx-auto mb-[10px] h-[4px] w-[40px] rounded-full bg-newTableBorder" />
            {sheet === 'create' ? (
              <div role="menu" aria-label={t('create', 'Create')}>
                <CreateMenuItems onSelect={() => setSheet(null)} />
              </div>
            ) : (
              <div className="flex flex-col gap-[2px]">
                {rest.map((item) => (
                  <MenuItemRow
                    key={item.path + item.name}
                    label={item.name}
                    icon={item.icon}
                    path={item.onClick ? undefined : item.path}
                    onClick={
                      item.onClick
                        ? () => {
                            setSheet(null);
                            item.onClick();
                          }
                        : undefined
                    }
                  />
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
};
